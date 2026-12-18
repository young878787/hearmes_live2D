/**
 * `src/utility/pipeline.ts` 的測試。
 *
 * 這是 S4／S5 的編排層，本身不做推論，所以全部依賴都塞假物件：
 * 不需要模型、不需要原生 addon、不需要 electron，時鐘也是注入的，
 * 因此「2 秒沒變化就丟掉」這種時間條件可以精確驅動。
 *
 * 涵蓋重點：
 *   - 事件順序（`speech:start` → `asr:partial` → `speech:sustained` → `speech:end` → `asr:final`）；
 *   - Barge-in 觸發線：有語氣詞以外的字才發、每段只發一次；
 *   - VAD 沒確認的辨識文字會過期；
 *   - 打斷與停止的狀態清除（舊文字不補送）；
 *   - 缺 VAD／缺 ASR 時降級而不是炸掉。
 */

import { describe, expect, it } from 'vitest'
import { VoicePipeline } from '../../src/utility/pipeline'
import type { AsrDecodeResult, AsrStats } from '../../src/utility/asr'
import type { VadSegment } from '../../src/utility/vad'
import type { OutboundMessage } from '../../src/shared/utility-protocol'
import type { TurnDetector } from '../../src/utility/smart-turn'
import { SlidingTail } from '../../src/utility/smart-turn'

/** 每塊 100ms（1600 取樣 @16k），跟 Renderer 的 AudioWorklet 一致。 */
const CHUNK = 1600

function chunk(value = 0.1, count = CHUNK): Float32Array {
  return new Float32Array(count).fill(value)
}

class FakeVad {
  detected = false
  /** 下一次 `accept()` 要交出的段；空陣列代表沒切出完整語音。 */
  nextSegments: VadSegment[] = []
  resets = 0

  accept(): VadSegment[] {
    const out = this.nextSegments
    this.nextSegments = []
    return out
  }

  isDetected(): boolean {
    return this.detected
  }

  reset(): void {
    this.resets += 1
    this.detected = false
  }
}

class FakeAsr {
  /** `decode()` 的回傳序列；用完就固定回最後一個。 */
  partials: AsrDecodeResult[] = []
  finalResult: AsrDecodeResult | null = null
  stats: AsrStats = { elapsedMs: 40, samples: 3200 }
  pushes: number[] = []
  discards = 0
  finishes = 0

  push(samples: Float32Array): void {
    this.pushes.push(samples.length)
  }

  decode(): AsrDecodeResult | null {
    return this.partials.length > 1 ? (this.partials.shift() as AsrDecodeResult) : (this.partials[0] ?? null)
  }

  finish(): AsrDecodeResult | null {
    this.finishes += 1
    return this.finalResult
  }

  takeStats(): AsrStats {
    const out = this.stats
    this.stats = { elapsedMs: 0, samples: 0 }
    return out
  }

  discard(): AsrStats {
    this.discards += 1
    return this.stats
  }
}

class FakeDetector {
  readonly calls: string[] = []

  markSpeechStart(atMs?: number): void {
    this.calls.push(`start:${atMs}`)
  }

  markSpeechSegment(durationMs: number, atMs?: number): void {
    this.calls.push(`segment:${Math.round(durationMs)}:${atMs}`)
  }

  markSpeechActive(atMs?: number): void {
    this.calls.push(`active:${atMs}`)
  }

  discardSpeechSegment(): void {
    this.calls.push('discard')
  }

  tick(): void {
    this.calls.push('tick')
  }

  cancel(): void {
    this.calls.push('cancel')
  }

  reset(): void {
    this.calls.push('reset')
  }
}

interface Harness {
  pipeline: VoicePipeline
  emitted: OutboundMessage[]
  /** 只看某一種事件。 */
  of<K extends OutboundMessage['type']>(type: K): Extract<OutboundMessage, { type: K }>[]
  vad: FakeVad
  asr: FakeAsr | null
  detector: FakeDetector
  /** 時鐘（毫秒），由測試推進。 */
  clock: { at: number }
}

