/**
 * Renderer 端語音播放：wav 解碼 → 播放佇列（絕不疊聲）→ RMS 驅動嘴型。
 *
 * 對外的三個責任（計畫 §1.4、§1.7）：
 *   1. **播放**：`chat:sentence` 的 wav 依抵達順序一個一個播；`chat:filler` 走同一條佇列，
 *      所以過場音不會和正式回覆疊在一起。`chat:clear`（Barge-in）立刻停聲＋清空。
 *   2. **嘴型**：播放中用 `AnalyserNode` 取時域資料算 RMS，換成 `setMouth(open, form)`。
 *   3. **泡泡打字速度**：`chat:sentence` 有音訊時，打字速度＝中文字數 ÷ 音訊長度，
 *      而且從「這句開始播放」那一刻起打（不是收到就送）。
 *
 * 為什麼用 `AudioBufferSourceNode` 而不是自訂 AudioWorklet RingBuffer：
 * irodori-tts 回的是**整句** wav，`AudioBufferSourceNode` 本身就是音訊執行緒上的緩衝區，
 * 解碼完直接送進去就能滿足「不卡渲染、首音快」的要求；自訂 Worklet 對整句播放沒有額外好處，
 * 卻要多維護一段不在 tsc 檢查範圍內的字串程式碼（見 `capture.ts` 的 worklet 說明）。
 *
 * 為什麼播放用的 `AudioContext` 和收音那個（`capture.ts` 的 16k）分開：
 * 收音要 16k 單聲道＋AEC3，播放要模型原始取樣率（通常 24k）；共用一個 context 會被強迫重採樣，
 * 而且兩者的生命週期不同（收音常開、播放一句一句）。
 *
 * 型別說明：本檔刻意**不用 DOM 型別**，而是自己描述最小表面＋注入 {@link PlaybackHost}，
 * 理由同 `capture.ts`（`tsconfig.node.json` 沒有 DOM lib；vitest 是 node 環境，要能注入假 host 測純邏輯）。
 * `defaultPlaybackHost()` 是唯一的 `globalThis` 邊界。
 *
 * ⚠️ 本檔不得 import `src/main/**`、`src/utility/**` 或 `electron`。
 */

// ── 最小 WebAudio 表面 ─────────────────────────────────────────────────

/** 最小 AudioNode：只需要 connect／disconnect。 */
export interface AudioNodeLike {
  connect(target: AudioNodeLike): unknown
  disconnect(): void
}

export interface AudioBufferLike {
  readonly length: number
  readonly duration: number
  getChannelData(channel: number): Float32Array
}

export interface AudioBufferSourceLike extends AudioNodeLike {
  buffer: AudioBufferLike | null
  onended: (() => void) | null
  start(when?: number): void
  stop(when?: number): void
}

export interface AnalyserLike extends AudioNodeLike {
  fftSize: number
  getFloatTimeDomainData(array: Float32Array): void
}

/**
 * 真實 `AudioContext` 的播放側表面。
 * 沒有 `createGain`：播放不需要音量控制，模式切換由 Main 決定要不要送音訊過來。
 */
export interface PlaybackContextLike {
  readonly sampleRate: number
  readonly destination: AudioNodeLike
  createBufferSource(): AudioBufferSourceLike
  createAnalyser(): AnalyserLike
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>
  /** autoplay 限制：還沒被使用者互動觸發過的 context 是 suspended，要 resume。 */
  resume(): Promise<void>
  close(): Promise<void>
}

/** 計時器代碼（瀏覽器是 number、node 是 Timeout 物件），所以用 `unknown`。 */
export type TimerLike = unknown

export interface TimerHost {
  setInterval(handler: () => void, intervalMs: number): TimerLike
  clearInterval(timer: TimerLike): void
}

/** 播放所需的全部宿主能力。全部注入，本檔不直接碰 `globalThis`（除了 {@link defaultPlaybackHost}）。 */
export interface PlaybackHost extends TimerHost {
  createAudioContext(): PlaybackContextLike
  /** wall clock（毫秒），和 `Date.now()` 同單位；§1.7 的時間戳要用同一個時鐘。 */
  now(): number
}

/**
 * 預設宿主：從 `globalThis` 取真實 WebAudio 與計時器；缺東西就給清楚的錯誤。
 * 沒有指定取樣率：播放要用模型檔案本身的取樣率，交給 `decodeAudioData` 決定。
 */
