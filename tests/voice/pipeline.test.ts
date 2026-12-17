import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PlaybackStartReport,
  RendererEventMap,
  RendererEventName,
  SentencePayload
} from '../../src/shared/ipc'
import { FILLER_COOLDOWN_MS, PREWARM_IDLE_MS } from '../../src/shared/constants'
import type { Logger } from '../../src/shared/log'
import type { RunState, TranslateResult } from '../../src/shared/types'
import type { RunsClient } from '../../src/main/hermes/client'
import type { RunsEvent } from '../../src/main/hermes/events'
import type { TtsClient, TtsSynthesisRequest } from '../../src/main/tts/client'
import type { Translator } from '../../src/main/voice/translator'
import type { FillerTrack } from '../../src/main/voice/filler'
import type { SpeechSink } from '../../src/main/voice/pipeline'
import { createSpeechPipeline } from '../../src/main/voice/pipeline'

// ── 假 Hermes 串流 ────────────────────────────────────────

/** 由測試手動推事件的串流；沒有事件時 `next()` 會掛住，直到 push 或 end。 */
class FakeStream {
  private readonly queue: RunsEvent[] = []
  private pending: ((result: IteratorResult<RunsEvent>) => void) | null = null
  private finished = false

  push(event: RunsEvent): void {
    if (this.finished) return
    const resolve = this.pending
    this.pending = null
    if (resolve !== null) resolve({ done: false, value: event })
    else this.queue.push(event)
  }

