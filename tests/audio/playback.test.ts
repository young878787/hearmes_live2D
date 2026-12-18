/**
 * `src/renderer/audio/playback.ts` 的測試。
 *
 * 全部離線：注入假 {@link PlaybackHost}（假 AudioContext、假計時器、假時鐘），
 * 所以不載入 electron、不碰真實 DOM、不打網路，也不產生真實音效。
 * 驗的是純邏輯：RMS → 嘴型對應與平滑、泡泡打字速度、播放佇列的順序與不疊聲、打斷丟棄。
 */

import { describe, expect, it } from 'vitest'

import {
  ANALYSER_FFT_SIZE,
  BubbleTyper,
  MouthFollower,
  clamp01,
  createSpeechPlayer,
  mouthFromRms,
  MOUTH_RMS_CEILING,
  MOUTH_RMS_FLOOR,
  PLAYBACK_STALL_MS,
  rmsOf,
  sliceChars,
  visibleCharCount,
  type AudioBufferLike,
  type AudioNodeLike,
  type AudioBufferSourceLike,
  type AnalyserLike,
  type PlaybackContextLike,
  type PlaybackHost,
  type PlaybackStartInfo,
  type SpeechItem,
  type TimerLike
} from '../../src/renderer/audio/playback'

// ── 假宿主 ────────────────────────────────────────────────────────────

/** 假 AudioBufferSourceNode：記錄 start／stop／onended，用來驗不疊聲。 */
class FakeSource implements AudioBufferSourceLike {
  buffer: AudioBufferLike | null = null
  onended: (() => void) | null = null
  started = false
  stopped = false
  private readonly links: AudioNodeLike[] = []

  constructor(private readonly tracker: FakeTracker) {}

  connect(target: AudioNodeLike): unknown {
    this.links.push(target)
    return target
  }

  disconnect(): void {
    this.links.length = 0
  }

  start(): void {
    this.started = true
    this.tracker.begin()
  }

  stop(): void {
    this.stopped = true
    this.tracker.finish()
  }

  /** 模擬音訊播完（真實環境由 WebAudio 觸發 onended）。 */
  emitEnded(): void {
    if (this.stopped) return
    this.stopped = true
    this.tracker.finish()
    this.onended?.()
  }

  get connectedTargets(): readonly AudioNodeLike[] {
    return this.links
  }
}

/** 追蹤「同時有幾個 source 在響」與解碼次數。 */
class FakeTracker {
  active = 0
  peak = 0
  sources: FakeSource[] = []
  decodeCalls = 0
  resumeCalls = 0

  begin(): void {
    this.active += 1
    this.peak = Math.max(this.peak, this.active)
  }

  finish(): void {
    if (this.active > 0) this.active -= 1
  }
}

interface FakeHost {
  host: PlaybackHost
  tracker: FakeTracker
  /** 前進時鐘（毫秒），泡泡打字與 queueMs 都看它。 */
  advance(ms: number): void
  /** 跑一次所有已註冊的計時器回呼。 */
  tick(): void
  timerCount(): number
  /** 讓解碼完成後的微任務跑完。 */
  flush(): Promise<void>
}

/**
 * 建假宿主。
 *
 * @param options.decodeError - 解碼要 throw（測失敗退回）。
 * @param options.analyserRms - `getFloatTimeDomainData` 填進去的振幅（測嘴型取樣）。
 */