export function defaultPlaybackHost(): PlaybackHost {
  const g = globalThis as unknown as Record<string, unknown>
  const Ctx = g['AudioContext'] as (new () => PlaybackContextLike) | undefined
  const setTimer = g['setInterval'] as ((handler: () => void, ms: number) => TimerLike) | undefined
  const clearTimer = g['clearInterval'] as ((timer: TimerLike) => void) | undefined

  if (!Ctx) throw new Error('缺少 AudioContext（需要 WebAudio）')
  if (!setTimer || !clearTimer) throw new Error('缺少計時器（需要宿主環境提供 setInterval）')

  return {
    createAudioContext: () => new Ctx(),
    now: () => Date.now(),
    setInterval: (handler, ms) => setTimer(handler, ms),
    clearInterval: (timer) => clearTimer(timer)
  }
}

// ── 純邏輯：數值工具 ───────────────────────────────────────────────────

/** 夾到 0～1；非數值（NaN／Infinity）視為 0，避免把模型參數寫成 NaN。 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * 時域取樣的 RMS（均方根）。
 *
 * 為什麼用 RMS 而不是峰值：峰值只有一個取樣，容易被單一爆音拉高，嘴巴會抖；
 * RMS 是一小段時間的能量，比較接近人耳聽到的音量，嘴型才會穩。
 */
export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i]
  return Math.sqrt(sum / samples.length)
}

// ── 純邏輯：RMS → 嘴型 ────────────────────────────────────────────────

/** 嘴型目標值：0（閉）～1（全開）、0（微笑）～1（嘟嘴）。 */
export interface MouthShape {
  open: number
  form: number
}

/**
 * RMS 的噪音門檻：低於這個值視為沒在說話，嘴巴閉合。
 * 0.02 是大致對應「安靜房間＋筆電喇叭」的本底雜訊位準；TTS 正常語音的 RMS 通常落在 0.05～0.2，
 * 所以這個門檻不會咬到正常說話（真實數值要等使用者本機聽測 H5／H6 時再校）。
 */
export const MOUTH_RMS_FLOOR = 0.02

/** RMS 到達這個值就算全開；再大也不繼續放大（嘴巴不會開到脫臼）。 */
export const MOUTH_RMS_CEILING = 0.18

/**
 * 張口曲線的 Gamma。
 *
 * 為什麼要 0.7 次方：語音的 RMS 分佈偏向小聲，線性對應會讓「普通音量」只張開三、四成，
 * 看起來像小聲嘀咕。取小於 1 的次方把中段抬起來，中等音量就有明顯張合。
 */
const MOUTH_OPEN_GAMMA = 0.7

/**
 * `form` 隨張口的比例。
 *
 * 為什麼也用 RMS 驅動、而且只給到 0.35：本檔沒有音素資訊，唯一的訊號就是音量。
 * `ParamMouthForm` 是 0（微笑）～1（嘟嘴／不悅），如果讓它跟著音量跑到大值，
 * 嘴巴會在每個重音變成不悅臉。所以只讓嘴角**輕微**跟上張口（上限 0.35），
 * 維持在偏微笑的一半，讓嘴型看起來有變化但不會表情跑掉。
 */
const MOUTH_FORM_RATIO = 0.35

/**
 * RMS → 嘴型（純函式，可單元測試）。
 *
 * 回傳值已經夾限 0～1；平滑（起音／衰減）不在這裡做，見 {@link MouthFollower}。
 */
export function mouthFromRms(rms: number): MouthShape {
  if (!Number.isFinite(rms) || rms <= MOUTH_RMS_FLOOR) return { open: 0, form: 0 }
  const span = MOUTH_RMS_CEILING - MOUTH_RMS_FLOOR
  const level = clamp01((rms - MOUTH_RMS_FLOOR) / span)
  const open = clamp01(Math.pow(level, MOUTH_OPEN_GAMMA))
  return { open, form: clamp01(open * MOUTH_FORM_RATIO) }
}

/**
 * 嘴型平滑器：張口快、閉口慢。
 *
 * 為什麼要平滑：RMS 每個取樣窗都會跳，直接餵給模型會讓嘴巴抖成馬賽克。
 * 起音係數大（張口幾乎立刻到位，避免第一個字就慢半拍），
 * 衰減係數小（句尾慢慢閉合，才不會講完字的瞬間嘴巴「啪」地關起來）。
 * 每 tick 做一次指數平滑，所以係數的意義是「這一 tick 走掉目標差距的多少」。
 */