  end(): void {
    this.finished = true
    const resolve = this.pending
    this.pending = null
    resolve?.({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): AsyncIterator<RunsEvent> {
    const self = this
    return {
      next(): Promise<IteratorResult<RunsEvent>> {
        const item = self.queue.shift()
        if (item !== undefined) return Promise.resolve({ done: false, value: item })
        if (self.finished) return Promise.resolve({ done: true, value: undefined })
        return new Promise((resolve) => {
          self.pending = resolve
        })
      }
    }
  }
}

interface FakeHermes {
  client: RunsClient
  /** 每次 `run()` 一條；`streams[0]` 是第一輪。 */
  streams: FakeStream[]
  stopCalls: string[]
  approveCalls: Array<{ runId: string; requestId: string; choice: string }>
}

function createFakeHermes(): FakeHermes {
  const streams: FakeStream[] = []
  const stopCalls: string[] = []
  const approveCalls: Array<{ runId: string; requestId: string; choice: string }> = []
  const client = {
    currentRunId: () => 'run-1',
    stop: async (runId: string) => {
      stopCalls.push(runId)
    },
    approve: async (runId: string, requestId: string, choice: string) => {
      approveCalls.push({ runId, requestId, choice })
    },
    run: async function* (): AsyncGenerator<RunsEvent> {
      const stream = new FakeStream()
      streams.push(stream)
      yield* stream
    }
  } as unknown as RunsClient
  return { client, streams, stopCalls, approveCalls }
}

function delta(text: string): RunsEvent {
  return { type: 'message.delta', runId: 'run-1', seq: null, timestamp: null, raw: {}, text }
}

// ── 其他假物件 ────────────────────────────────────────────

interface Recorded {
  events: Array<{ event: RendererEventName; payload: unknown }>
  states: RunState[]
}

function createSink(): Recorded & SpeechSink {
  const events: Recorded['events'] = []
  const states: RunState[] = []
  function send<K extends RendererEventName>(event: K, payload: RendererEventMap[K]): void {
    events.push({ event, payload })
  }
  return { events, states, send, setRunState: (state) => states.push(state) }
}

function pick<T extends RendererEventName>(sink: Recorded, name: T): Array<RendererEventMap[T]> {
  return sink.events.filter((item) => item.event === name).map((item) => item.payload as RendererEventMap[T])
}

const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

function wavOf(seq: number): ArrayBuffer {
  return new ArrayBuffer(4 + seq)
}

type TranslateStub = (zh: string) => TranslateResult | Promise<TranslateResult>
type SynthesizeStub = (
  request: TtsSynthesisRequest
) => { wav: ArrayBuffer; durationMs: number } | Promise<{ wav: ArrayBuffer; durationMs: number }>

function createTranslator(stub: TranslateStub | undefined): Translator {
  return {
    translate: async (sentence: string) => {
      if (stub === undefined) return { ja: `［cheerful］${sentence}`, emotion: null, elapsedMs: 1 }
      return stub(sentence)
    }
  }
}

function createTts(stub: SynthesizeStub | undefined): TtsClient {
  return {
    synthesize: async (request: TtsSynthesisRequest | string) => {
      const normalized: TtsSynthesisRequest = typeof request === 'string' ? { text: request } : request
      if (stub !== undefined) return { ...(await stub(normalized)), elapsedMs: 1 }
      return { wav: wavOf(normalized.seq ?? 0), durationMs: 100, elapsedMs: 1 }
    },
    warmup: async () => ({ ok: true, detail: 'stub', elapsedMs: 1 }),
    abortAll: () => undefined
  }
}

interface HarnessOptions {
  translate?: TranslateStub
  synthesize?: SynthesizeStub
  mode?: () => 'full' | 'visual' | 'voice' | 'muted'
  /** false ＝ 沒設 `TRANSLATE_*`（語音軌停用）。 */
  translateEnabled?: boolean
  fillers?: { load: () => Promise<FillerTrack[]>; pick: () => FillerTrack | null; size: number }
  now?: () => number
}

function createHarness(options: HarnessOptions = {}) {
  const hermes = createFakeHermes()
  const sink = createSink()
  const translateEnabled = options.translateEnabled ?? true
  const pipeline = createSpeechPipeline({
    hermes: hermes.client,
    translate: translateEnabled ? createTranslator(options.translate) : null,
    tts: createTts(options.synthesize),
    mode: options.mode ?? (() => 'full'),
    sink,
    log: silentLogger,
    fillers: options.fillers,
    now: options.now
  })
  return { pipeline, sink, hermes }
}

/** 等微任務跑完（假的 translate／tts 都是立即 resolve 的 promise）。 */
async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
}

function sentences(sink: Recorded): SentencePayload[] {
  return pick(sink, 'chat:sentence')
}

afterEach(() => {
  vi.useRealTimers()
})

// ── 播放順序與失敗退回 ────────────────────────────────────

describe('語音管線：播放順序', () => {
  it('合成完成順序相反，仍然依 seq 送到 Renderer', async () => {
    const { pipeline, sink, hermes } = createHarness({
      synthesize: async (request) => {
        // 第 0 句慢、第 1 句快：先完成的不會先送。
        if (request.seq === 0) await new Promise((resolve) => setTimeout(resolve, 5))
        return { wav: wavOf(request.seq ?? 0), durationMs: 100 }
      }
    })

    void pipeline.sendText('你好呀，今天過得怎麼樣。')
    await flush()
    hermes.streams[0].push(delta('你好呀，今天過得怎麼樣。'))
    hermes.streams[0].end()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(sentences(sink).map((item) => item.seq)).toEqual([0, 1])
  })

  it('翻譯失敗的句子退回「只顯示泡泡」，下一句照常', async () => {
    const { pipeline, sink, hermes } = createHarness({
      translate: (zh) => {
        if (zh.includes('不會翻')) throw new Error('translate timeout')
        return { ja: `［cheerful］${zh}`, emotion: null, elapsedMs: 1 }
      }
    })

    void pipeline.sendText('這句不會翻。下一句可以。')
    await flush()
    hermes.streams[0].push(delta('這句不會翻。下一句可以。'))
    hermes.streams[0].end()
    await flush(30)

    const list = sentences(sink)
    expect(list).toHaveLength(2)
    expect(list[0].fallback).toBe(true)
    expect(list[0].wav).toBeNull()
    expect(list[0].text).toBe('這句不會翻。')
    expect(list[1].fallback).toBe(false)
  })

  it('TTS 失敗也退回，泡泡照樣顯示', async () => {
    const { pipeline, sink, hermes } = createHarness({
      synthesize: () => {
        throw new Error('tts 8 秒逾時')
      }
    })

    void pipeline.sendText('你好呀。')
    await flush()
    hermes.streams[0].push(delta('你好呀。'))
    hermes.streams[0].end()
    await flush(30)

    const list = sentences(sink)
    expect(list).toHaveLength(1)
    expect(list[0].fallback).toBe(true)
    expect(list[0].reason).toContain('tts')
  })

  it('前處理後只剩標點的句子不送翻譯，直接顯示泡泡', async () => {
    let translated = 0
    const { pipeline, sink, hermes } = createHarness({
      translate: (zh) => {
        translated += 1
        return { ja: zh, emotion: null, elapsedMs: 1 }
      }
    })

    void pipeline.sendText('😀 https://example.com。')
    await flush()
    hermes.streams[0].push(delta('😀 https://example.com。'))
    hermes.streams[0].end()
    await flush(30)

    const list = sentences(sink)
    expect(list).toHaveLength(1)
    expect(list[0].fallback).toBe(false)
    expect(list[0].wav).toBeNull()
    expect(translated).toBe(0)
  })
})

describe('語音管線：模式與開關', () => {
  it('沒設 TRANSLATE_* 時停用語音軌，只送 chat:delta', async () => {
    const { pipeline, sink, hermes } = createHarness({ translateEnabled: false })

    void pipeline.sendText('你好呀。')
    await flush()
    hermes.streams[0].push(delta('你好呀。'))
    hermes.streams[0].end()
    await flush(30)

    expect(sentences(sink)).toHaveLength(0)
    expect(pick(sink, 'chat:delta').map((item) => item.text)).toEqual(['你好呀。'])
  })

  it('僅角色模式不跑語音管線', async () => {
    const { pipeline, sink, hermes } = createHarness({ mode: () => 'visual' })

    void pipeline.sendText('你好呀。')
    await flush()
    hermes.streams[0].push(delta('你好呀。'))
    hermes.streams[0].end()
    await flush(30)

    expect(sentences(sink)).toHaveLength(0)
    expect(pick(sink, 'chat:delta')).toHaveLength(1)
  })

  it('僅語音模式照樣合成（泡泡由 Renderer 依模式隱藏）', async () => {
    const { pipeline, sink, hermes } = createHarness({ mode: () => 'voice' })

    void pipeline.sendText('你好呀。')
    await flush()
    hermes.streams[0].push(delta('你好呀。'))
    hermes.streams[0].end()
    await flush(30)

    expect(sentences(sink)).toHaveLength(1)
  })
})

describe('語音管線：Hermes 事件', () => {
  it('雙軌切分：圍籬進卡片，口語軌才進管線', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('看一下這個。')
    await flush()
    hermes.streams[0].push(delta('看一下這個。\n```card:code python\nprint(1)\n```\n就是這樣。'))
    hermes.streams[0].end()
    await flush(30)

    const cards = pick(sink, 'chat:card')
    expect(cards).toHaveLength(1)
    expect(cards[0].kind).toBe('code')
    // 卡片內容不該被送進 TTS。
    const spoken = sentences(sink).map((item) => item.text).join('')
    expect(spoken).not.toContain('print')
  })

  it('tool.started 切 focus cue', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('幫我看一下。')
    await flush()
    hermes.streams[0].push({
      type: 'tool.started',
      runId: 'run-1',
      seq: null,
      timestamp: null,
      raw: {},
      tool: 'web_search',
      preview: 'q',
      toolCallId: null
    })
    hermes.streams[0].end()
    await flush(30)

    expect(pick(sink, 'app:cue')).toContain('focus')
  })

