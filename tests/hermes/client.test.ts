import { describe, expect, it } from 'vitest'
import type { HermesConfig } from '@shared/env-schema'
import {
  createRunsClient,
  HermesError,
  type ByteReader,
  type FetchInit,
  type FetchResponse,
  type HermesFetch,
  type RunsClient,
  type TimerClock,
  type TimerHandle
} from '../../src/main/hermes/client'
import type { RunsEvent } from '../../src/main/hermes/events'

const CONFIG: HermesConfig = { baseUrl: 'http://10.8.0.2:8642', apiKey: 'test-key' }
const encoder = new TextEncoder()

interface Call {
  url: string
  init: FetchInit
}

// ── 假的 fetch 與回應 ───────────────────────────────────────────────────────

function jsonResponse(status: number, payload: unknown): FetchResponse {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
    body: null
  }
}

/** 一次性的 SSE 回應：把字串切好、讀完就結束。 */
function sseResponse(chunks: string[], status = 200): FetchResponse {
  const encoded = chunks.map((chunk) => encoder.encode(chunk))
  let index = 0
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      throw new Error('事件串流不該讀 json')
    },
    text: async () => '',
    body: {
      getReader: () => ({
        async read() {
          if (index < encoded.length) return { done: false, value: encoded[index++] as Uint8Array }
          return { done: true }
        },
        async cancel() {
          // 不需要做事
        }
      })
    }
  }
}

interface ControllableStream {
  response: FetchResponse
  push(text: string): void
  close(): void
}

/** 可控的事件串流：測試決定何時塞資料、何時結束，並遵守 fetch 的 abort。 */
function controllableSse(signal?: AbortSignal): ControllableStream {
  const chunks: Uint8Array[] = []
  let closed = false
  let waiter: { resolve: (result: { done: boolean; value?: Uint8Array }) => void; reject: (error: unknown) => void } | null =
    null

  const flush = (): void => {
    if (waiter === null) return
    const pending = waiter
    waiter = null
    if (chunks.length > 0) pending.resolve({ done: false, value: chunks.shift() as Uint8Array })
    else if (closed) pending.resolve({ done: true })
  }

  const reader: ByteReader = {
    read() {
      if (chunks.length > 0) return Promise.resolve({ done: false, value: chunks.shift() as Uint8Array })
      if (closed) return Promise.resolve({ done: true })
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject }
      })
    },
    async cancel() {
      closed = true
      flush()
    }
  }

  signal?.addEventListener(
    'abort',
    () => {
      closed = true
      const pending = waiter
      waiter = null
      pending?.reject(new Error('AbortError'))
    },
    { once: true }
  )

  return {
    response: {
      status: 200,
      ok: true,
      json: async () => {
        throw new Error('事件串流不該讀 json')
      },
      text: async () => '',
      body: { getReader: () => reader }
    },
    push(text: string) {
      chunks.push(encoder.encode(text))
      flush()
    },
    close() {
      closed = true
      flush()
    }
  }
}

/** 依 URL 決定回應的假 fetch；`calls` 記錄每一次請求。 */
function routeFetch(route: (call: Call, index: number) => Promise<FetchResponse> | FetchResponse): {
  fetch: HermesFetch
  calls: Call[]
} {
  const calls: Call[] = []
  return {
    calls,
    fetch: (url, init) => {
      const call: Call = { url, init }
      calls.push(call)
      // 真的 fetch 遇到已中止的 signal 會立刻失敗；假的也要一樣，逾時測試才準。
      if (init.signal?.aborted === true) return Promise.reject(new Error('AbortError'))
      return Promise.resolve(route(call, calls.length - 1))
    }
  }
}

/** 依「建立 run → 事件串流」的順序回應。 */
function runsRoute(
  streamChunks: string[],
  options: { startStatus?: number; startPayload?: unknown } = {}
): { fetch: HermesFetch; calls: Call[] } {
  return routeFetch((call) => {
    if (call.url.endsWith('/v1/runs')) {
      return jsonResponse(options.startStatus ?? 202, options.startPayload ?? { run_id: 'run_1', status: 'started' })
    }
    return sseResponse(streamChunks)
  })
}

