/**
 * Smart Turn：判斷「這輪講完了沒」（總體計畫 §2.1 第 4 階段）。
 *
 * 模型：`pipecat-ai/smart-turn-v3`（BSD-2-Clause），ONNX 契約：
 *   輸入 `input_features`：float32 `[1, 80, 800]`（見 `mel.ts`）
 *   輸出 `logits`：`[1, 1]`，**已經是 sigmoid 機率**，不需要再過一次 sigmoid
 *   判定：`p > 0.5` → 講完
 *
 * 三塊，一樣按「可測性」切：
 *   1. `SlidingTail`：純邏輯，保留最近 N 個取樣（模型只看最後 8 秒）。
 *   2. `TurnDetector`：純邏輯的輪次狀態機，時鐘與探測函式都注入，可完全單元測試。
 *   3. `loadSmartTurn()`：真正吃 `onnxruntime-node` 的部分，缺 addon 或缺模型時降級。
 */

import {
  FALLBACK_SILENCE_MS,
  SMART_TURN_FILE,
  SMART_TURN_INPUT_NAME,
  SMART_TURN_OUTPUT_NAME,
  SMART_TURN_THRESHOLD,
  TURN_HARD_TIMEOUT_MS,
  TURN_MIN_SPEECH_MS,
  TURN_PROBE_COOLDOWN_MS,
  TURN_PROBE_SILENCE_MS
} from './constants'
import { FEATURE_LENGTH, N_MELS, NUM_FRAMES, computeLogMelFeatures } from './mel'
import type { TurnEndReason } from '@shared/utility-protocol'

/** 時鐘注入點；預設用 `Date.now`，測試會換成可控制的序列。 */
export type Clock = () => number

/**
 * 保留最近 `capacity` 個取樣的環形緩衝。
 *
 * 為什麼需要：Smart Turn 只看最後 8 秒，但音訊是一塊一塊送進來的；
 * 沒有這層就得在別處維護一份完整錄音，白白吃掉記憶體。
 */
export class SlidingTail {
  private readonly buf: Float32Array
  private head = 0
  private size = 0

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`capacity 必須是正整數，收到 ${capacity}`)
    }
    this.buf = new Float32Array(capacity)
  }

  /** 推入取樣；超過容量時最舊的自動被丟掉。 */
  push(samples: ArrayLike<number>): void {
    for (let i = 0; i < samples.length; i += 1) {
      this.buf[this.head] = samples[i]
      this.head = (this.head + 1) % this.capacity
      if (this.size < this.capacity) this.size += 1
    }
  }

  /**
   * 取出最近 `n` 個取樣，順序是舊→新。
   * 不足 `n` 個時回傳實際有的量，由呼叫端（`mel.fitWindow`）補零。
   */
  recent(n: number): Float32Array {
    const count = Math.min(n, this.size)
    const out = new Float32Array(count)
    // 最舊的一個在 (head − size + capacity) % capacity。
    let idx = (this.head - this.size + this.capacity) % this.capacity
    for (let i = 0; i < count; i += 1) {
      out[i] = this.buf[idx]
      idx = (idx + 1) % this.capacity
    }
    return out
  }

  /** 目前存了多少取樣。 */
  get length(): number {
    return this.size
  }

  reset(): void {
    this.head = 0
    this.size = 0
  }
}

// ── 輪次狀態機 ────────────────────────────────────────────────────────

/** 狀態機吐給管線的輪次事件。 */
export type TurnEvent =
  | { type: 'probe'; probability: number; speechMs: number }
  | { type: 'complete'; reason: TurnEndReason; probability: number | null }

/**
 * 探測函式：吃掉最近音訊、回傳「講完」的機率。
 * 模型缺席時不注入（`undefined`），狀態機會退回純靜音門檻。
 */
export type TurnProbe = (audio: Float32Array) => Promise<number>

export interface TurnDetectorOptions {
  now?: Clock
  /** Smart Turn 探測；不給就代表模型缺席。 */
  probe?: TurnProbe
  /** 取最近音訊（通常是 `() => tail.recent(128000)`）。 */
  tail: () => Float32Array
  onEvent: (event: TurnEvent) => void
  /** 以下都有預設值，測試會改小。 */
  threshold?: number
  minSpeechMs?: number
  probeCooldownMs?: number
  probeSilenceMs?: number
  fallbackSilenceMs?: number
  hardTimeoutMs?: number
}