  it('情緒標籤換成對應 cue', async () => {
    const { pipeline, sink, hermes } = createHarness({
      translate: () => ({ ja: '［worried］どうしたの？', emotion: 'worried', elapsedMs: 1 })
    })

    void pipeline.sendText('怎麼了？')
    await flush()
    hermes.streams[0].push(delta('怎麼了？'))
    hermes.streams[0].end()
    await flush(30)

    expect(pick(sink, 'app:cue')).toContain('worried')
  })

  it('run.failed 顯示錯誤並切 error 狀態', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('你好。')
    await flush()
    hermes.streams[0].push({
      type: 'run.failed',
      runId: 'run-1',
      seq: null,
      timestamp: null,
      raw: {},
      completed: false,
      partial: false,
      interrupted: false,
      error: 'key 錯'
    })
    hermes.streams[0].end()
    await flush(30)

    expect(sink.states).toContain('error')
    expect(pick(sink, 'app:error')[0].message).toContain('key')
  })

  it('approval.request 送確認氣泡，回答後轉給 Hermes', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('幫我開檔案。')
    await flush()
    hermes.streams[0].push({
      type: 'approval.request',
      runId: 'run-1',
      seq: null,
      timestamp: null,
      raw: {},
      requestId: 'req-1',
      title: '寫檔',
      detail: 'a.txt',
      choices: ['once', 'deny']
    })
    hermes.streams[0].end()
    await flush(30)

    expect(pick(sink, 'app:approval')[0]).toMatchObject({ id: 'req-1', source: 'hermes', title: '寫檔' })

    expect(pipeline.resolveApproval('req-1', true)).toBe(true)
    await flush(30)
    expect(hermes.approveCalls).toEqual([{ runId: 'run-1', requestId: 'req-1', choice: 'once' }])

    // 同一筆不能回答兩次，不存在的 id 回 false。
    expect(pipeline.resolveApproval('req-1', true)).toBe(false)
    expect(pipeline.resolveApproval('不存在', false)).toBe(false)
  })
})