// ── 假的計時器 ─────────────────────────────────────────────────────────────

interface FakeTimer {
  callback: () => void
  ms: number
}

/** 不自動觸發的時鐘：測試自己決定哪個計時器到點。 */
function manualClock(): {
  clock: TimerClock
  timers: Map<TimerHandle, FakeTimer>
  fire(handle: TimerHandle): void
} {
  const timers = new Map<TimerHandle, FakeTimer>()
  let nextId = 1
  return {
    timers,
    clock: {
      setTimer(callback, ms) {
        // 假代號只要唯一可辨識即可（真的代號是 NodeJS.Timeout，型別不公開）。
        const handle = { fakeId: nextId } as unknown as TimerHandle
        nextId += 1
        timers.set(handle, { callback, ms })
        return handle
      },
      clearTimer(handle) {
        timers.delete(handle)
      }
    },
    fire(handle: TimerHandle) {
      const timer = timers.get(handle)
      if (timer === undefined) throw new Error('計時器已經被清掉了')
      timers.delete(handle)
      timer.callback()
    }
  }
}

/** 把非同步迭代收乾。 */
async function collect(iterable: AsyncIterable<RunsEvent>): Promise<RunsEvent[]> {
  const all: RunsEvent[] = []
  for await (const event of iterable) all.push(event)
  return all
}

// ── 測試 ───────────────────────────────────────────────────────────────────

describe('createRunsClient：建立 run 的請求', () => {
  it('URL、method、Authorization 與 body', async () => {
    const { fetch, calls } = runsRoute([])
    const client = createRunsClient(CONFIG, { fetch })
    const started = await client.startRun('幫我看看這段')

    expect(started.runId).toBe('run_1')
    expect(started.status).toBe('started')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://10.8.0.2:8642/v1/runs')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers?.Authorization).toBe('Bearer test-key')
    expect(calls[0].init.headers?.['Content-Type']).toBe('application/json')
    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({ input: '幫我看看這段' })
  })

  it('sessionId／instructions／Idempotency-Key 有給就帶', async () => {
    const { fetch, calls } = runsRoute([])
    const client = createRunsClient(CONFIG, { fetch })
    await client.startRun('hi', {
      sessionId: 'sess-1',
      instructions: '短一點',
      idempotencyKey: 'key-1'
    })

    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({
      input: 'hi',
      session_id: 'sess-1',
      instructions: '短一點'
    })
    expect(calls[0].init.headers?.['Idempotency-Key']).toBe('key-1')
  })

  it('自訂標頭會合併進去，但 Authorization 不會被蓋掉', async () => {
    const { fetch, calls } = runsRoute([])
    const client = createRunsClient(CONFIG, { fetch, headers: { 'X-Hermes-Session-Key': 'agent:main' } })
    await client.startRun('hi')
    expect(calls[0].init.headers?.['X-Hermes-Session-Key']).toBe('agent:main')
    expect(calls[0].init.headers?.Authorization).toBe('Bearer test-key')
  })

  it('空訊息不送出去', async () => {
    const { fetch, calls } = runsRoute([])
    const client = createRunsClient(CONFIG, { fetch })
    await expect(client.startRun('   ')).rejects.toMatchObject({ kind: 'bad-request' })
    expect(calls).toHaveLength(0)
  })
})