/**
 * 一輪講說的結束判定。
 *
 * 狀態流：
 *   `idle` →（VAD 偵測到說話）`listening`
 *   `listening` →（VAD 交出完整段）觸發一次探測
 *     - 機率 > 門檻 → `complete('model')`
 *     - 講太短 → 不探測，靜音超過 `fallbackSilenceMs` → `complete('too-short')`
 *     - 靜音超過硬上限 → `complete('silence-timeout')`
 *     - 模型缺席 → 靜音超過 `fallbackSilenceMs` → `complete('fallback-silence')`
 *
 * 為什麼探測要 cooldown：一次停頓裡 VAD 可能交好幾段（句子中間的逗號），
 * 每段都打一次 8 秒窗的模型太浪費；cooldown 期間只更新計時、不重複推論。
 *
 * 探測是非同步的：等結果的期間又開口或已經換輪，那次結果就作廢（`activity`、`turn`）。
 */
export class TurnDetector {
  private readonly now: Clock
  private readonly probe: TurnProbe | undefined
  private readonly tail: () => Float32Array
  private readonly onEvent: (event: TurnEvent) => void
  private readonly threshold: number
  private readonly minSpeechMs: number
  private readonly probeCooldownMs: number
  private readonly probeSilenceMs: number
  private readonly fallbackSilenceMs: number
  private readonly hardTimeoutMs: number

  /** 本輪是否已在講（VAD 偵測到人聲）。 */
  private listening = false
  /** 本輪累計說話時長（毫秒），不含中間的停頓。 */
  private speechMs = 0
  /** 最後一次知道「還在講」的時間（毫秒）。 */
  private lastSpeechMs = 0
  /** 目前這段開始前的 `lastSpeechMs`；`null`＝這段是本輪第一段。只有語氣詞的段要退回這個值。 */
  private beforeSegmentMs: number | null = null
  /** 每次偵測到人聲就加一；探測前後不同代表等結果時又開口了。 */
  private activity = 0
  /** 每次 `reset()` 就加一；探測前後不同代表已經換輪。 */
  private turn = 0
  /** 上次探測的時間（毫秒）；`-Infinity` 表示還沒探過。 */
  private lastProbeMs = -Infinity
  /** 探測是否進行中（避免同一次停頓重入）。 */
  private probing = false
  /** 本輪是否已結算；結算後到 `reset()` 之前不再產生事件。 */
  private done = false

  constructor(options: TurnDetectorOptions) {
    this.now = options.now ?? (() => Date.now())
    this.probe = options.probe
    this.tail = options.tail
    this.onEvent = options.onEvent
    this.threshold = options.threshold ?? SMART_TURN_THRESHOLD
    this.minSpeechMs = options.minSpeechMs ?? TURN_MIN_SPEECH_MS
    this.probeCooldownMs = options.probeCooldownMs ?? TURN_PROBE_COOLDOWN_MS
    this.probeSilenceMs = options.probeSilenceMs ?? TURN_PROBE_SILENCE_MS
    this.fallbackSilenceMs = options.fallbackSilenceMs ?? FALLBACK_SILENCE_MS
    this.hardTimeoutMs = options.hardTimeoutMs ?? TURN_HARD_TIMEOUT_MS
  }

  /** VAD 偵測到「開始說話」。本輪第一次呼叫時開新的一輪，之後是同一輪接著講。 */
  markSpeechStart(atMs?: number): void {
    if (this.done) return
    const t = atMs ?? this.now()
    this.beforeSegmentMs = this.listening ? this.lastSpeechMs : null
    if (!this.listening) {
      this.listening = true
      this.speechMs = 0
    }
    this.markSpeechActive(t)
  }

  /** VAD 仍偵測到人聲：靜音從現在重新起算。管線每收一塊音訊就呼叫一次。 */
  markSpeechActive(atMs?: number): void {
    if (!this.listening || this.done) return
    this.activity += 1
    this.lastSpeechMs = atMs ?? this.now()
  }

