import { describe, expect, it } from 'vitest'

import { SlidingTail, TurnDetector } from '../../src/utility/smart-turn'
import type { TurnEvent } from '../../src/utility/smart-turn'

/**
 * `TurnDetector` 是 S5 的核心決策邏輯，也是整條語音管線裡唯一會
 * 「決定要不要送 Hermes 出去」的地方，所以它的時間行為要能被完全決定性地驗證：
 * 時鐘是注入的、探測函式是假的，沒有任何 `setTimeout` 或真實等待。
 *
 * ⚠️ 時間軸約定（本檔所有測試都守這條）：
 *   **注入的時鐘是唯一時間來源**，`markSpeechStart()`／`markSpeechSegment()`
 *   一律**不傳** `atMs`，讓狀態機去問 `now()`。
 *   兩條時間軸混用（推了時鐘又傳 `atMs`）會讓 `silenceMs = now() - lastSpeechMs`
 *   變成負數或虛高，定出來的斷言會是假的通過或假的失敗。
 */

/** 可控時鐘：`advance(ms)` 之後 `now()` 才會變。 */
function makeClock(start = 0) {
  let t = start
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms
    },
    set: (ms: number) => {
      t = ms
    }
  }
}

/** `maybeProbe` 是 async，要讓微任務跑完才能檢查事件。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

interface Harness {
  clock: ReturnType<typeof makeClock>
  events: TurnEvent[]
  detector: TurnDetector
  /** 記錄探測被呼叫幾次、每次吃到多少音訊。 */
  probeCalls: { audioLength: number }[]
}

function makeHarness(
  options: {
    probability?: number
    /** 不注入 probe ＝模擬 Smart Turn 模型缺席。 */
    withModel?: boolean
    threshold?: number
    minSpeechMs?: number
    probeCooldownMs?: number
    probeSilenceMs?: number
    fallbackSilenceMs?: number
    hardTimeoutMs?: number
  } = {}
): Harness {
  const clock = makeClock()
  const events: TurnEvent[] = []
  const probeCalls: { audioLength: number }[] = []
  let probability = options.probability ?? 0.9

  const detector = new TurnDetector({
    now: clock.now,
    probe:
      options.withModel === false
        ? undefined
        : async (audio) => {
            probeCalls.push({ audioLength: audio.length })
            return probability
          },
    tail: () => Float32Array.from({ length: 128_000 }, (_, i) => i),
    onEvent: (event) => events.push(event),
    threshold: options.threshold ?? 0.5,
    minSpeechMs: options.minSpeechMs ?? 400,
    probeCooldownMs: options.probeCooldownMs ?? 400,
    probeSilenceMs: options.probeSilenceMs ?? 300,
    fallbackSilenceMs: options.fallbackSilenceMs ?? 1500,
    hardTimeoutMs: options.hardTimeoutMs ?? 6000
  })

  return { clock, events, detector, probeCalls }
}

const completes = (events: TurnEvent[]) => events.filter((e) => e.type === 'complete')

describe('SlidingTail：環形緩衝', () => {
  it('容量不足時保留最新的取樣，順序是舊→新', () => {
    const tail = new SlidingTail(5)
    tail.push(Float32Array.from([1, 2, 3]))
    tail.push(Float32Array.from([4, 5]))
    expect(Array.from(tail.recent(5))).toEqual([1, 2, 3, 4, 5])
  })

  it('超過容量時丟掉最舊的', () => {
    const tail = new SlidingTail(4)
    tail.push(Float32Array.from([1, 2, 3, 4, 5, 6]))
    expect(Array.from(tail.recent(4))).toEqual([3, 4, 5, 6])
    expect(tail.length).toBe(4)
  })

  it('要的數量超過現存時只回傳實際的量（補零交給 mel.fitWindow）', () => {
    const tail = new SlidingTail(100)
    tail.push(Float32Array.from([7, 8]))
    expect(Array.from(tail.recent(128_000))).toEqual([7, 8])
  })

  it('繞圈之後順序依然正確（這是環形緩衝最容易寫錯的地方）', () => {
    const tail = new SlidingTail(4)
    // 緩衝原本是 [1,2,3,4]；推入 5、6 會覆蓋最舊的兩個，head 繞回索引 2。
    tail.push(Float32Array.from([1, 2, 3, 4]))
    tail.push(Float32Array.from([5, 6]))
    expect(Array.from(tail.recent(4))).toEqual([3, 4, 5, 6])
    // 要的數量超過容量時只回傳容量上限，不會越界讀到舊資料。
    expect(Array.from(tail.recent(10))).toEqual([3, 4, 5, 6])
  })

  it('reset 之後長度歸零', () => {
    const tail = new SlidingTail(4)
    tail.push(Float32Array.from([1, 2, 3, 4]))
    tail.reset()
    expect(tail.length).toBe(0)
    expect(tail.recent(4).length).toBe(0)
  })

  it('容量不是正整數時直接報錯', () => {
    expect(() => new SlidingTail(0)).toThrow()
    expect(() => new SlidingTail(-2)).toThrow()
  })
})