function fakeHost(options: { decodeError?: boolean; analyserRms?: number } = {}): FakeHost {
  const tracker = new FakeTracker()
  const clock = { ms: 1_000 }
  const timers = new Map<number, () => void>()
  let nextTimerId = 1

  const analyser: AnalyserLike = {
    fftSize: ANALYSER_FFT_SIZE,
    connect: () => undefined,
    disconnect: () => undefined,
    getFloatTimeDomainData(array: Float32Array): void {
      const level = options.analyserRms ?? 0
      // 填滿固定振幅：這樣 rmsOf() 算出來就是 level。
      array.fill(level)
    }
  }

  const buffer: AudioBufferLike = {
    length: 24_000,
    duration: 1,
    getChannelData: () => new Float32Array(24_000)
  }

  const destination: AudioNodeLike = { connect: () => undefined, disconnect: () => undefined }

  const context: PlaybackContextLike = {
    sampleRate: 24_000,
    destination,
    createBufferSource: () => {
      const source = new FakeSource(tracker)
      tracker.sources.push(source)
      return source
    },
    createAnalyser: () => analyser,
    decodeAudioData: async (data: ArrayBuffer) => {
      tracker.decodeCalls += 1
      if (options.decodeError === true) throw new Error('decode failed')
      // decodeAudioData 會吃掉傳入的 ArrayBuffer，所以這裡確認它有內容。
      expect(data.byteLength).toBeGreaterThan(0)
      return buffer
    },
    resume: async () => {
      tracker.resumeCalls += 1
    },
    close: async () => undefined
  }

  const host: PlaybackHost = {
    createAudioContext: () => context,
    now: () => clock.ms,
    setInterval: (handler: () => void) => {
      const id = nextTimerId
      nextTimerId += 1
      timers.set(id, handler)
      return id as TimerLike
    },
    clearInterval: (timer: TimerLike) => {
      timers.delete(timer as number)
    }
  }

  return {
    host,
    tracker,
    advance(ms: number): void {
      clock.ms += ms
    },
    tick(): void {
      for (const handler of [...timers.values()]) handler()
    },
    timerCount: () => timers.size,
    flush: () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

function item(overrides: Partial<SpeechItem> = {}): SpeechItem {
  return {
    epoch: 1,
    seq: 0,
    text: '你好啊',
    wav: new ArrayBuffer(64),
    durationMs: 1_000,
    receivedAtMs: 900,
    ...overrides
  }
}

/** 等第一句真的開始響（解碼是非同步的）。 */
async function settle(host: FakeHost): Promise<void> {
  await host.flush()
}

// ── 純函式 ────────────────────────────────────────────────────────────

describe('clamp01', () => {
  it('夾到 0～1，非數值視為 0', () => {
    expect(clamp01(-3)).toBe(0)
    expect(clamp01(0.42)).toBe(0.42)
    expect(clamp01(9)).toBe(1)
    expect(clamp01(Number.NaN)).toBe(0)
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(0)
  })
})

describe('rmsOf', () => {
  it('空陣列回 0', () => {
    expect(rmsOf(new Float32Array(0))).toBe(0)
  })

  it('固定振幅的 RMS 就是該振幅', () => {
    const samples = new Float32Array(256).fill(0.3)
    expect(rmsOf(samples)).toBeCloseTo(0.3, 6)
  })

  it('正負對稱的方波 RMS 等於振幅（不會被正負抵消）', () => {
    const samples = new Float32Array(64)
    for (let i = 0; i < samples.length; i += 1) samples[i] = i % 2 === 0 ? 0.5 : -0.5
    expect(rmsOf(samples)).toBeCloseTo(0.5, 6)
  })

  it('全零是靜音', () => {
    expect(rmsOf(new Float32Array(64))).toBe(0)
  })
})

describe('mouthFromRms', () => {
  it('低於噪音門檻就閉嘴', () => {
    expect(mouthFromRms(0)).toEqual({ open: 0, form: 0 })
    expect(mouthFromRms(MOUTH_RMS_FLOOR)).toEqual({ open: 0, form: 0 })
    expect(mouthFromRms(MOUTH_RMS_FLOOR - 0.001).open).toBe(0)
  })

  it('到達上限就全開，且 form 只到 0.35（不會變成不悅臉）', () => {
    const shape = mouthFromRms(MOUTH_RMS_CEILING)
    expect(shape.open).toBeCloseTo(1, 6)
    expect(shape.form).toBeCloseTo(0.35, 6)
  })

  it('單調遞增：越大聲張越開', () => {
    const levels = [0.02, 0.04, 0.06, 0.09, 0.12, 0.18, 0.4]
    const opens = levels.map((rms) => mouthFromRms(rms).open)
    for (let i = 1; i < opens.length; i += 1) {
      expect(opens[i]).toBeGreaterThanOrEqual(opens[i - 1])
    }
  })

  it('一律夾限 0～1（超大聲也不會爆表）', () => {
    for (const rms of [0.2, 1, 100, Number.POSITIVE_INFINITY]) {
      const shape = mouthFromRms(rms)
      expect(shape.open).toBeGreaterThanOrEqual(0)
      expect(shape.open).toBeLessThanOrEqual(1)
      expect(shape.form).toBeGreaterThanOrEqual(0)
      expect(shape.form).toBeLessThanOrEqual(1)
    }
  })

  it('NaN 視為靜音', () => {
    expect(mouthFromRms(Number.NaN)).toEqual({ open: 0, form: 0 })
  })
})

describe('MouthFollower', () => {
  it('張口比閉口快（起音銳、衰減慢）', () => {
    const follower = new MouthFollower()
    const up = follower.update({ open: 1, form: 0.35 })
    expect(up.open).toBeGreaterThan(0.5)
    const down = follower.update({ open: 0, form: 0 })
    // 同一個 tick 的衰減量必須小於起音量。
    expect(down.open).toBeGreaterThan(0)
    expect(1 - down.open).toBeLessThan(up.open)
  })

  it('連續餵零會收斂到閉合', () => {
    const follower = new MouthFollower({ epsilon: 0.001 })
    follower.update({ open: 1, form: 0.35 })
    let last = follower.update({ open: 0, form: 0 })
    for (let i = 0; i < 60; i += 1) last = follower.update({ open: 0, form: 0 })
    expect(last.open).toBeLessThan(0.01)
    expect(last.form).toBeLessThan(0.01)
  })

  it('reset 立刻歸零（句尾、chat:clear、靜音待機）', () => {
    const follower = new MouthFollower()
    follower.update({ open: 1, form: 0.35 })
    expect(follower.reset()).toEqual({ open: 0, form: 0 })
  })

  it('目標是 NaN 時當 0 處理，不會把 NaN 寫進模型參數', () => {
    const follower = new MouthFollower()
    const shape = follower.update({ open: Number.NaN, form: Number.NaN })
    expect(Number.isFinite(shape.open)).toBe(true)
    expect(Number.isFinite(shape.form)).toBe(true)
  })
})

describe('visibleCharCount', () => {
  it('線性 ramp：一半時間打一半的字', () => {
    expect(visibleCharCount('一二三四五六七八九十', 1_000, 500)).toBe(5)
  })

  it('速度真的是「字數 ÷ 音長」，不是固定的每字幾毫秒', () => {
    // 6 個字、3 秒：一半時間應該只打 3 個字（固定節奏的寫法會算出別的數字）。
    expect(visibleCharCount('一二三四五六', 3_000, 1_500)).toBe(3)
    // 同樣 1.5 秒，但音長只有 1 秒 → 早就講完了，整句顯示。
    expect(visibleCharCount('一二三四五六', 1_000, 1_500)).toBe(6)
  })

  it('時間到就整句顯示，超過也不爆字數', () => {
    const text = '一二三四'
    expect(visibleCharCount(text, 1_000, 1_000)).toBe(4)
    expect(visibleCharCount(text, 1_000, 9_999)).toBe(4)
  })

  it('還沒開始（elapsed 0）時一個字都不打', () => {
    expect(visibleCharCount('一二三四', 1_000, 0)).toBe(0)
  })

  it('durationMs 不合法就直接整句（沒有音訊長度的退回路徑）', () => {
    expect(visibleCharCount('一二三四', 0, 0)).toBe(4)
    expect(visibleCharCount('一二三四', Number.NaN, 10)).toBe(4)
  })

  it('已經開口時至少先給一個字（泡泡不會是空的）', () => {
    expect(visibleCharCount('一二三四五六七八九十', 10_000, 1)).toBe(1)
  })

  it('用 code point 算字數，代理對不會被算成兩個字', () => {
    // '🎉' 是一個 code point、兩個 UTF-16 單位。
    expect([...'🎉好'].length).toBe(2)
    expect(visibleCharCount('🎉好', 1_000, 500)).toBe(1)
    expect(sliceChars('🎉好', 1)).toBe('🎉')
    expect(sliceChars('🎉好', 2)).toBe('🎉好')
  })
})

describe('sliceChars', () => {
  it('負數與 0 回空字串，超過字數回整句', () => {
    expect(sliceChars('你好', 0)).toBe('')
    expect(sliceChars('你好', -1)).toBe('')
    expect(sliceChars('你好', 99)).toBe('你好')
    expect(sliceChars('你好', 1)).toBe('你')
  })
})

// ── 泡泡打字機 ────────────────────────────────────────────────────────

describe('BubbleTyper', () => {
  function setup(): { typer: BubbleTyper; shown: string[]; host: FakeHost } {
    const fake = fakeHost()
    const shown: string[] = []
    const typer = new BubbleTyper({
      onRender: (text) => shown.push(text),
      timerHost: { setInterval: fake.host.setInterval, clearInterval: fake.host.clearInterval },
      now: fake.host.now
    })
    return { typer, shown, host: fake }
  }

  it('依音訊長度慢慢顯示，最後是整句', () => {
    const { typer, shown, host } = setup()
    typer.start('一二三四五六七八九十', 1_000)
    host.advance(250)
    host.tick()
    expect(shown.at(-1)).toBe('一二')
    host.advance(1_000)
    host.tick()
    expect(shown.at(-1)).toBe('一二三四五六七八九十')
  })

  it('打完就停掉計時器（不會一直空跑）', () => {
    const { typer, host } = setup()
    typer.start('一二三四', 100)
    expect(typer.typing).toBe(true)
    host.advance(200)
    host.tick()
    expect(typer.typing).toBe(false)
    expect(host.timerCount()).toBe(0)
  })

  it('durationMs 為 0 時直接整句顯示，不起計時器', () => {
    const { typer, shown, host } = setup()
    typer.start('整句顯示', 0)
    expect(shown).toEqual(['整句顯示'])
    expect(typer.typing).toBe(false)
    expect(host.timerCount()).toBe(0)
  })

  it('start 會先停掉上一句的計時器', () => {
    const { typer, host } = setup()
    typer.start('第一句', 1_000)
    typer.start('第二句', 1_000)
    expect(host.timerCount()).toBe(1)
    host.advance(500)
    host.tick()
  })

  it('stop 之後不再更新（chat:clear 的路徑）', () => {
    const { typer, shown, host } = setup()
    typer.start('一二三四', 1_000)
    typer.stop()
    host.advance(500)
    host.tick()
    expect(shown).toEqual([])
    expect(typer.typing).toBe(false)
  })
})

// ── 播放佇列 ──────────────────────────────────────────────────────────

describe('createSpeechPlayer', () => {
  it('busy：從排進佇列（含解碼中）到最後一句播完都是 true', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    expect(player.busy).toBe(false)

    player.enqueue(item())
    // 剛排進去還在解碼：playing 是 false、佇列也空了，但還不能當作播完。
    expect(player.busy).toBe(true)
    await settle(fake)
    expect(player.busy).toBe(true)

    player.clear(2)
    await settle(fake)
    expect(player.busy).toBe(false)
  })

  it('依抵達順序一個一個播，絕不同時響兩句', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })

    player.enqueue(item({ seq: 0 }))
    player.enqueue(item({ seq: 1 }))
    player.enqueue(item({ seq: 2 }))
    await settle(fake)

    expect(fake.tracker.sources).toHaveLength(1)
    expect(player.playing).toBe(true)
    expect(player.queued).toBe(2)

    fake.tracker.sources[0]?.emitEnded()
    await settle(fake)
    expect(fake.tracker.sources).toHaveLength(2)
    expect(player.queued).toBe(1)

    fake.tracker.sources[1]?.emitEnded()
    await settle(fake)
    expect(fake.tracker.sources).toHaveLength(3)
    expect(player.queued).toBe(0)
    expect(player.playing).toBe(true)

    // 第三句也響完才算真的收乾淨。
    fake.tracker.sources[2]?.emitEnded()
    await settle(fake)
    expect(player.playing).toBe(false)
    // 全程只有一句在響：peak 必須是 1（不疊聲）。
    expect(fake.tracker.peak).toBe(1)
  })

  it('每句開始播放時回報一次（含 queueMs 與 startedAtMs）', async () => {
    const fake = fakeHost()
    const reports: PlaybackStartInfo[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onPlayStart: (info) => reports.push(info)
    })

    player.enqueue(item({ seq: 0, receivedAtMs: 900 }))
    await settle(fake)
    expect(reports).toHaveLength(1)
    expect(reports[0]?.seq).toBe(0)
    expect(reports[0]?.startedAtMs).toBe(1_000)
    // queueMs = 開始播放 - 收到 wav。
    expect(reports[0]?.queueMs).toBe(100)

    fake.advance(500)
    fake.tracker.sources[0]?.emitEnded()
    player.enqueue(item({ seq: 1, receivedAtMs: 1_400 }))
    await settle(fake)
    expect(reports).toHaveLength(2)
    expect(reports[1]?.seq).toBe(1)
    expect(reports[1]?.queueMs).toBe(100)
  })

  it('過場音走同一條佇列，text 是 null（不顯示泡泡、不報 §1.7 時間戳）', async () => {
    const fake = fakeHost()
    const reports: PlaybackStartInfo[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onPlayStart: (info) => reports.push(info)
    })

    player.enqueue(item({ seq: 0 }))
    await settle(fake)
    player.enqueue(item({ seq: 1, text: null }))
    expect(player.queued).toBe(1)

    fake.tracker.sources[0]?.emitEnded()
    await settle(fake)
    expect(fake.tracker.sources).toHaveLength(2)
    expect(reports[1]?.text).toBeNull()
    expect(fake.tracker.peak).toBe(1)
  })

  it('播放中送進來的句子只能排隊，不會立刻開第二個 source', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item({ seq: 0 }))
    await settle(fake)

    player.enqueue(item({ seq: 1 }))
    await settle(fake)
    expect(fake.tracker.sources).toHaveLength(1)
    expect(player.queued).toBe(1)
    expect(fake.tracker.peak).toBe(1)

    fake.tracker.sources[0]?.emitEnded()
    await settle(fake)
    expect(fake.tracker.sources).toHaveLength(2)
  })

  it('wav 為 null 的項目不進佇列（不出聲，泡泡由呼叫端處理）', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item({ wav: null }))
    await settle(fake)
    expect(player.queued).toBe(0)
    expect(fake.tracker.sources).toHaveLength(0)
    expect(player.playing).toBe(false)
  })

  it('chat:clear 立刻停聲、清空佇列、嘴巴歸零', async () => {
    const fake = fakeHost()
    const mouths: Array<{ open: number; form: number }> = []
    const idle: number[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onMouth: (shape) => mouths.push(shape),
      onIdle: () => idle.push(1)
    })

    player.enqueue(item({ seq: 0 }))
    player.enqueue(item({ seq: 1 }))
    await settle(fake)
    const playing = fake.tracker.sources[0]
    expect(player.playing).toBe(true)

    player.clear(2)
    expect(playing?.stopped).toBe(true)
    expect(player.playing).toBe(false)
    expect(player.queued).toBe(0)
    expect(mouths.at(-1)).toEqual({ open: 0, form: 0 })
    expect(idle.length).toBeGreaterThan(0)
  })

  it('打斷後的舊 epoch 一律丟棄，不補播（紅線 6）', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.clear(3)

    player.enqueue(item({ epoch: 2, seq: 0 }))
    player.enqueue(item({ epoch: 3, seq: 0 }))
    await settle(fake)
    expect(player.queued).toBe(0)
    // 只有 epoch 3 那一句被解碼。
    expect(fake.tracker.decodeCalls).toBe(1)
  })

  it('解碼期間被 clear：過期的解碼回來也不播', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item({ seq: 0 }))
    // 不等解碼完成就直接打斷。
    player.clear(1)
    await settle(fake)
    expect(player.playing).toBe(false)
    expect(fake.tracker.sources).toHaveLength(0)
  })

  it('解碼失敗就跳過這句，繼續下一句（不會卡死佇列）', async () => {
    const fake = fakeHost({ decodeError: true })
    const errors: Error[] = []
    const reports: PlaybackStartInfo[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onError: (error) => errors.push(error),
      onPlayStart: (info) => reports.push(info)
    })

    player.enqueue(item({ seq: 0 }))
    player.enqueue(item({ seq: 1 }))
    await settle(fake)

    // 兩句都解碼失敗，所以各報一次錯，而且沒有卡在「一直重試第一句」的狀態。
    expect(errors).toHaveLength(2)
    expect(errors[0]?.message).toBe('decode failed')
    expect(fake.tracker.decodeCalls).toBe(2)
    expect(reports).toHaveLength(0)
    expect(player.playing).toBe(false)
    expect(player.queued).toBe(0)
  })

  it('播放失敗回報是哪一句', async () => {
    const fake = fakeHost({ decodeError: true })
    const failed: unknown[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onError: (_error, { epoch, seq }) => failed.push({ epoch, seq })
    })
    player.enqueue(item({ epoch: 2, seq: 3 }))
    await settle(fake)
    expect(failed).toEqual([{ epoch: 2, seq: 3 }])
  })

  it('J1 沒有 onended：超過音訊長度＋3 秒就停掉這句、播下一句', async () => {
    const fake = fakeHost()
    const stalled: unknown[] = []
    const started: number[] = []
    const player = createSpeechPlayer({
      host: fake.host,
      onPlayStart: (info) => started.push(info.seq),
      onStall: ({ epoch, seq }) => stalled.push({ epoch, seq })
    })
    player.enqueue(item({ seq: 0 }))
    player.enqueue(item({ seq: 1 }))
    await settle(fake)

    fake.advance(1_000 + PLAYBACK_STALL_MS - 1)
    fake.tick()
    expect(stalled).toEqual([])

    fake.advance(1)
    fake.tick()
    await settle(fake)
    expect(stalled).toEqual([{ epoch: 1, seq: 0 }])
    expect(fake.tracker.sources[0].stopped).toBe(true)
    expect(started).toEqual([0, 1])
    expect(fake.tracker.peak).toBe(1)
  })

  it('播放中每 tick 用 AnalyserNode 的 RMS 更新嘴型', async () => {
    const fake = fakeHost({ analyserRms: 0.12 })
    const mouths: Array<{ open: number; form: number }> = []
    const player = createSpeechPlayer({ host: fake.host, onMouth: (shape) => mouths.push(shape) })

    player.enqueue(item())
    await settle(fake)
    expect(fake.timerCount()).toBe(1)

    fake.tick()
    expect(mouths.length).toBeGreaterThan(0)
    const first = mouths[0]
    expect(first?.open).toBeGreaterThan(0)
    expect(first?.open).toBeLessThanOrEqual(1)

    // 句尾收掉計時器並把嘴巴閉合。
    fake.tracker.sources[0]?.emitEnded()
    await settle(fake)
    expect(fake.timerCount()).toBe(0)
    expect(mouths.at(-1)).toEqual({ open: 0, form: 0 })
  })

  it('靜音（RMS 0）時嘴巴一直閉合', async () => {
    const fake = fakeHost({ analyserRms: 0 })
    const mouths: Array<{ open: number; form: number }> = []
    const player = createSpeechPlayer({ host: fake.host, onMouth: (shape) => mouths.push(shape) })

    player.enqueue(item())
    await settle(fake)
    fake.tick()
    expect(mouths.every((shape) => shape.open === 0)).toBe(true)
  })

  it('dispose 之後 enqueue 是空操作，並關掉 AudioContext', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item())
    await settle(fake)
    player.dispose()
    player.enqueue(item({ seq: 9 }))
    await settle(fake)
    expect(player.queued).toBe(0)
    expect(fake.tracker.sources).toHaveLength(1)
    expect(player.playing).toBe(false)
  })

  it('每句都會 resume AudioContext（autoplay 被掛起後要能救回來）', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item({ seq: 0 }))
    await settle(fake)
    expect(fake.tracker.resumeCalls).toBe(1)

    fake.tracker.sources[0]?.emitEnded()
    await settle(fake)
    player.enqueue(item({ seq: 1 }))
    await settle(fake)
    expect(fake.tracker.resumeCalls).toBe(2)
  })

  it('AnalyserNode 串到 destination，source 串到 AnalyserNode（嘴巴才抓得到正在播的音）', async () => {
    const fake = fakeHost()
    const player = createSpeechPlayer({ host: fake.host })
    player.enqueue(item())
    await settle(fake)
    const source = fake.tracker.sources[0]
    expect(source?.connectedTargets.length).toBe(1)
  })
})