export interface MouthFollowerOptions {
  /** 張口方向每 tick 追上的比例（0～1）。 */
  attack?: number
  /** 閉口方向每 tick 退掉的差距比例（0～1）。 */
  release?: number
  /** 差距小於這個值就直接到位，避免永遠在 0.001 這種地方爬。 */
  epsilon?: number
}

export class MouthFollower {
  private open = 0
  private form = 0
  private readonly attack: number
  private readonly release: number
  private readonly epsilon: number

  constructor(options: MouthFollowerOptions = {}) {
    this.attack = options.attack ?? 0.6
    this.release = options.release ?? 0.28
    this.epsilon = options.epsilon ?? 0.01
  }

  /** 餵進本 tick 的目標，回傳平滑後的輸出。 */
  update(target: MouthShape): MouthShape {
    this.open = this.step(this.open, target.open, this.attack, this.release)
    this.form = this.step(this.form, target.form, this.attack, this.release)
    return { open: this.open, form: this.form }
  }

  /** 歸零並回傳閉合（播放結束、`chat:clear`、靜音待機都用這個）。 */
  reset(): MouthShape {
    this.open = 0
    this.form = 0
    return { open: 0, form: 0 }
  }

  private step(current: number, target: number, attack: number, release: number): number {
    if (!Number.isFinite(target)) target = 0
    const gap = target - current
    if (Math.abs(gap) <= this.epsilon) return target
    // 張開用 attack（快）、閉合用 release（慢）。
    const coefficient = gap > 0 ? attack : release
    return current + gap * coefficient
  }
}

// ── 純邏輯：泡泡打字速度 ───────────────────────────────────────────────

/**
 * 已經打出來的字數：線性 ramp，elapsed ≥ duration 時整句顯示。
 *
 * 用 code point 而不是 `string.length`：中文雖然多在 BMP，但標點與 emoji 可能是代理對，
 * 用 `.length` 會把一個字算成兩個，速度就不準。
 * 計時起點是「這句開始播放」，不是收到 wav（計畫 §1.4）。
 */
export function visibleCharCount(text: string, durationMs: number, elapsedMs: number): number {
  const total = [...text].length
  if (total === 0) return 0
  if (!Number.isFinite(durationMs) || durationMs <= 0) return total
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0
  if (elapsedMs >= durationMs) return total
  // 起碼先給一個字，否則泡泡在第一個 tick 前是空的。
  return Math.max(1, Math.floor(total * (elapsedMs / durationMs)))
}

/** 取前 `count` 個 code point（`count` 超過字數就回傳整句）。 */
export function sliceChars(text: string, count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  const chars = [...text]
  if (count >= chars.length) return text
  return chars.slice(0, count).join('')
}

/**
 * 泡泡打字機：依 `durationMs` 把整句慢慢顯示出來。
 *
 * 為什麼是計時器而不是 `requestAnimationFrame`：rAF 被綁在渲染幀上，Live2D 掉幀時泡泡會一起卡，
 * 而且背景的分頁會暫停 rAF。泡泡每秒只需要更新十幾次，用固定間隔的 `setInterval` 就夠，
 * 而且可以和嘴型取樣各自獨立（見 {@link MOUTH_TICK_MS}）。
 */
export interface BubbleTyperOptions {
  /** 每次更新要顯示的文字（main.ts 接到泡泡 DOM）。 */
  onRender(text: string): void
  /** 計時器宿主；預設用環境的 `setInterval`／`clearInterval`（測試可注入假的）。 */
  timerHost?: TimerHost
  /** wall clock（毫秒）；預設 `Date.now()`。 */
  now?: () => number
}

/** 從 `globalThis` 取計時器：這是本檔少數直接碰全域的地方，缺就報錯（只在真的開計時器時才檢查）。 */
function globalTimers(): TimerHost {
  const g = globalThis as unknown as Record<string, unknown>
  const setTimer = g['setInterval'] as ((handler: () => void, ms: number) => TimerLike) | undefined
  const clearTimer = g['clearInterval'] as ((timer: TimerLike) => void) | undefined
  if (!setTimer || !clearTimer) throw new Error('缺少計時器（需要宿主環境提供 setInterval）')
  return {
    setInterval: (handler, ms) => setTimer(handler, ms),
    clearInterval: (timer) => clearTimer(timer)
  }
}

