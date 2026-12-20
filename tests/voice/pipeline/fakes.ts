/** 語音管線測試共用的假 Hermes、翻譯、TTS 與事件收集器。 */

import type { RendererEventMap, RendererEventName, SentencePayload } from '../../../src/shared/ipc'
import type { Logger } from '../../../src/shared/log'
import type { RunState, TranslateResult } from '../../../src/shared/types'
import type { ApprovalOptions, RunOptions, RunsClient } from '../../../src/main/hermes/client'
import type { RunsEvent } from '../../../src/main/hermes/events'
import { createSessionManager } from '../../../src/main/hermes/session'
import type { TtsClient, TtsSynthesisRequest } from '../../../src/main/tts/client'
import type { Translator } from '../../../src/main/voice/translator'
import type { FillerTrack } from '../../../src/main/voice/filler'
import type { SpeechSink } from '../../../src/main/voice/pipeline'
import { createSpeechPipeline } from '../../../src/main/voice/pipeline'

// ── 假 Hermes 串流 ────────────────────────────────────────

/** 由測試手動推事件的串流；沒有事件時 `next()` 會掛住，直到 push 或 end。 */
export class FakeStream {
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

export interface FakeHermes {
  client: RunsClient
  /** 每次 `run()` 一條；`streams[0]` 是第一輪。 */
  streams: FakeStream[]
  /** 每次 `run()` 的輸入，和 `streams` 同序。 */
  runs: Array<{ text: string; options: RunOptions }>
  stopCalls: string[]
  /** 設成 promise 就擋住 `POST /v1/runs` 的回應，直到它 resolve。 */
  startGate: Promise<void> | null
  approveCalls: Array<{ runId: string; requestId: string; choice: string; options?: ApprovalOptions }>
}

export function createFakeHermes(): FakeHermes {
  const streams: FakeStream[] = []
  const runs: FakeHermes['runs'] = []
  const stopCalls: string[] = []
  const approveCalls: FakeHermes['approveCalls'] = []
  const client = {
    stop: async (runId: string) => {
      stopCalls.push(runId)
    },
    approve: async (runId: string, requestId: string, choice: string, options?: ApprovalOptions) => {
      approveCalls.push({ runId, requestId, choice, options })
    },
    run: async function* (text: string, options: RunOptions = {}): AsyncGenerator<RunsEvent> {
      runs.push({ text, options })
      const runId = `run-${runs.length}`
      const stream = new FakeStream()
      streams.push(stream)
      if (fake.startGate !== null) await fake.startGate
      options.onStarted?.(runId)
      if (options.signal?.aborted === true) return
      yield* stream
    }
  } as unknown as RunsClient
  const fake: FakeHermes = { client, streams, runs, stopCalls, startGate: null, approveCalls }
  return fake
}

export function delta(text: string): RunsEvent {
  return { type: 'message.delta', runId: 'run-1', seq: null, timestamp: null, raw: {}, text }
}

// ── 其他假物件 ────────────────────────────────────────────

export interface Recorded {
  events: Array<{ event: RendererEventName; payload: unknown }>
  states: RunState[]
}

export function createSink(): Recorded & SpeechSink {
  const events: Recorded['events'] = []
  const states: RunState[] = []
  function send<K extends RendererEventName>(event: K, payload: RendererEventMap[K]): void {
    events.push({ event, payload })
  }
  return { events, states, send, setRunState: (state) => states.push(state) }
}

export function pick<T extends RendererEventName>(sink: Recorded, name: T): Array<RendererEventMap[T]> {
  return sink.events.filter((item) => item.event === name).map((item) => item.payload as RendererEventMap[T])
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

export function wavOf(seq: number): ArrayBuffer {
  return new ArrayBuffer(4 + seq)
}

type TranslateStub = (zh: string) => TranslateResult | Promise<TranslateResult>
type SynthesizeStub = (
  request: TtsSynthesisRequest
) => { wav: ArrayBuffer; durationMs: number } | Promise<{ wav: ArrayBuffer; durationMs: number }>

export function createTranslator(stub: TranslateStub | undefined): Translator {
  return {
    translate: async (sentence: string) => {
      if (stub === undefined) return { ja: `［cheerful］${sentence}`, emotion: null, elapsedMs: 1 }
      return stub(sentence)
    }
  }
}

export function createTts(stub: SynthesizeStub | undefined): TtsClient {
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

export interface HarnessOptions {
  /** 換掉假的 TTS client（測真的排隊與逾時）。 */
  tts?: TtsClient
  /** 換掉假的 Hermes client（測真的 client 與管線接起來的行為）。 */
  hermes?: RunsClient
  translate?: TranslateStub
  synthesize?: SynthesizeStub
  mode?: () => 'full' | 'visual' | 'voice' | 'muted'
  /** false ＝ 沒設 `TRANSLATE_*`（語音軌停用）。 */
  translateEnabled?: boolean
  fillers?: { load: () => Promise<FillerTrack[]>; pick: () => FillerTrack | null; size: number }
  now?: () => number
  voiceLog?: Logger
  playbackLog?: Logger
}

export function createHarness(options: HarnessOptions = {}) {
  const hermes = createFakeHermes()
  const sink = createSink()
  const translateEnabled = options.translateEnabled ?? true
  const pipeline = createSpeechPipeline({
    hermes: options.hermes ?? hermes.client,
    session: createSessionManager({ log: silentLogger, now: options.now }),
    translate: translateEnabled ? createTranslator(options.translate) : null,
    tts: options.tts ?? createTts(options.synthesize),
    mode: options.mode ?? (() => 'full'),
    sink,
    log: silentLogger,
    voiceLog: options.voiceLog ?? silentLogger,
    playbackLog: options.playbackLog ?? silentLogger,
    fillers: options.fillers,
    now: options.now
  })
  return { pipeline, sink, hermes }
}

/** 等微任務跑完（假的 translate／tts 都是立即 resolve 的 promise）。 */
export async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
}

export function sentences(sink: Recorded): SentencePayload[] {
  return pick(sink, 'chat:sentence')
}