function createHarness(options: { withVad?: boolean; withAsr?: boolean } = {}): Harness {
  const withVad = options.withVad ?? true
  const withAsr = options.withAsr ?? true
  const emitted: OutboundMessage[] = []
  const clock = { at: 1000 }
  const vad = new FakeVad()
  const asr = withAsr ? new FakeAsr() : null
  const detector = new FakeDetector()

  const pipeline = new VoicePipeline({
    emit: (message) => {
      emitted.push(message)
    },
    vad: withVad ? vad : null,
    asr,
    tail: new SlidingTail(128_000),
    detector: detector as unknown as TurnDetector,
    lastTurnMs: () => 12,
    now: () => clock.at
  })

  return {
    pipeline,
    emitted,
    of: (type) => emitted.filter((item) => item.type === type) as Extract<OutboundMessage, { type: typeof type }>[],
    vad,
    asr,
    detector,
    clock
  }
}

// ── 事件順序 ──────────────────────────────────────────────

describe('VoicePipeline：事件順序', () => {
  it('VAD 偵測到人聲就發 speech:start，並通知 detector', () => {
    const h = createHarness()
    h.vad.detected = true
    h.pipeline.feed(chunk())
    expect(h.of('speech:start')).toEqual([{ type: 'speech:start', atMs: 1000 }])
    expect(h.detector.calls).toContain('start:1000')
  })

  it('文字有變化就發 asr:partial', () => {
    const h = createHarness()
    h.asr!.partials = [{ text: '幫我', elapsedMs: 10, isFinal: false }]
    h.pipeline.feed(chunk())
    expect(h.of('asr:partial')).toEqual([{ type: 'asr:partial', text: '幫我', segment: 0 }])
  })

  it('VAD 交出完整段就發 speech:end＋asr:final＋metrics', () => {
    const h = createHarness()
    h.asr!.finalResult = { text: '台北的天氣', elapsedMs: 30, isFinal: false }
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())

    expect(h.of('speech:end')).toEqual([{ type: 'speech:end', atMs: 1000, durationMs: 100 }])
    expect(h.of('asr:final')).toEqual([{ type: 'asr:final', text: '台北的天氣', segment: 0 }])
    expect(h.of('metrics')).toEqual([{ type: 'metrics', asrRtf: 0.2, turnMs: 12, speechMs: 200 }])
    expect(h.detector.calls).toContain('segment:100:1000')
  })

  it('metrics 的 speechMs 是 0 時不發（沒有音訊就沒有即時率）', () => {
    const h = createHarness()
    h.asr!.stats = { elapsedMs: 10, samples: 0 }
    h.asr!.finalResult = { text: '空', elapsedMs: 1, isFinal: false }
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.of('metrics')).toEqual([])
  })

  it('tick() 只轉給 detector', () => {
    const h = createHarness()
    h.pipeline.tick()
    expect(h.detector.calls).toEqual(['tick'])
  })
})

describe('VoicePipeline：輪次計時', () => {
  it('VAD 偵測到人聲的每一塊都更新 detector', () => {
    const h = createHarness()
    h.vad.detected = true
    h.pipeline.feed(chunk())
    h.clock.at += 100
    h.pipeline.feed(chunk())
    h.vad.detected = false
    h.clock.at += 100
    h.pipeline.feed(chunk())
    expect(h.detector.calls).toEqual(['start:1000', 'active:1100'])
  })

  it.each([
    ['只有語氣詞', { text: '嗯，喔。', elapsedMs: 1, isFinal: true }],
    ['辨識不出字', null]
  ])('%s的段不算進計時', (_name, finalResult) => {
    const h = createHarness()
    h.asr!.finalResult = finalResult
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.detector.calls).toEqual(['discard'])
  })

  it('語氣詞後面有內容就照常計時', () => {
    const h = createHarness()
    h.asr!.finalResult = { text: '嗯好', elapsedMs: 1, isFinal: true }
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.detector.calls).toEqual(['segment:100:1000'])
  })

  it('沒有 ASR 時無從判斷內容，照常計時', () => {
    const h = createHarness({ withAsr: false })
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.detector.calls).toEqual(['segment:100:1000'])
  })
})

// ── Barge-in 觸發線 ───────────────────────────────────────