  /**
   * 剛結束的這段只有語氣詞或沒有字：不累計時長，靜音從前一段結束繼續算。
   * 本輪還沒有有效的段時，從這段結束起算，讓這輪照短句的規則收掉。
   */
  discardSpeechSegment(): void {
    if (!this.listening || this.done) return
    if (this.beforeSegmentMs !== null) this.lastSpeechMs = this.beforeSegmentMs
    this.beforeSegmentMs = null
  }

  /**
   * VAD 交出一段完整語音。累計說話時長，並（視 cooldown）觸發一次探測。
   */
  markSpeechSegment(durationMs: number, atMs?: number): void {
    if (!this.listening || this.done) return
    const t = atMs ?? this.now()
    this.speechMs += Math.max(0, durationMs)
    this.lastSpeechMs = t
    void this.maybeProbe(t, true)
  }

  /**
   * 週期性呼叫：檢查靜音是否超過硬上限，或在停頓夠長時補一次探測。
   * 管線每秒呼叫幾次就夠；不需要每 100ms。
   */
  tick(): void {
    if (!this.listening || this.done) return
    const t = this.now()
    const silenceMs = t - this.lastSpeechMs

    if (silenceMs >= this.hardTimeoutMs) {
      this.complete('silence-timeout', null)
      return
    }

    // 太短不探測（見 maybeProbe），不必等到硬上限。
    if (this.speechMs < this.minSpeechMs && silenceMs >= this.fallbackSilenceMs) {
      this.complete('too-short', null)
      return
    }

    // 模型缺席時只能用靜音門檻判斷講完沒（總體計畫 §2.1 第 4 點的降級路徑）。
    if (!this.probe) {
      if (silenceMs >= this.fallbackSilenceMs) this.complete('fallback-silence', null)
      return
    }

    void this.maybeProbe(t, false)
  }

  /** 打斷或停止：結算本輪。已經 done 的話不會重複發事件。 */
  cancel(): void {
    if (this.done || !this.listening) return
    this.complete('cancelled', null)
  }

  /** 新一輪開始（送出 Hermes 之後）。 */
  reset(): void {
    this.listening = false
    this.speechMs = 0
    this.lastSpeechMs = 0
    this.beforeSegmentMs = null
    this.turn += 1
    this.lastProbeMs = -Infinity
    this.probing = false
    this.done = false
  }

  /** 本輪是否已結算（給管線判斷要不要繼續收音訊）。 */
  get isDone(): boolean {
    return this.done
  }

  /**
   * 條件式探測。`force` 代表「VAD 剛交出一段」，此時不必等停頓門檻。
   * 三種情況會安靜地不探：冷卻中、講太短、停頓不夠長。
   */
  private async maybeProbe(atMs: number, force: boolean): Promise<void> {
    if (this.done || !this.probe || this.probing) return
    if (atMs - this.lastProbeMs < this.probeCooldownMs) return
    // 講太短就不浪費一次推論：等靜音累積到門檻，tick 會再試。
    if (this.speechMs < this.minSpeechMs) return
    if (!force && atMs - this.lastSpeechMs < this.probeSilenceMs) return

    this.lastProbeMs = atMs
    this.probing = true
    const { activity, turn } = this
    let probability: number | null
    try {
      probability = await this.probe(this.tail())
    } catch {
      // 推論失敗不該讓整輪卡住：當成「沒講完」，繼續等靜音門檻。
      probability = null
    }
    // 已經換輪：`probing` 屬於新的一輪，不能動。
    if (turn !== this.turn) return
    this.probing = false
    // 等結果時又開口：這次看到的音訊已經過期。
    if (this.done || probability === null || activity !== this.activity) return

    this.onEvent({ type: 'probe', probability, speechMs: this.speechMs })
    if (probability > this.threshold) {
      this.complete('model', probability)
    }
  }

  private complete(reason: TurnEndReason, probability: number | null): void {
    if (this.done) return
    this.done = true
    this.onEvent({ type: 'complete', reason, probability })
  }
}

// ── onnxruntime 推論 ──────────────────────────────────────────────────

/** `SmartTurnRunner` 需要的最小 session 表面（讓測試可以注入假物件）。 */
export interface OrtSessionLike {
  run(feeds: Record<string, unknown>, options?: unknown): Promise<Record<string, { data: Float32Array }>>
}