describe('createRunsClient：事件串流', () => {
  it('先建立 run，再訂閱 events，依序吐出事件', async () => {
    const { fetch, calls } = runsRoute([
      'id: 0\ndata: {"event":"message.delta","run_id":"run_1","delta":"你好"}\n\n',
      'id: 1\ndata: {"event":"run.completed","run_id":"run_1","completed":true}\n\n'
    ])
    const client = createRunsClient(CONFIG, { fetch })

    const events = await collect(client.run('hi'))

    expect(events.map((event) => event.type)).toEqual(['message.delta', 'run.completed'])
    expect(events[0]).toMatchObject({ type: 'message.delta', text: '你好', runId: 'run_1' })
    expect(calls.map((call) => call.url)).toEqual([
      'http://10.8.0.2:8642/v1/runs',
      'http://10.8.0.2:8642/v1/runs/run_1/events'
    ])
    expect(calls[1].init.method).toBe('GET')
    expect(calls[1].init.headers?.Accept).toBe('text/event-stream')
    expect(calls[1].init.headers?.Authorization).toBe('Bearer test-key')
  })

  it('keepalive 註解不產生事件', async () => {
    const { fetch } = runsRoute([': open\n\n', ': keepalive\n\n', 'data: {"event":"run.completed","run_id":"r"}\n\n'])
    const events = await collect(createRunsClient(CONFIG, { fetch }).run('hi'))
    expect(events.map((event) => event.type)).toEqual(['run.completed'])
  })

  it('中文被切成多位元組碎片仍解碼正確', async () => {
    const full = encoder.encode('data: {"event":"message.delta","run_id":"r","delta":"潤羽るしあ"}\n\n')
    const pieces: Uint8Array[] = []
    for (let i = 0; i < full.length; i += 3) pieces.push(full.slice(i, i + 3))

    const { fetch } = routeFetch((call) =>
      call.url.endsWith('/v1/runs')
        ? jsonResponse(202, { run_id: 'r' })
        : {
            ...sseResponse([]),
            body: {
              getReader: () => ({
                async read() {
                  return pieces.length > 0 ? { done: false, value: pieces.shift() as Uint8Array } : { done: true }
                },
                async cancel() {
                  // 不需要做事
                }
              })
            }
          }
    )
    const events = await collect(createRunsClient(CONFIG, { fetch }).run('hi'))
    expect(events[0]).toMatchObject({ type: 'message.delta', text: '潤羽るしあ' })
  })

  it('收到終止事件就停止，不再讀串流', async () => {
    const pending = [
      encoder.encode('data: {"event":"run.completed","run_id":"r","completed":true}\n\n'),
      encoder.encode('data: {"event":"message.delta","delta":"不該出現"}\n\n')
    ]
    let reads = 0
    const { fetch } = routeFetch((call) => {
      if (call.url.endsWith('/v1/runs')) return jsonResponse(202, { run_id: 'r' })
      return {
        status: 200,
        ok: true,
        json: async () => {
          throw new Error('事件串流不該讀 json')
        },
        text: async () => '',
        body: {
          getReader: () => ({
            async read() {
              reads += 1
              const value = pending.shift()
              return value === undefined ? { done: true } : { done: false, value }
            },
            async cancel() {
              // 不需要做事
            }
          })
        }
      }
    })
    const events = await collect(createRunsClient(CONFIG, { fetch }).run('hi'))
    expect(events).toHaveLength(1)
    expect(reads).toBe(1)
  })
})