describe('TurnDetector：模型判定講完', () => {
  it('機率超過門檻 → complete(model)，並附上機率', async () => {
    const h = makeHarness({ probability: 0.82 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()

    expect(completes(h.events)).toEqual([
      { type: 'complete', reason: 'model', probability: 0.82 }
    ])
    expect(h.probeCalls).toHaveLength(1)
  })

  it('機率沒超過門檻 → 不結算，只發 probe 事件', async () => {
    const h = makeHarness({ probability: 0.31 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()

    expect(completes(h.events)).toHaveLength(0)
    expect(h.events).toEqual([{ type: 'probe', probability: 0.31, speechMs: 1200 }])
  })

  it('門檻是「嚴格大於」：剛好 0.5 不算講完', async () => {
    const h = makeHarness({ probability: 0.5 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(completes(h.events)).toHaveLength(0)
    expect(h.events).toHaveLength(1)
  })

  it('門檻本身可以調（例如 wanted 更保守的 0.8）', async () => {
    const h = makeHarness({ probability: 0.7, threshold: 0.8 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(completes(h.events)).toHaveLength(0)
  })

  it('探測吃到的是尾緩衝的音訊', async () => {
    const h = makeHarness()
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(h.probeCalls[0].audioLength).toBe(128_000)
  })
})

describe('TurnDetector：不探測的情況', () => {
  it('講太短就不浪費一次推論', async () => {
    const h = makeHarness({ minSpeechMs: 400 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(120) // 只有 120ms
    await flush()
    expect(h.probeCalls).toHaveLength(0)
    expect(h.events).toHaveLength(0)
  })

  it('cooldown 期間不重複推論（一次停頓裡 VAD 可能交好幾段）', async () => {
    const h = makeHarness({ probability: 0.1, probeCooldownMs: 400 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(600)
    await flush() // 先讓第一次探測跑完，確保下面擋住的是 cooldown 而不是重入鎖
    h.detector.markSpeechSegment(600)
    h.detector.markSpeechSegment(600)
    await flush()
    expect(h.probeCalls).toHaveLength(1)
  })

  it('cooldown 過後可以再探', async () => {
    const h = makeHarness({ probability: 0.1, probeCooldownMs: 400 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(600)
    await flush()
    h.clock.advance(500)
    h.detector.markSpeechSegment(600)
    await flush()
    expect(h.probeCalls).toHaveLength(2)
  })

  it('tick 在停頓夠長時補一次探測（語音還在繼續但講完了）', async () => {
    const h = makeHarness({ probability: 0.1, probeCooldownMs: 1000, probeSilenceMs: 300 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(600)
    await flush()
    expect(h.probeCalls).toHaveLength(1)

    h.clock.advance(1100)
    h.detector.tick()
    await flush()
    // 停頓 1100ms ≥ probeSilenceMs 300ms、cooldown 也過了 → 再探一次。
    expect(h.probeCalls).toHaveLength(2)
  })

  it('停頓還不夠長時 tick 不補探', async () => {
    const h = makeHarness({
      probability: 0.1,
      probeCooldownMs: 0,
      probeSilenceMs: 300
    })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(600)
    await flush()
    expect(h.probeCalls).toHaveLength(1)

    h.clock.advance(50) // 停頓只有 50ms，遠低於 300ms
    h.detector.tick()
    await flush()
    expect(h.probeCalls).toHaveLength(1)

    h.clock.advance(300) // 停頓累計 350ms
    h.detector.tick()
    await flush()
    expect(h.probeCalls).toHaveLength(2)
  })

  it('還沒開始說話時，任何輸入都被忽略', async () => {
    const h = makeHarness()
    h.detector.markSpeechSegment(1200)
    h.detector.tick()
    h.detector.cancel()
    await flush()
    expect(h.probeCalls).toHaveLength(0)
    expect(h.events).toHaveLength(0)
  })

  it('探測失敗（模型炸了）不會讓整輪卡住，也不發事件', async () => {
    const clock = makeClock()
    const events: TurnEvent[] = []
    const detector = new TurnDetector({
      now: clock.now,
      probe: async () => {
        throw new Error('onnxruntime 炸了')
      },
      tail: () => new Float32Array(10),
      onEvent: (e) => events.push(e),
      minSpeechMs: 0,
      probeCooldownMs: 0,
      hardTimeoutMs: 1000
    })
    detector.markSpeechStart()
    detector.markSpeechSegment(1200)
    await flush()
    expect(events).toHaveLength(0)

    // 靜音超過硬上限後還是要能結算，不能因為探測失敗就永遠等下去。
    clock.advance(1100)
    detector.tick()
    expect(completes(events)).toEqual([
      { type: 'complete', reason: 'silence-timeout', probability: null }
    ])
  })

  it('探測失敗也照樣計入 cooldown（避免炸一輪就每 200ms 重打一次）', async () => {
    let calls = 0
    const clock = makeClock()
    const detector = new TurnDetector({
      now: clock.now,
      probe: async () => {
        calls += 1
        throw new Error('炸了')
      },
      tail: () => new Float32Array(10),
      onEvent: () => undefined,
      minSpeechMs: 0,
      probeCooldownMs: 400,
      probeSilenceMs: 0
    })
    detector.markSpeechStart()
    detector.markSpeechSegment(1200)
    await flush()
    detector.markSpeechSegment(1200)
    await flush()
    expect(calls).toBe(1)

    clock.advance(500)
    detector.tick()
    await flush()
    expect(calls).toBe(2)
  })
})

describe('TurnDetector：靜音門檻（降級路徑）', () => {
  it('模型缺席時，靜音超過 fallback 就用 fallback-silence 結算', async () => {
    const h = makeHarness({ withModel: false, fallbackSilenceMs: 1500 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(800)
    await flush()
    expect(completes(h.events)).toHaveLength(0)

    h.clock.advance(1400) // 靜音累計 1400ms < 1500ms
    h.detector.tick()
    expect(completes(h.events)).toHaveLength(0)

    h.clock.advance(200) // 累計 1600ms ≥ 1500ms
    h.detector.tick()
    expect(completes(h.events)).toEqual([
      { type: 'complete', reason: 'fallback-silence', probability: null }
    ])
  })

  it('模型在但一直判「沒講完」時，硬上限會保底結算', async () => {
    const h = makeHarness({ probability: 0.05, hardTimeoutMs: 6000 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(800)
    await flush()

    h.clock.advance(6100)
    h.detector.tick()
    expect(completes(h.events)).toEqual([
      { type: 'complete', reason: 'silence-timeout', probability: null }
    ])
  })

  it('硬上限優先於 fallback（模型在的時候不會誤報 fallback-silence）', async () => {
    const h = makeHarness({
      probability: 0.05,
      fallbackSilenceMs: 500,
      hardTimeoutMs: 5000,
      // 把 cooldown 拉大，確保這條驗的是「門檻優先級」而不是多打了幾次探測。
      probeCooldownMs: 99_999
    })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(800)
    await flush()

    h.clock.advance(600) // 靜音 600ms > fallback 500ms，但模型在
    h.detector.tick()
    expect(completes(h.events)).toHaveLength(0)

    h.clock.advance(5000) // 靜音 5600ms > 硬上限 5000ms
    h.detector.tick()
    expect(completes(h.events)).toEqual([
      { type: 'complete', reason: 'silence-timeout', probability: null }
    ])
  })
})

describe('TurnDetector：結算後的行為', () => {
  it('結算一次之後不會重複發事件', async () => {
    const h = makeHarness({ probability: 0.9 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    h.detector.tick()
    h.detector.tick()
    h.detector.markSpeechSegment(1200)
    h.detector.cancel()
    await flush()
    expect(completes(h.events)).toHaveLength(1)
  })

  it('打斷結算成 cancelled', async () => {
    const h = makeHarness({ probability: 0.9 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(120) // 太短，不會探測
    await flush()
    h.detector.cancel()
    expect(completes(h.events)).toEqual([
      { type: 'complete', reason: 'cancelled', probability: null }
    ])
  })

  it('reset 之後可以開新一輪', async () => {
    const h = makeHarness({ probability: 0.9 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(h.detector.isDone).toBe(true)

    h.detector.reset()
    expect(h.detector.isDone).toBe(false)
    h.clock.advance(1000)
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(completes(h.events)).toHaveLength(2)
  })

  it('cancel 在沒開始說話時不發事件', () => {
    const h = makeHarness()
    h.detector.cancel()
    expect(h.events).toHaveLength(0)
  })
})

describe('TurnDetector：講話途中不結算', () => {
  it('A1「沒講完」後接著講：講話期間沒有探測、沒有 complete', async () => {
    const h = makeHarness({ probability: 0.1 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    await flush()
    expect(h.probeCalls).toHaveLength(1)

    h.clock.advance(200)
    h.detector.markSpeechStart()
    for (let i = 0; i < 80; i += 1) {
      h.clock.advance(100)
      h.detector.markSpeechActive()
      h.detector.tick()
    }
    await flush()
    expect(h.probeCalls).toHaveLength(1)
    expect(completes(h.events)).toHaveLength(0)
  })

  it('A2 連續講 10 秒沒有 VAD 段：不會 silence-timeout', () => {
    const h = makeHarness()
    h.detector.markSpeechStart()
    for (let i = 0; i < 100; i += 1) {
      h.clock.advance(100)
      h.detector.markSpeechActive()
      h.detector.tick()
    }
    expect(completes(h.events)).toHaveLength(0)
  })

  /** 探測結果由測試決定何時回來。 */
  function pendingProbe() {
    const clock = makeClock()
    const events: TurnEvent[] = []
    const answers: Array<(probability: number) => void> = []
    const detector = new TurnDetector({
      now: clock.now,
      probe: () => new Promise((resolve) => answers.push(resolve)),
      tail: () => new Float32Array(10),
      onEvent: (event) => events.push(event)
    })
    return { clock, events, answers, detector }
  }

  it('A3 探測中又開口，探測回 0.9 也不結算，之後仍可再探測', async () => {
    const h = pendingProbe()
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    h.clock.advance(100)
    h.detector.markSpeechStart()
    h.answers[0](0.9)
    await flush()
    expect(h.events).toEqual([])

    h.clock.advance(1000)
    h.detector.markSpeechSegment(900)
    expect(h.answers).toHaveLength(2)
    h.answers[1](0.9)
    await flush()
    expect(completes(h.events)).toEqual([{ type: 'complete', reason: 'model', probability: 0.9 }])
  })

  it('A3 探測中換輪，舊結果不結算新的一輪，也不解除新探測的重入鎖', async () => {
    const h = pendingProbe()
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    h.detector.reset()
    h.clock.advance(1000)
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)
    expect(h.answers).toHaveLength(2)

    h.answers[0](0.9)
    await flush()
    expect(h.events).toEqual([])
    h.clock.advance(1000)
    h.detector.tick()
    expect(h.answers).toHaveLength(2)
  })
})

describe('TurnDetector：短句與語氣詞', () => {
  it('A4 300ms 短句：靜音 1.5 秒以 too-short 結算，不探測', async () => {
    const h = makeHarness()
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(300)
    h.clock.advance(1400)
    h.detector.tick()
    expect(completes(h.events)).toHaveLength(0)

    h.clock.advance(100)
    h.detector.tick()
    await flush()
    expect(completes(h.events)).toEqual([{ type: 'complete', reason: 'too-short', probability: null }])
    expect(h.probeCalls).toHaveLength(0)
  })

  it('A5 句子後接一段語氣詞：計時從句子結束起算', () => {
    const h = makeHarness({ probability: 0.1, probeCooldownMs: 99_999 })
    h.detector.markSpeechStart()
    h.detector.markSpeechSegment(1200)

    h.clock.advance(3000)
    h.detector.markSpeechStart()
    h.clock.advance(300)
    h.detector.markSpeechActive()
    h.detector.discardSpeechSegment()

    h.clock.advance(2600) // 句子結束後 5900ms
    h.detector.tick()
    expect(completes(h.events)).toHaveLength(0)
    h.clock.advance(100) // 滿 6000ms
    h.detector.tick()
    expect(completes(h.events)).toEqual([{ type: 'complete', reason: 'silence-timeout', probability: null }])
  })

  it('整輪只有語氣詞：從語氣詞結束起算 1.5 秒以 too-short 收掉', () => {
    const h = makeHarness()
    h.detector.markSpeechStart()
    h.clock.advance(2000)
    h.detector.markSpeechActive()
    h.detector.discardSpeechSegment()
    h.detector.tick()
    expect(completes(h.events)).toHaveLength(0)

    h.clock.advance(1500)
    h.detector.tick()
    expect(completes(h.events)).toEqual([{ type: 'complete', reason: 'too-short', probability: null }])
  })
})