/** 建輸入 Tensor 的函式；由 `loadSmartTurn` 從 onnxruntime 模塊取出來注入。 */
export type TensorFactory = (data: Float32Array, dims: readonly number[]) => unknown

/** Smart Turn 的單次探測結果。 */
export interface SmartTurnResult {
  /** 「講完」的機率（0～1）。 */
  probability: number
  /** 這次推論花多少毫秒（R6 的 500ms 門檻要看這個）。 */
  elapsedMs: number
}

/**
 * 把最近音訊丟進 Smart Turn 模型，拿回「講完」的機率。
 *
 * 前處理全在 `mel.ts`；這裡只負責組 Tensor、跑 `run()`、讀輸出。
 */
export class SmartTurnRunner {
  constructor(
    private readonly session: OrtSessionLike,
    private readonly makeTensor: TensorFactory,
    private readonly now: Clock = () => Date.now()
  ) {}

  /** 探測一次。`audio` 可以短於 8 秒（`mel.ts` 會在前端補零）。 */
  async probe(audio: ArrayLike<number>): Promise<SmartTurnResult> {
    const features = computeLogMelFeatures(audio)
    if (features.length !== FEATURE_LENGTH) {
      // 理論上不會發生：mel.ts 的幀數是由窗長推出來的。留這道檢查是為了
      // 萬一有人改了窗長常量，錯誤會在這裡顯式炸掉而不是塞給模型算出垃圾。
      throw new Error(`log-mel 長度 ${features.length} 與模型契約 ${FEATURE_LENGTH} 不符`)
    }

    const t0 = this.now()
    const outputs = await this.session.run(
      { [SMART_TURN_INPUT_NAME]: this.makeTensor(features, [1, N_MELS, NUM_FRAMES]) },
      undefined
    )
    const elapsedMs = this.now() - t0

    const logits = outputs[SMART_TURN_OUTPUT_NAME]
    if (!logits || logits.data.length === 0) {
      throw new Error(`Smart Turn 輸出缺少 '${SMART_TURN_OUTPUT_NAME}'`)
    }
    const raw = logits.data[0]
    if (!Number.isFinite(raw)) {
      throw new Error(`Smart Turn 輸出不是有限數：${String(raw)}`)
    }
    return { probability: raw, elapsedMs }
  }
}

export type SmartTurnLoadResult =
  | { ok: true; session: OrtSessionLike; makeTensor: TensorFactory }
  | { ok: false; reason: string }

/**
 * 嘗試載入 Smart Turn 模型。
 *
 * SessionOptions 對齊 pipecat `LocalSmartTurnAnalyzerV3`：sequential、
 * inter-op 1 緒、graph optimization 全開。intra-op 也用 1，因為 utility process
 * 跟 Live2D 渲染搶 CPU，開執行緒會把幀率壓下去（北極星：≥55fps）。
 */
export async function loadSmartTurn(modelPath?: string): Promise<SmartTurnLoadResult> {
  type OrtModule = {
    InferenceSession: { create(uri: string, options?: unknown): Promise<OrtSessionLike> }
    Tensor: new (type: string, data: Float32Array, dims: readonly number[]) => unknown
  }
  let ort: OrtModule
  try {
    ort = (await import('onnxruntime-node')) as unknown as OrtModule
  } catch (err) {
    return { ok: false, reason: `載入 onnxruntime-node 失敗：${errText(err)}` }
  }
  if (!modelPath) {
    return { ok: false, reason: '未提供 Smart Turn 模型路徑' }
  }
  try {
    const session = await ort.InferenceSession.create(modelPath, {
      executionMode: 'sequential',
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all'
    })
    const makeTensor: TensorFactory = (data, dims) => new ort.Tensor('float32', data, dims)
    return { ok: true, session, makeTensor }
  } catch (err) {
    return { ok: false, reason: `載入 Smart Turn 模型失敗（${modelPath}）：${errText(err)}` }
  }
}

/** Smart Turn 模型檔名（給 fetch-assets 與 Main 共用）。 */
export const smartTurnFileName = SMART_TURN_FILE

function errText(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] ?? String(err)
  return String(err)
}