describe('createRunsClient：HTTP 錯誤分類', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [404, 'not-found'],
    [409, 'conflict'],
    [429, 'rate-limit'],
    [500, 'server'],
    [503, 'server'],
    [400, 'bad-request']
  ])('建立 run 回 HTTP %i → %s', async (status, kind) => {
    const { fetch } = runsRoute([], {
      startStatus: status,
      startPayload: { error: { code: 'x', message: 'boom' } }
    })
    const client = createRunsClient(CONFIG, { fetch })
    const error = await client.startRun('hi').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HermesError)
    expect(error).toMatchObject({ kind, status })
    expect((error as HermesError).message).toContain(String(status))
  })

  it('錯誤訊息帶 Hermes 給的原因', async () => {
    const { fetch } = runsRoute([], {
      startStatus: 401,
      startPayload: { error: { code: 'unauthorized', message: 'invalid api key' } }
    })
    await expect(createRunsClient(CONFIG, { fetch }).startRun('hi')).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringContaining('invalid api key')
    })
  })

  it('連不上（fetch 擲 TypeError）→ network', async () => {
    const { fetch } = routeFetch(() => Promise.reject(new TypeError('fetch failed')))
    await expect(createRunsClient(CONFIG, { fetch }).startRun('hi')).rejects.toMatchObject({ kind: 'network' })
  })

  it('建立 run 的回應沒有 run_id → invalid', async () => {
    const { fetch } = runsRoute([], { startPayload: { status: 'started' } })
    await expect(createRunsClient(CONFIG, { fetch }).startRun('hi')).rejects.toMatchObject({ kind: 'invalid' })
  })

  it('建立 run 的回應不是 JSON → invalid', async () => {
    const { fetch } = runsRoute([], { startPayload: '<html>502</html>' })
    await expect(createRunsClient(CONFIG, { fetch }).startRun('hi')).rejects.toMatchObject({ kind: 'invalid' })
  })

  it('事件串流沒有 body → invalid', async () => {
    const { fetch } = routeFetch((call) =>
      call.url.endsWith('/v1/runs') ? jsonResponse(202, { run_id: 'r' }) : jsonResponse(200, '')
    )
    const client = createRunsClient(CONFIG, { fetch })
    await expect(collect(client.run('hi'))).rejects.toMatchObject({ kind: 'invalid' })
  })

  it('事件串流回 404 → not-found', async () => {
    const { fetch } = routeFetch((call) =>
      call.url.endsWith('/v1/runs') ? jsonResponse(202, { run_id: 'r' }) : jsonResponse(404, { error: 'not found' })
    )
    const client = createRunsClient(CONFIG, { fetch })
    await expect(collect(client.run('hi'))).rejects.toMatchObject({ kind: 'not-found', status: 404 })
  })
})