describe('語音管線：epoch 與打斷', () => {
  it('開新的一輪時舊 epoch 的句子不再送出', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('第一輪。')
    await flush()
    // 第二輪開始：第一輪的串流還沒結束。
    void pipeline.sendText('第二輪。')
    await flush()

    hermes.streams[0].push(delta('第一輪的舊句子。'))
    hermes.streams[0].end()
    await flush(30)

    expect(sentences(sink)).toHaveLength(0)
    expect(pick(sink, 'chat:clear')).toHaveLength(1)
  })

  it('stop 會請遠端停止並切 stopping', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('你好。')
    await flush()
    hermes.streams[0].push(delta('你好'))
    await pipeline.stop()

    expect(sink.states).toContain('stopping')
    expect(hermes.stopCalls).toEqual(['run-1'])
  })

  it('interrupt 清播放、切 listening、請遠端停止，舊句子不再送出', async () => {
    const { pipeline, sink, hermes } = createHarness()

    void pipeline.sendText('你好。')
    await flush()
    hermes.streams[0].push(delta('你好。'))
    await flush(30)
    expect(sentences(sink)).toHaveLength(1)

    pipeline.interrupt()
    expect(pick(sink, 'chat:clear')).toHaveLength(1)
    expect(pick(sink, 'app:cue')).toContain('listening')
    expect(hermes.stopCalls).toEqual(['run-1'])

    // 打斷後遲到的句子不能冒出來。
    hermes.streams[0].push(delta('遲到的句子。'))
    await flush(30)
    expect(sentences(sink)).toHaveLength(1)
  })
})