export class BubbleTyper {
  private readonly onRender: (text: string) => void
  private readonly timers: TimerHost | null
  private timer: TimerLike = null
  private text = ''
  private durationMs = 0
  private startedAtMs = 0
  private readonly now: () => number

  constructor(options: BubbleTyperOptions) {
    this.onRender = options.onRender
    this.timers = options.timerHost ?? null
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 開始打這一句（會先停掉上一句）。
   * `durationMs` 不合法或字串是空的 → 直接整句顯示，不起計時器。
   */
  start(text: string, durationMs: number): void {
    this.stop()
    this.text = text
    this.durationMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
    if (text.length === 0 || this.durationMs === 0) {
      this.onRender(text)
      return
    }
    const timers = this.timers ?? globalTimers()
    this.startedAtMs = this.now()
    // 打字動畫的固定節拍，不是等狀態；打完或 stop() 就清掉。
    // ast-grep-ignore: hl2d-no-set-interval
    this.timer = timers.setInterval(() => this.tick(), BUBBLE_TICK_MS)
  }

  /** 停掉計時器；已顯示的文字保留（要清空由呼叫端決定，`chat:clear` 就是停掉＋清空）。 */
  stop(): void {
    if (this.timer === null) return
    ;(this.timers ?? globalTimers()).clearInterval(this.timer)
    this.timer = null
  }

  /** 是否正在打字。 */
  get typing(): boolean {
    return this.timer !== null
  }

  private tick(): void {
    const elapsedMs = this.now() - this.startedAtMs
    this.onRender(sliceChars(this.text, visibleCharCount(this.text, this.durationMs, elapsedMs)))
    if (elapsedMs >= this.durationMs) this.stop()
  }
}

/** 泡泡更新間隔（毫秒）：約 30Hz，肉眼看不出差別，也不會和渲染搶主線程時間。 */
export const BUBBLE_TICK_MS = 33

// ── 播放佇列 ──────────────────────────────────────────────────────────

/** 嘴型／泡泡取樣間隔（毫秒）。約 30Hz：比 PixiJS 的 60fps 慢一倍，不拖渲染（北極星 ≥55fps）。 */
export const MOUTH_TICK_MS = 33

/** 超過音訊長度多久還沒收到 `onended` 就當成卡住（毫秒）：不處理的話後面的句子永遠不會播。 */
export const PLAYBACK_STALL_MS = 3000

/** AnalyserNode 的 FFT 窗長。2048 @48k ≈ 43ms，夠長到 RMS 不抖，又短到跟得上音節。 */
export const ANALYSER_FFT_SIZE = 2048

/**
 * 排進播放佇列的一句。
 *
 * `wav === null` 的項目**不要**送進這裡（翻譯／TTS 失敗、逾時、模式不需要語音）：
 * 那一句不出聲、泡泡整句顯示，由呼叫端（`main.ts`）直接處理，不進佇列。
 */
export interface SpeechItem {
  /** 打斷編號；`clear()` 之後比它小的 epoch 一律丟棄（紅線 6）。 */
  epoch: number
  /** 同一 epoch 內的句序。Main 已經依 (epoch, seq) 排序，這裡不再排序。 */
  seq: number
  /** 中文原句（泡泡文字）；`null` 表示過場音，只出聲不出泡泡。 */
  text: string | null
  wav: ArrayBuffer | null
  /** 音訊長度（毫秒），泡泡打字速度＝中文字數 ÷ 這個值。 */
  durationMs: number
  /** 收到 wav 的 wall clock，用來算 `queueMs`。 */
  receivedAtMs: number
}

/** 一句實際開始出聲時回報給呼叫端的資訊。 */
export interface PlaybackStartInfo {
  epoch: number
  seq: number
  /** 泡泡文字；`null` 表示過場音（不顯示泡泡，也不要回報 §1.7 的時間戳）。 */
  text: string | null
  durationMs: number
  /** 開始播放的 wall clock（{@link PlaybackHost.now}）。 */
  startedAtMs: number
  /** 從收到 wav 到開始播放的耗時（解碼＋排隊），只在 log 用。 */
  queueMs: number
}

/** 哪一句；過場音的 `seq` 是 -1。 */
export type PlaybackItemId = Pick<SpeechItem, 'epoch' | 'seq'>

export interface SpeechPlayerOptions {
  host?: PlaybackHost
  /** 一句開始出聲。泡泡打字從這一刻起算；§1.7 的 (e) 時間戳也在這裡回報。 */
  onPlayStart?(info: PlaybackStartInfo): void
  /** 佇列空了而且沒有正在播的（包含 `clear()` 之後）。 */
  onIdle?(): void
  /** 每次嘴型取樣（已平滑、已夾限）；接到 `stage.setMouth()`。 */
  onMouth?(shape: MouthShape): void
  /** 解碼或播放失敗。**不會**中斷佇列：這句跳過，繼續下一句。 */
  onError?(error: Error, item: PlaybackItemId): void
  /** 看門狗：超過音訊長度＋{@link PLAYBACK_STALL_MS} 還沒播完，已停掉這句、改播下一句。 */
  onStall?(item: PlaybackItemId): void
  /** 嘴型取樣間隔（毫秒）；預設 {@link MOUTH_TICK_MS}。 */
  tickMs?: number
}

export interface SpeechPlayer {
  /** 排進佇列尾端。舊 epoch、`wav === null`、已 dispose 的項目會被忽略。 */
  enqueue(item: SpeechItem): void
  /** 打斷：立刻停聲、清空佇列、嘴巴歸零；之後 epoch 小於 `epoch` 的項目一律丟棄。 */
  clear(epoch: number): void
  /** 是否正在出聲。 */
  readonly playing: boolean
  /** 還有事沒做完：正在解碼、正在出聲，或佇列裡還有句子。 */
  readonly busy: boolean
  /** 排隊中（還沒開始出聲）的句數；正在解碼的那一句已經離開佇列。 */
  readonly queued: number
  /** 停聲、拆圖、關 AudioContext。之後所有方法都是空操作。 */
  dispose(): void
}

interface PlayingEntry {
  item: SpeechItem
  source: AudioBufferSourceLike
  /** 到這個時間還沒收到 `onended` 就當成卡住。 */
  deadlineMs: number
}

/**
 * 建播放佇列。
 *
 * 設計重點：
 * - **同一時間只有一個 `AudioBufferSourceNode`**，所以上層不可能疊聲；
 * - 解碼是非同步的，所以用 `starting` 旗標＋`generation` 計數防止「解碼期間又觸發一次播放」
 *   和「`clear()` 之後舊解碼回來繼續播」；
 * - 每句失敗（解碼爆掉、格式不支援）就跳過，不會讓整條佇列卡死。
 */
export function createSpeechPlayer(options: SpeechPlayerOptions = {}): SpeechPlayer {
  const host = options.host ?? defaultPlaybackHost()
  const tickMs = options.tickMs ?? MOUTH_TICK_MS

  const queue: SpeechItem[] = []
  const follower = new MouthFollower()

  let context: PlaybackContextLike | null = null
  let analyser: AnalyserLike | null = null
  let scratch: Float32Array | null = null
  let current: PlayingEntry | null = null
  let timer: TimerLike = null
  /** `clear()` 的次數：解碼是非同步的，用它判斷手邊的工作是否已經過期。 */
  let generation = 0
  let starting = false
  let disposed = false
  let epochFloor = 0

  const emitMouth = (shape: MouthShape): void => {
    options.onMouth?.(shape)
  }

  const stopTick = (): void => {
    if (timer === null) return
    host.clearInterval(timer)
    timer = null
  }

  const sample = (): void => {
    if (disposed) return
    if (!current || !analyser || !scratch) {
      // 沒有在播了：收掉嘴巴並停掉計時器（句尾與 clear 都走這裡）。
      stopTick()
      emitMouth(follower.reset())
      return
    }
    if (host.now() >= current.deadlineMs) {
      const { epoch, seq } = current.item
      stopCurrent()
      options.onStall?.({ epoch, seq })
      playNext()
      return
    }
    analyser.getFloatTimeDomainData(scratch)
    emitMouth(follower.update(mouthFromRms(rmsOf(scratch))))
  }

  const startTick = (): void => {
    if (disposed || timer !== null) return
    // 嘴型取樣的固定節拍，也是播放看門狗的時鐘；停播就清掉。
    // ast-grep-ignore: hl2d-no-set-interval
    timer = host.setInterval(sample, tickMs)
  }

  /** 建播放用的 context（含 autoplay 的 resume）與 AnalyserNode。AnalyserNode 直接串到 destination。 */
  const ensureContext = async (): Promise<PlaybackContextLike> => {
    if (context) {
      // 每句都 resume 一次：context 可能被瀏覽器在背景時掛起。
      try {
        await context.resume()
      } catch {
        // resume 失敗不擋播放：下一句會再試。
      }
      return context
    }
    const ctx = host.createAudioContext()
    const node = ctx.createAnalyser()
    node.fftSize = ANALYSER_FFT_SIZE
    node.connect(ctx.destination)
    context = ctx
    analyser = node
    scratch = new Float32Array(ANALYSER_FFT_SIZE)
    try {
      await ctx.resume()
    } catch {
      // 同上：autoplay 被擋下時先試著播，音效卡就緒後自然會出現。
    }
    return ctx
  }

  const stopCurrent = (): void => {
    const entry = current
    current = null
    if (!entry) return
    entry.source.onended = null
    try {
      entry.source.stop()
    } catch {
      // 已經自己結束了。
    }
    try {
      entry.source.disconnect()
    } catch {
      // 拆圖失敗就算了。
    }
  }

  const playNext = (): void => {
    // 三個守門：已 dispose、正在解碼、**正在響**。第三個是「絕不疊聲」的最後一道鎖：
    // 解碼完到這一句真正結束之間，新進來的句子只能排隊。
    if (disposed || starting || current !== null) return
    // 取走頭部就同時標記為「正在處理」：解碼失敗的項目也要離開佇列，
    // 否則它會一直卡在頭部被重新解碼（無限重試）。
    const item = queue.shift()
    if (!item) {
      stopTick()
      emitMouth(follower.reset())
      options.onIdle?.()
      return
    }
    starting = true
    const gen = generation
    void (async () => {
      try {
        const ctx = await ensureContext()
        const wav = item.wav
        if (wav === null) return
        const buffer = await ctx.decodeAudioData(wav)
        // 解碼期間可能被 clear() 或 dispose()，過期就丟掉。
        if (disposed || gen !== generation) return

        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.connect(analyser ?? ctx.destination)
        const startedAtMs = host.now()
        const entry: PlayingEntry = { item, source, deadlineMs: startedAtMs + buffer.duration * 1000 + PLAYBACK_STALL_MS }
        current = entry
        source.onended = () => {
          if (current !== entry) return
          current = null
          starting = false
          playNext()
        }
        source.start()
        startTick()
        options.onPlayStart?.({
          epoch: item.epoch,
          seq: item.seq,
          text: item.text,
          durationMs: item.durationMs,
          startedAtMs,
          queueMs: Math.max(0, startedAtMs - item.receivedAtMs)
        })
      } catch (error) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)), { epoch: item.epoch, seq: item.seq })
      } finally {
        starting = false
        // 解碼失敗或中途過期時繼續往下一句走，不要卡住整條佇列。
        if (!disposed && current === null) playNext()
      }
    })()
  }

  return {
    enqueue(item: SpeechItem): void {
      if (disposed) return
      // 紅線 6：打斷後的舊 epoch 一律丟棄，不補播。
      if (item.epoch < epochFloor) return
      // 沒有 wav 的項目不進佇列（不出聲）：泡泡由呼叫端直接顯示。
      if (item.wav === null) return
      queue.push(item)
      playNext()
    },

    clear(epoch: number): void {
      if (Number.isFinite(epoch)) epochFloor = Math.max(epochFloor, epoch)
      generation += 1
      starting = false
      queue.length = 0
      stopCurrent()
      stopTick()
      emitMouth(follower.reset())
      options.onIdle?.()
    },

    get busy(): boolean {
      return starting || current !== null || queue.length > 0
    },

    get playing(): boolean {
      return current !== null
    },

    get queued(): number {
      return queue.length
    },

    dispose(): void {
      if (disposed) return
      this.clear(0)
      disposed = true
      const ctx = context
      context = null
      analyser = null
      scratch = null
      if (ctx) {
        void ctx.close().catch(() => {
          // 關不掉就算了；進程退出時會一起回收。
        })
      }
    }
  }
}