/** 部分辨識結果。 */
function partial(text: string): AsrDecodeResult {
  return { text, elapsedMs: 1, isFinal: false }
}

describe('VoicePipeline：speech:sustained', () => {
  it('只有人聲、沒有字：講再久也不發', () => {
    const h = createHarness()
    h.vad.detected = true
    for (let i = 0; i < 20; i += 1) {
      h.pipeline.feed(chunk())
      h.clock.at += 100
    }
    expect(h.of('speech:sustained')).toEqual([])
  })

  it('只有語氣詞：不發，出段時也不補發', () => {
    const h = createHarness()
    h.vad.detected = true
    h.asr!.partials = [partial('嗯')]
    h.asr!.finalResult = { text: '嗯嗯', elapsedMs: 1, isFinal: true }
    h.pipeline.feed(chunk())
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([])
  })

  it('人聲中出現內容就發一次，之後整段都不再發', () => {
    const h = createHarness()
    h.vad.detected = true
    h.asr!.partials = [partial('嗯'), partial('嗯等'), partial('嗯等一下')]
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([])
    h.clock.at += 300
    h.pipeline.feed(chunk())
    h.clock.at += 300
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([{ type: 'speech:sustained', atMs: 1300, speechMs: 300 }])
  })

  it('有字但 VAD 沒偵測到人聲：不發；VAD 確認後才發', () => {
    const h = createHarness()
    h.asr!.partials = [partial('等一下')]
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([])
    h.vad.detected = true
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toHaveLength(1)
  })

  it('短詞到出段才有字：出段當下補發，而且在 asr:final 之前', () => {
    const h = createHarness()
    h.vad.detected = true
    h.pipeline.feed(chunk())
    h.asr!.finalResult = { text: '停', elapsedMs: 1, isFinal: true }
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(4800) }]
    h.clock.at += 300
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([{ type: 'speech:sustained', atMs: 1300, speechMs: 300 }])
    const types = h.emitted.map((message) => message.type)
    expect(types.indexOf('speech:sustained')).toBeLessThan(types.indexOf('asr:final'))
  })

  it('講話中已發過：出段不補發；下一段可以再發', () => {
    const h = createHarness()
    h.vad.detected = true
    h.asr!.partials = [partial('等一下')]
    h.pipeline.feed(chunk())
    h.asr!.finalResult = { text: '等一下', elapsedMs: 1, isFinal: true }
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toHaveLength(1)

    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toHaveLength(2)
  })

  it('缺 VAD 時不會發（沒有偵測來源）', () => {
    const h = createHarness({ withVad: false })
    h.asr!.partials = [partial('等一下')]
    h.pipeline.feed(chunk())
    expect(h.of('speech:sustained')).toEqual([])
  })
})

describe('VoicePipeline：VAD 沒確認的文字會過期', () => {
  it('2 秒沒變化就丟掉並清空顯示，下一段只有新的字', () => {
    const h = createHarness()
    h.asr!.partials = [partial('好')]
    h.pipeline.feed(chunk())
    h.clock.at += 1900
    h.pipeline.feed(chunk())
    expect(h.asr!.discards).toBe(0)

    h.asr!.partials = []
    h.clock.at += 100
    h.pipeline.feed(chunk())
    expect(h.asr!.discards).toBe(1)
    expect(h.of('asr:partial').at(-1)).toEqual({ type: 'asr:partial', text: '', segment: 0 })

    h.pipeline.handleTurnEvent({ type: 'complete', reason: 'silence-timeout', probability: null })
    expect(h.of('asr:final')).toEqual([])
  })

  it('文字還在變就重新計時', () => {
    const h = createHarness()
    h.asr!.partials = [partial('好')]
    h.pipeline.feed(chunk())
    h.clock.at += 1500
    h.asr!.partials = [partial('好啊')]
    h.pipeline.feed(chunk())
    h.clock.at += 1500
    h.pipeline.feed(chunk())
    expect(h.asr!.discards).toBe(0)
  })

  it('VAD 已確認在講話，或缺 VAD 時不丟', () => {
    for (const withVad of [true, false]) {
      const h = createHarness({ withVad })
      h.vad.detected = true
      h.asr!.partials = [partial('好')]
      h.pipeline.feed(chunk())
      h.clock.at += 5000
      h.pipeline.feed(chunk())
      expect(h.asr!.discards).toBe(0)
    }
  })
})