describe('語音管線：§1.7 時間戳與過場音', () => {
  it('Renderer 回報開始播放時補上 playedMs 並廣播', async () => {
    const { pipeline, sink, hermes } = createHarness({ now: () => 1_000 })
    const report: PlaybackStartReport = { epoch: 1, seq: 0, startedAtMs: 1_200, queueMs: 30 }

    // 還沒有進行中的輪次時不該有任何輸出。
    pipeline.reportPlayback(report)
    expect(pick(sink, 'app:latency')).toHaveLength(0)

    void pipeline.sendText('你好呀。')
    await flush()
    hermes.streams[0].push(delta('你好呀。'))
    await flush(30)
    pipeline.reportPlayback(report)
    await flush(30)

    const stamps = pick(sink, 'app:latency')
    expect(stamps.at(-1)).toMatchObject({ epoch: 1, seq: 0, playedMs: 200 })
    // 同一句只認第一次回報。
    pipeline.reportPlayback({ ...report, startedAtMs: 5_000 })
    await flush(30)
    expect(pick(sink, 'app:latency').at(-1)).toMatchObject({ playedMs: 200 })
  })

  it('800ms 沒有語音就播過場音', async () => {
    vi.useFakeTimers()
    const track: FillerTrack = { name: 'thinking.wav', wav: new ArrayBuffer(8), durationMs: 900 }
    const { pipeline, sink, hermes } = createHarness({
      fillers: { load: async () => [track], pick: () => track, size: 1 }
    })

    void pipeline.sendText('讓我想想。')
    await flush()
    expect(pick(sink, 'chat:filler')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(800)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toEqual([{ wav: track.wav, durationMs: 900 }])

    // 送出正式句子之後不再播過場音。
    hermes.streams[0].push(delta('我想好了。'))
    await flush(30)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pick(sink, 'chat:filler')).toHaveLength(1)
  })
})