describe('createRunsClient：逾時', () => {
  it('計時器沒到點就不會逾時，結束後計時器清乾淨', async () => {
    const { fetch, calls } = runsRoute([])
    const { clock, timers } = manualClock()
    const client = createRunsClient(CONFIG, { fetch, clock })

    await expect(client.startRun('hi')).resolves.toMatchObject({ runId: 'run_1' })
    expect(timers.size).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('建立 run 逾時到點 → timeout', async () => {
    const { clock, timers, fire } = manualClock()
    // 永不自己 resolves、只在 abort 時 reject：模擬掛住的請求。
    const fetch: HermesFetch = (_url, init) =>
      new Promise<FetchResponse>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
      })
    const client = createRunsClient(CONFIG, { fetch, clock })

    const promise = client.startRun('hi')
    const [handle] = timers.keys()
    fire(handle)
    await expect(promise).rejects.toMatchObject({ kind: 'timeout' })
  })

  /** 標頭到了、內容卻一直沒送完；只有請求被中止時才失敗（真的 fetch 也是這樣）。 */
  function stuckBody(status: number, signal?: AbortSignal): FetchResponse {
    const stuck = (): Promise<never> =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
      })
    return { status, ok: status >= 200 && status < 300, json: stuck, text: stuck, body: null }
  }

  /** 送出請求、等標頭到了再讓計時器到點，回傳請求的結局。 */
  async function settleStuckBody(status: number, act: (client: RunsClient) => Promise<unknown>): Promise<unknown> {
    const { clock, timers, fire } = manualClock()
    const { fetch } = routeFetch((call) => stuckBody(status, call.init.signal))
    const pending = act(createRunsClient(CONFIG, { fetch, clock })).catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(timers.size).toBe(1)
    const [handle] = timers.keys()
    fire(handle)
    const result = await pending
    expect(timers.size).toBe(0)
    return result
  }

  it('建立 run 只收到標頭、內容卡住 → timeout', async () => {
    const error = await settleStuckBody(202, (client) => client.startRun('hi'))
    expect(error).toMatchObject({ kind: 'timeout' })
  })

  it('health 的內容卡住：時限到就回報逾時', async () => {
    const health = await settleStuckBody(200, (client) => client.health())
    expect(health).toEqual({ ok: false, status: null, detail: expect.stringContaining('逾時') })
  })

  it.each([
    ['stop', (client: RunsClient) => client.stop('run_1')],
    ['approve', (client: RunsClient) => client.approve('run_1', 'prompt_9', 'once')]
  ])('%s 的內容卡住：2xx 就是收下了，時限到就結束、不算失敗', async (_name, act) => {
    await expect(settleStuckBody(200, act)).resolves.toBeUndefined()
  })

  it.each([
    ['startRun', (client: RunsClient) => client.startRun('hi')],
    ['stop', (client: RunsClient) => client.stop('run_1')],
    ['approve', (client: RunsClient) => client.approve('run_1', 'prompt_9', 'once')],
    ['events', (client: RunsClient) => collect(client.events('run_1'))]
  ])('%s 收到非 2xx、錯誤內容卡住：時限到照 HTTP 狀態回報', async (_name, act) => {
    const error = await settleStuckBody(503, act)
    expect(error).toMatchObject({ kind: 'server', status: 503 })
  })

  it('事件串流拿不到回應標頭 → connect 逾時', async () => {
    const { clock, timers, fire } = manualClock()
    const { fetch } = routeFetch((call) => {
      if (call.url.endsWith('/v1/runs')) return jsonResponse(202, { run_id: 'r' })
      return new Promise<FetchResponse>((_resolve, reject) => {
        call.init.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
      })
    })
    const client = createRunsClient(CONFIG, { fetch, clock, timeouts: { connectMs: 1_000 } })

    const iterator = client.run('hi')[Symbol.asyncIterator]()
    const first = iterator.next()
    // 讓 startRun 完成、events 的請求發出去。
    await new Promise((resolve) => setTimeout(resolve, 0))

    const handle = [...timers.keys()].find((key) => timers.get(key)?.ms === 1_000)
    expect(handle).toBeDefined()
    fire(handle as TimerHandle)
    await expect(first).rejects.toMatchObject({ kind: 'timeout' })
    await iterator.return?.(undefined)
  })

  it('事件串流已連線但遲遲沒有事件 → idle 逾時', async () => {
    const { clock, timers, fire } = manualClock()
    const { fetch } = routeFetch((call) => {
      if (call.url.endsWith('/v1/runs')) return jsonResponse(202, { run_id: 'r' })
      return controllableSse(call.init.signal).response
    })
    const client = createRunsClient(CONFIG, { fetch, clock, timeouts: { idleMs: 1_000 } })

    const iterator = client.run('hi')[Symbol.asyncIterator]()
    const first = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const handle = [...timers.keys()].find((key) => timers.get(key)?.ms === 1_000)
    expect(handle).toBeDefined()
    fire(handle as TimerHandle)
    await expect(first).rejects.toMatchObject({ kind: 'timeout' })
    await iterator.return?.(undefined)
  })

  it('idle 計時器隨事件重置：有事件就不會逾時', async () => {
    const { clock, timers } = manualClock()
    let stream!: ControllableStream
    const { fetch } = routeFetch((call) => {
      if (call.url.endsWith('/v1/runs')) return jsonResponse(202, { run_id: 'r' })
      stream = controllableSse(call.init.signal)
      return stream.response
    })
    const client = createRunsClient(CONFIG, { fetch, clock, timeouts: { idleMs: 1_000 } })

    const iterator = client.run('hi')[Symbol.asyncIterator]()
    const first = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // 塞一個非終止事件：yield 之前 idle 計時器先被拆掉。
    stream.push('data: {"event":"message.delta","run_id":"r","delta":"你好"}\n\n')
    const event = await first
    expect(event.value).toMatchObject({ type: 'message.delta', text: '你好' })

    // 繼續迭代：迴圈回到頂點前應該把 idle 計時器重新上鎖。
    const second = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect([...timers.values()].filter((timer) => timer.ms === 1_000)).toHaveLength(1)

    stream.close()
    await expect(second).resolves.toMatchObject({ done: true })
    await iterator.return?.(undefined)
  })
})