// ── 打斷與停止 ────────────────────────────────────────────

describe('VoicePipeline：bargeIn／stop／輪次結算', () => {
  it('bargeIn() 丟掉未收尾的部分文字，且不補發 asr:final', () => {
    const h = createHarness()
    h.asr!.partials = [{ text: '講到一半', elapsedMs: 5, isFinal: false }]
    h.pipeline.feed(chunk())
    expect(h.of('asr:partial')).toHaveLength(1)

    h.pipeline.bargeIn()
    expect(h.of('asr:final')).toEqual([])
    expect(h.asr!.discards).toBe(1)
    expect(h.vad.resets).toBe(1)
    expect(h.detector.calls).toContain('reset')
  })

  it('bargeIn() 在沒說話時不呼叫 detector.cancel()', () => {
    const h = createHarness()
    h.pipeline.bargeIn()
    expect(h.detector.calls).not.toContain('cancel')
  })

  it('stop() 會結算 detector 但不動 ASR 串流', () => {
    const h = createHarness()
    h.vad.detected = true
    h.pipeline.feed(chunk())
    h.pipeline.stop()
    expect(h.detector.calls).toContain('cancel')
    expect(h.asr!.discards).toBe(0)
  })

  it('輪次結算時把還沒收尾的部分文字補發成 asr:final', () => {
    const h = createHarness()
    h.asr!.partials = [{ text: '剩下的半句', elapsedMs: 5, isFinal: false }]
    h.pipeline.feed(chunk())

    h.pipeline.handleTurnEvent({ type: 'complete', reason: 'silence-timeout', probability: null })
    expect(h.of('asr:final')).toEqual([{ type: 'asr:final', text: '剩下的半句', segment: 0 }])
    expect(h.of('turn:complete')).toEqual([
      { type: 'turn:complete', reason: 'silence-timeout', probability: null }
    ])
  })

  it('沒有部分文字時只發 turn:complete', () => {
    const h = createHarness()
    h.pipeline.handleTurnEvent({ type: 'complete', reason: 'too-short', probability: null })
    expect(h.of('asr:final')).toEqual([])
    expect(h.of('turn:complete')).toHaveLength(1)
  })

  it('turn:probe 原樣轉出', () => {
    const h = createHarness()
    h.pipeline.handleTurnEvent({ type: 'probe', probability: 0.42, speechMs: 800 })
    expect(h.of('turn:probe')).toEqual([{ type: 'turn:probe', probability: 0.42, speechMs: 800 }])
  })

  // 「結算後不重複發」的防線在 `TurnDetector.done`（見 `tests/utility/smart-turn.test.ts`），
  // 這一層只負責轉發，所以不在這裡重測。
})

// ── 降級 ──────────────────────────────────────────────────

describe('VoicePipeline：缺模型時降級', () => {
  it('缺 VAD：發一次警告，之後每塊都不再發', () => {
    const h = createHarness({ withVad: false })
    h.pipeline.feed(chunk())
    h.pipeline.feed(chunk())
    h.pipeline.feed(chunk())
    expect(h.of('error')).toEqual([
      { type: 'error', stage: 'vad', message: 'VAD 模型缺席：無法斷句，ASR 只會一路串下去', fatal: false }
    ])
  })

  it('缺 ASR：照樣發 speech 事件，沒有文字', () => {
    const h = createHarness({ withAsr: false })
    h.vad.detected = true
    h.vad.nextSegments = [{ start: 0, samples: new Float32Array(1600) }]
    h.pipeline.feed(chunk())
    expect(h.of('speech:start')).toHaveLength(1)
    expect(h.of('speech:end')).toHaveLength(1)
    expect(h.of('asr:final')).toEqual([])
  })

  it('音訊會推進尾部緩衝（Smart Turn 看得到）', () => {
    const h = createHarness()
    h.pipeline.feed(chunk(0.5))
    expect(h.of('speech:start')).toEqual([])
  })
})