describe('語音管線：idle、預熱與停止', () => {
  it('每一輪先清掉上一輪，再送出使用者的話', async () => {
    const { pipeline, sink, hermes } = createHarness()
    void pipeline.sendText('第一句')
    await flush()
    hermes.streams[0].end()
    await flush()

    void pipeline.sendText('第二句')
    await flush()

    const order = sink.events.filter((item) => item.event === 'chat:clear' || item.event === 'chat:user')
    expect(order.map((item) => [item.event, item.payload])).toEqual([
      ['chat:user', { epoch: 1, text: '第一句' }],
      ['chat:clear', { epoch: 2 }],
      ['chat:user', { epoch: 2, text: '第二句' }]
    ])
    pipeline.dispose()
  })

  it('播過一條過場音就冷卻：播完後 FILLER_COOLDOWN_MS 內不再播', async () => {
    vi.useFakeTimers()
    const track: FillerTrack = { name: 'checking.wav', wav: new ArrayBuffer(8), durationMs: 1_000 }
    const { pipeline, sink } = createHarness({
      fillers: { load: async () => [track], pick: () => track, size: 1 }
    })
    void pipeline.sendText('查一下')
    await flush()

    await vi.advanceTimersByTimeAsync(800)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(1)

    // 冷卻從這條播完（1s）起算。
    await vi.advanceTimersByTimeAsync(1_000 + FILLER_COOLDOWN_MS - 1)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(2)
    pipeline.dispose()
  })

  it('冷卻跨輪：上一輪剛播過，新的一輪要等冷卻結束才播', async () => {
    vi.useFakeTimers()
    const track: FillerTrack = { name: 'hmm.wav', wav: new ArrayBuffer(8), durationMs: 1_000 }
    const { pipeline, sink } = createHarness({
      fillers: { load: async () => [track], pick: () => track, size: 1 }
    })
    void pipeline.sendText('第一輪')
    await flush()
    await vi.advanceTimersByTimeAsync(800)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(1)

    // 過 5 秒開新的一輪：冷卻還剩 1s + 冷卻 − 5s。
    await vi.advanceTimersByTimeAsync(5_000)
    void pipeline.sendText('第二輪')
    await flush()
    await vi.advanceTimersByTimeAsync(1_000 + FILLER_COOLDOWN_MS - 5_000 - 1)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(2)
    pipeline.dispose()
  })

  it('斷出第一句就停過場音，不等語音合成完', async () => {
    vi.useFakeTimers()
    const track: FillerTrack = { name: 'ok.wav', wav: new ArrayBuffer(8), durationMs: 500 }
    const { pipeline, sink, hermes } = createHarness({
      // 合成一直沒回來：語音還沒送出，但文字已經到了。
      synthesize: () => new Promise(() => {}),
      fillers: { load: async () => [track], pick: () => track, size: 1 }
    })
    void pipeline.sendText('查一下')
    await flush()
    hermes.streams[0].push(delta('我查好了。'))
    await flush(30)

    await vi.advanceTimersByTimeAsync(FILLER_COOLDOWN_MS)
    await flush(30)
    expect(pick(sink, 'chat:filler')).toHaveLength(0)
    expect(sentences(sink)).toHaveLength(0)
    pipeline.dispose()
  })

  it('run.completed 後表情回到 idle', async () => {
    const { pipeline, sink, hermes } = createHarness()
    void pipeline.sendText('查一下')
    await flush()

    hermes.streams[0].push({ type: 'run.completed', runId: 'run-1', seq: null, timestamp: null, raw: {} } as RunsEvent)
    hermes.streams[0].end()
    await flush()

    expect(pick(sink, 'app:cue')).toContain('idle')
  })

  it('閒置超過 PREWARM_IDLE_MS 後重新預熱 TTS', async () => {
    vi.useFakeTimers()
    const hermes = createFakeHermes()
    const warmup = vi.fn(async () => ({ ok: true, detail: '', elapsedMs: 0 }))
    const pipeline = createSpeechPipeline({
      hermes: hermes.client,
      translate: createTranslator(undefined),
      tts: { ...createTts(undefined), warmup },
      mode: () => 'full',
      sink: createSink(),
      log: silentLogger
    })

    await vi.advanceTimersByTimeAsync(PREWARM_IDLE_MS + 1000)
    void pipeline.sendText('我回來了')
    await flush()
    pipeline.dispose()

    expect(warmup).toHaveBeenCalled()
  })

  it('回 idle 排在最後一句送出之後', async () => {
    const { pipeline, sink, hermes } = createHarness({
      synthesize: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { wav: wavOf(0), durationMs: 100 }
      }
    })
    void pipeline.sendText('你好')
    await flush()

    hermes.streams[0].push(delta('好的。'))
    hermes.streams[0].end()
    await new Promise((resolve) => setTimeout(resolve, 20))

    const order = sink.events.map((item) => item.event).filter((name) => name === 'chat:sentence' || name === 'app:cue')
    expect(order).toEqual(['chat:sentence', 'app:cue'])
    expect(pick(sink, 'app:cue')).toEqual(['idle'])
  })

  it('run 進行中按停止：停聲、請遠端停，之後的文字不再出聲', async () => {
    const { pipeline, sink, hermes } = createHarness()
    void pipeline.sendText('講個故事')
    await flush()

    await pipeline.stop()
    hermes.streams[0].push(delta('從前從前。'))
    await flush()

    expect(pick(sink, 'chat:clear')).toHaveLength(1)
    expect(sink.states.at(-1)).toBe('stopping')
    expect(hermes.stopCalls).toEqual(['run-1'])
    expect(sentences(sink)).toEqual([])
  })

  it('run 已結束只剩語音在播時按停止：停聲，但不進 stopping', async () => {
    const { pipeline, sink, hermes } = createHarness()
    void pipeline.sendText('你好')
    await flush()
    hermes.streams[0].end()
    await flush()

    await pipeline.stop()

    expect(pick(sink, 'chat:clear')).toHaveLength(1)
    expect(sink.states).not.toContain('stopping')
    expect(hermes.stopCalls).toEqual([])
  })

  it('打斷之後狀態回到 idle', async () => {
    const { pipeline, sink } = createHarness()
    void pipeline.sendText('講個故事')
    await flush()

    pipeline.interrupt()

    expect(sink.states.at(-1)).toBe('idle')
  })
})