describe('createRunsClient：stop 與 approval', () => {
  it('stop 打 POST /v1/runs/{id}/stop', async () => {
    const { fetch, calls } = routeFetch(() => jsonResponse(200, { status: 'stopping' }))
    await createRunsClient(CONFIG, { fetch }).stop('run_1')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://10.8.0.2:8642/v1/runs/run_1/stop')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers?.Authorization).toBe('Bearer test-key')
  })

  it('stop 失敗會擲錯（404）', async () => {
    const { fetch } = routeFetch(() => jsonResponse(404, { error: 'run_not_found' }))
    await expect(createRunsClient(CONFIG, { fetch }).stop('gone')).rejects.toMatchObject({
      kind: 'not-found',
      status: 404
    })
  })

  it('approve 帶 request_id 與 choice', async () => {
    const { fetch, calls } = routeFetch(() => jsonResponse(200, { status: 'ok' }))
    await createRunsClient(CONFIG, { fetch }).approve('run_1', 'prompt_9', 'once', { executionGeneration: 3 })

    expect(calls[0].url).toBe('http://10.8.0.2:8642/v1/runs/run_1/approval')
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({
      request_id: 'prompt_9',
      choice: 'once',
      execution_generation: 3
    })
  })

  it('health 正常時回 ok', async () => {
    const { fetch, calls } = routeFetch(() => jsonResponse(200, { status: 'ok' }))
    const health = await createRunsClient(CONFIG, { fetch }).health()
    expect(health).toEqual({ ok: true, status: 'ok', detail: null })
    expect(calls[0].url).toBe('http://10.8.0.2:8642/health')
  })

  it('health 失敗不擲錯，只回報原因', async () => {
    const { fetch } = routeFetch(() => jsonResponse(401, { error: 'nope' }))
    const health = await createRunsClient(CONFIG, { fetch }).health()
    expect(health.ok).toBe(false)
    expect(health.detail).toContain('401')
  })

  it('health 連不上時也不擲錯', async () => {
    const { fetch } = routeFetch(() => Promise.reject(new TypeError('fetch failed')))
    const health = await createRunsClient(CONFIG, { fetch }).health()
    expect(health).toEqual({ ok: false, status: null, detail: expect.stringContaining('fetch failed') })
  })
})

describe('createRunsClient：呼叫端中斷', () => {
  it('H1 建立 run 的途中中斷：不中止 POST，拿到 run id 就通知，不再訂閱事件', async () => {
    let respond!: (response: FetchResponse) => void
    const { fetch, calls } = routeFetch(() => new Promise<FetchResponse>((resolve) => (respond = resolve)))
    const client = createRunsClient(CONFIG, { fetch })
    const controller = new AbortController()
    const started: string[] = []

    const iterator = client
      .run('hi', { signal: controller.signal, onStarted: (runId) => started.push(runId) })
      [Symbol.asyncIterator]()
    const first = iterator.next()
    controller.abort()
    expect(calls[0].init.signal?.aborted).toBe(false)

    respond(jsonResponse(202, { run_id: 'r' }))
    await expect(first).resolves.toEqual({ done: true, value: undefined })
    expect(started).toEqual(['r'])
    expect(calls).toHaveLength(1)
  })

  it('barge-in 中止迭代：靜默結束、不擲錯', async () => {
    let stream!: ControllableStream
    const { fetch, calls } = routeFetch((call) => {
      if (call.url.endsWith('/v1/runs')) return jsonResponse(202, { run_id: 'r' })
      stream = controllableSse(call.init.signal)
      return stream.response
    })
    const client = createRunsClient(CONFIG, { fetch })
    const controller = new AbortController()

    const iterator = client.run('hi', { signal: controller.signal })[Symbol.asyncIterator]()
    const first = iterator.next()
    // 等事件串流建立好，再中止。
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()

    await expect(first).resolves.toEqual({ done: true, value: undefined })
    expect(calls.length).toBeGreaterThanOrEqual(2)
  })
})
