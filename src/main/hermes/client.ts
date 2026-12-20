/**
 * Hermes Runs client（計畫 S3）：Main Process 對遠端 Hermes 的唯一出口。
 *
 * 用到的端點（Hermes API Server）：
 * - `POST {baseUrl}/v1/runs`：建立一輪 run，回 `{ run_id, status }`（HTTP 202）。
 * - `GET {baseUrl}/v1/runs/{runId}/events`：SSE 串流（`: keepalive` 註解、事件名稱在 JSON 的 `event` 裡）。
 * - `POST {baseUrl}/v1/runs/{runId}/stop`：中斷，回 `{ status: "stopping" }`。
 * - `POST {baseUrl}/v1/runs/{runId}/approval`：回答確認要求的 `request_id`。
 * - `GET {baseUrl}/health`：健康檢查，回 `{ status: "ok" }`。
 *
 * 設計重點：
 * - **可測試**：`fetch` 與計時器都可注入，測試不打真實網路、不讀 `.env`。
 * - **每個請求都有逾時**：從送出算到內容讀完，不是收到標頭就算數；串流另有「首字逾時」與「事件空檔逾時」；
 *   逾時一律用 `AbortController` 中止。
 * - **連線重用**：直接用執行環境的 `fetch`（Node／Electron 的 undici 自帶 keep-alive 連線池），
 *   因此每個回應都必須讀完或取消，連線才回得了池子。
 * - **錯誤分類**：401／403 → `auth`；429 → `rate-limit`；5xx → `server`；其餘 4xx → `bad-request`；
 *   連線失敗 → `network`；逾時 → `timeout`；回應內容不對 → `invalid`。
 * - **機密**：`apiKey` 只出現在這個檔案組出的 `Authorization` 標頭裡，不進事件、不進錯誤訊息。
 */

import type { HermesConfig } from '@shared/env-schema'
import { isTerminalRunEvent, parseRunsEvent, type RunsEvent } from './events'
import { createSseParser } from './sse'

/** 錯誤類別。呼叫端用 `kind` 判斷要怎麼顯示，不需要解析訊息文字。 */
export type HermesErrorKind =
  /** 401／403：key 錯或沒有權限（R2）。 */
  | 'auth'
  /** 429：同時執行的 run 超過上限。 */
  | 'rate-limit'
  /** 409：冪等鍵衝突、run 已結束等狀態衝突。 */
  | 'conflict'
  /** 404：run 或工作階段不存在。 */
  | 'not-found'
  /** 4xx：其他請求本身有問題。 */
  | 'bad-request'
  /** 5xx：Hermes 或中間層錯誤。 */
  | 'server'
  /** 連不上（DNS、WireGuard 斷線、連線被拒）。 */
  | 'network'
  /** 逾時。 */
  | 'timeout'
  /** HTTP 200 但內容不是預期的形狀（空回應、沒有 run_id）。 */
  | 'invalid'
  /** 呼叫端主動中斷（barge-in）。 */
  | 'aborted'

/** Hermes 呼叫失敗。`status` 是 HTTP 狀態碼，非 HTTP 錯誤時為 null。 */
export class HermesError extends Error {
  readonly kind: HermesErrorKind
  readonly status: number | null

  constructor(kind: HermesErrorKind, message: string, status: number | null = null) {
    super(message)
    this.name = 'HermesError'
    this.kind = kind
    this.status = status
  }
}

// ── 可注入的 IO ────────────────────────────────────────────────────────────

/** 位元組串的讀取端（`getReader()` 的結果）。 */
export interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>
  cancel(reason?: unknown): Promise<void>
}

/** `response.body` 的最小需求（也方便測試塞假的串流）。 */
export interface ByteStream {
  getReader(): ByteReader
}

/** 請求 init：只用到這幾個欄位，測試好偽造。 */
export interface FetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

/** 回應：只用到這幾個欄位。 */
export interface FetchResponse {
  status: number
  ok: boolean
  json(): Promise<unknown>
  text(): Promise<string>
  body: ByteStream | null
}

/** 注入用的 fetch。預設是全域 `fetch`。 */
export type HermesFetch = (url: string, init: FetchInit) => Promise<FetchResponse>

/** 計時器代號，由 clock 自己解釋。 */
export type TimerHandle = ReturnType<typeof setTimeout>

/** 計時器：抽成一層，測試可以換成立刻觸發的假時鐘。 */
export interface TimerClock {
  setTimer(callback: () => void, ms: number): TimerHandle
  clearTimer(handle: TimerHandle): void
}

const realClock: TimerClock = {
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle)
}

const nodeFetch: HermesFetch = (url, init) => fetch(url, init)

// ── 設定 ──────────────────────────────────────────────────────────────────

/** 各動作的逾時（毫秒）。 */
export interface RunsClientTimeouts {
  /** `POST /v1/runs` 拿到 run id。 */
  startMs: number
  /** 建立 SSE 連線到收到回應標頭。 */
  connectMs: number
  /** 串流事件之間的最大空檔；Hermes 每 10 秒送一次 `: keepalive`，所以可以給寬。 */
  idleMs: number
  /** `stop`／`approval`／`health` 這類一次性請求。 */
  controlMs: number
}

/** 預設逾時。首音延遲的預算在計畫 §1.7，這裡只擋「完全沒回應」。 */
export const DEFAULT_RUNS_TIMEOUTS: RunsClientTimeouts = {
  startMs: 15_000,
  connectMs: 15_000,
  idleMs: 60_000,
  controlMs: 8_000
}

/** 建立 client 的可選設定。 */
export interface RunsClientOptions {
  /** 注入 fetch（測試用）。 */
  fetch?: HermesFetch
  /** 注入計時器（測試用）。 */
  clock?: TimerClock
  /** 覆蓋預設逾時，只需給要改的項目。 */
  timeouts?: Partial<RunsClientTimeouts>
  /** 每次請求都帶的額外標頭（例如 `X-Hermes-Session-Key`）。 */
  headers?: Record<string, string>
}

/** `POST /v1/runs` 的選項。 */
export interface RunOptions {
  /** Hermes 工作階段 id：同一個 session 會沿用對話史；不填則每輪都是新 session。 */
  sessionId?: string
  /** 疊在 Hermes SOUL 之上的額外指示。 */
  instructions?: string
  /** 冪等鍵：重送同一輪時避免建立兩個 run；不填就不送這個標頭。 */
  idempotencyKey?: string
  /** 呼叫端的中斷訊號（barge-in 時用）。`run()` 只拿它中止事件串流，不中止建立 run。 */
  signal?: AbortSignal
  /** `run()` 拿到 run id 時呼叫，就算呼叫端已經中斷也會；要請遠端停止就靠它。 */
  onStarted?: (runId: string) => void
}

/** 建立 run 的結果。 */
export interface RunsStartResult {
  runId: string
  /** Hermes 回傳的狀態（通常是 `started`）。 */
  status: string | null
  raw: Record<string, unknown>
}

/** 健康檢查結果。`health()` 不丟例外，失敗時 `ok` 是 false、`detail` 是原因。 */
export interface RunsHealth {
  ok: boolean
  status: string | null
  detail: string | null
}

/** 可以回答的選項（Hermes 的核准政策決定實際允許哪些）。 */
export type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'

/** 回答確認要求的選項。 */
export interface ApprovalOptions {
  /** `approval.request` 事件的 `execution_generation`；有就必須原樣帶回。 */
  executionGeneration?: number
  /** 一次解決同一段等待裡的全部要求。 */
  resolveAll?: boolean
}

/** Hermes Runs client。 */
export interface RunsClient {
  /**
   * 建立一輪 run 並回傳 run id。
   * 想要早一點拿到錯誤（例如 key 錯），就用這個而不是 `run()`。
   */
  startRun(text: string, options?: RunOptions): Promise<RunsStartResult>
  /** 訂閱某個 run 的事件串流；收到終止事件會自動結束迭代。 */
  events(runId: string, options?: { signal?: AbortSignal }): AsyncIterable<RunsEvent>
  /**
   * `startRun` ＋ `events` 的方便組合。錯誤會在第一次迭代時擲出。
   * 中斷時不中止 `POST /v1/runs`：請求可能已經送到遠端，中止就拿不到 run id，也就停不掉它。
   */
  run(text: string, options?: RunOptions): AsyncIterable<RunsEvent>
  /** 中斷某個 run（`POST /stop`）。失敗時擲 `HermesError`，呼叫端要自己接住。 */
  stop(runId: string): Promise<void>
  /** 回答確認要求（`POST /approval`）。失敗時擲 `HermesError`。 */
  approve(runId: string, requestId: string, choice: ApprovalChoice, options?: ApprovalOptions): Promise<void>
  /** 健康檢查；不丟例外。 */
  health(): Promise<RunsHealth>
}

// ── 內部工具 ──────────────────────────────────────────────────────────────

function classifyStatus(status: number): HermesErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 404) return 'not-found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate-limit'
  if (status >= 500) return 'server'
  return 'bad-request'
}

function statusLabel(status: number): string {
  switch (classifyStatus(status)) {
    case 'auth':
      return '驗證失敗（Hermes 金鑰錯誤或沒有權限）'
    case 'rate-limit':
      return 'Hermes 同時執行的 run 已達上限'
    case 'conflict':
      return 'Hermes 說這個要求的狀態衝突'
    case 'not-found':
      return 'Hermes 找不到這個 run 或工作階段'
    case 'server':
      return 'Hermes 內部錯誤'
    default:
      return 'Hermes 拒絕了這個要求'
  }
}

/** 從錯誤回應取一段可讀的原因（失敗不影響主流程）。 */
async function errorDetail(response: FetchResponse): Promise<string> {
  try {
    const text = await response.text()
    if (text.length === 0) return ''
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const error = parsed.error
      if (typeof error === 'string') return error
      if (error !== null && typeof error === 'object') {
        const record = error as Record<string, unknown>
        const code = typeof record.code === 'string' ? record.code : ''
        const message = typeof record.message === 'string' ? record.message : ''
        return [code, message].filter((part) => part.length > 0).join(' ')
      }
    } catch {
      // 不是 JSON：直接用原文。
    }
    return text.slice(0, 200)
  } catch {
    return ''
  }
}

function transportMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 把 fetch 的例外轉成分類後的 `HermesError`。 */
function classifyTransport(
  error: unknown,
  what: string,
  options: { timedOut: boolean; aborted: boolean }
): HermesError {
  if (options.timedOut) return new HermesError('timeout', `${what} 逾時`)
  if (options.aborted) return new HermesError('aborted', `${what} 已被中斷`)
  return new HermesError('network', `無法連上 Hermes：${transportMessage(error)}`)
}

/** 把呼叫端的 signal 接進自己的 controller，並負責解除註冊。 */
function linkSignal(signal: AbortSignal | undefined): {
  controller: AbortController
  isAborted: () => boolean
  dispose: () => void
} {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    controller,
    isAborted: () => signal?.aborted === true,
    dispose: () => signal?.removeEventListener('abort', onAbort)
  }
}

// ── client 本體 ───────────────────────────────────────────────────────────

class RunsClientImpl implements RunsClient {
  private readonly config: HermesConfig
  private readonly doFetch: HermesFetch
  private readonly clock: TimerClock
  private readonly timeouts: RunsClientTimeouts
  private readonly extraHeaders: Record<string, string>

  constructor(config: HermesConfig, options: RunsClientOptions = {}) {
    this.config = config
    this.doFetch = options.fetch ?? nodeFetch
    this.clock = options.clock ?? realClock
    this.timeouts = { ...DEFAULT_RUNS_TIMEOUTS, ...options.timeouts }
    this.extraHeaders = options.headers ?? {}
  }

  private url(path: string): string {
    return `${this.config.baseUrl}${path}`
  }

  private authHeaders(): Record<string, string> {
    return { ...this.extraHeaders, Authorization: `Bearer ${this.config.apiKey}` }
  }

  /**
   * 發一個有逾時的請求，並用 `read` 把回應讀完。逾時到點就用 AbortController 中止連線。
   * 計時器要涵蓋 `read`：伺服器可能回了標頭卻一直不送完內容。
   */
  private async send<T>(
    method: string,
    path: string,
    timeoutMs: number,
    init: { body?: string; headers?: Record<string, string>; signal?: AbortSignal },
    read: (response: FetchResponse) => Promise<T>
  ): Promise<T> {
    const link = linkSignal(init.signal)
    let timedOut = false
    const handle = this.clock.setTimer(() => {
      timedOut = true
      link.controller.abort()
    }, timeoutMs)
    try {
      const response = await this.doFetch(this.url(path), {
        method,
        headers: { ...this.authHeaders(), ...init.headers },
        body: init.body,
        signal: link.controller.signal
      })
      return await read(response)
    } catch (error) {
      // `read` 已經分類好的（HTTP 狀態、內容不對）照原樣往上丟。
      if (error instanceof HermesError) throw error
      throw classifyTransport(error, `${method} ${path}`, { timedOut, aborted: link.isAborted() })
    } finally {
      this.clock.clearTimer(handle)
      link.dispose()
    }
  }

  /** 非 2xx 就讀完回應（連線才能回池）並擲錯。`what` 是動作描述，放進錯誤訊息方便除錯。 */
  private async assertOk(response: FetchResponse, what: string): Promise<void> {
    if (response.ok) return
    const detail = await errorDetail(response)
    const suffix = detail.length > 0 ? `：${detail}` : ''
    throw new HermesError(
      classifyStatus(response.status),
      `${what} ${statusLabel(response.status)}（HTTP ${response.status}${suffix}）`,
      response.status
    )
  }

  async startRun(text: string, options: RunOptions = {}): Promise<RunsStartResult> {
    if (text.trim().length === 0) throw new HermesError('bad-request', '訊息內容是空的，沒有送出')

    const body: Record<string, unknown> = { input: text }
    if (options.sessionId !== undefined) body.session_id = options.sessionId
    if (options.instructions !== undefined) body.instructions = options.instructions

    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (options.idempotencyKey !== undefined) headers['Idempotency-Key'] = options.idempotencyKey

    const parsed = await this.send(
      'POST',
      '/v1/runs',
      this.timeouts.startMs,
      { body: JSON.stringify(body), headers, signal: options.signal },
      async (response) => {
        await this.assertOk(response, 'POST /v1/runs')
        try {
          return await response.json()
        } catch (error) {
          // 讀到一半逾時或斷線不是內容的問題，交給 `send` 分類。
          if (!(error instanceof SyntaxError)) throw error
          throw new HermesError('invalid', 'Hermes 建立 run 的回應不是 JSON')
        }
      }
    )
    if (parsed === null || typeof parsed !== 'object') {
      throw new HermesError('invalid', 'Hermes 建立 run 的回應內容不是物件')
    }
    const raw = parsed as Record<string, unknown>
    const runId = typeof raw.run_id === 'string' ? raw.run_id : ''
    if (runId.length === 0) throw new HermesError('invalid', 'Hermes 建立 run 的回應沒有 run_id')

    return { runId, status: typeof raw.status === 'string' ? raw.status : null, raw }
  }

  async *events(runId: string, options: { signal?: AbortSignal } = {}): AsyncGenerator<RunsEvent> {
    const path = `/v1/runs/${encodeURIComponent(runId)}/events`
    const link = linkSignal(options.signal)
    /** 哪一個階段逾時：`connect`（拿到回應標頭）或 `idle`（事件空檔）。 */
    let timedOutPhase: 'connect' | 'idle' | null = null
    let idleHandle: TimerHandle | null = null

    const armIdleTimer = (): void => {
      if (idleHandle !== null) this.clock.clearTimer(idleHandle)
      idleHandle = this.clock.setTimer(() => {
        timedOutPhase = 'idle'
        link.controller.abort()
      }, this.timeouts.idleMs)
    }
    const disarmIdleTimer = (): void => {
      if (idleHandle !== null) {
        this.clock.clearTimer(idleHandle)
        idleHandle = null
      }
    }

    let reader: ByteReader | null = null
    try {
      const handle = this.clock.setTimer(() => {
        timedOutPhase = 'connect'
        link.controller.abort()
      }, this.timeouts.connectMs)
      let response: FetchResponse
      try {
        response = await this.doFetch(this.url(path), {
          method: 'GET',
          headers: { ...this.authHeaders(), Accept: 'text/event-stream' },
          signal: link.controller.signal
        })
        await this.assertOk(response, `GET ${path}`)
      } catch (error) {
        if (error instanceof HermesError) throw error
        throw classifyTransport(error, `GET ${path}`, {
          timedOut: timedOutPhase === 'connect',
          aborted: link.isAborted()
        })
      } finally {
        this.clock.clearTimer(handle)
      }
      if (response.body === null) {
        throw new HermesError('invalid', `Hermes 的事件串流沒有內容（HTTP ${response.status}）`)
      }
      reader = response.body.getReader()

      armIdleTimer()
      const decoder = new TextDecoder('utf-8')
      const parser = createSseParser()
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- 串流只能依序讀
        const result = await reader.read()
        disarmIdleTimer()
        if (result.done) return
        if (result.value !== undefined && result.value.length > 0) {
          // `stream: true`：UTF-8 多位元組字元被切開時留到下一塊再組回去。
          const text = decoder.decode(result.value, { stream: true })
          if (text.length > 0) {
            for (const message of parser.push(text)) {
              const event = parseRunsEvent(message.data)
              if (event === null) continue
              yield event
              // 收到終止事件就收工，不等伺服器關連線。
              if (isTerminalRunEvent(event.type)) return
            }
          }
        }
        armIdleTimer()
      }
    } catch (error) {
      // 逾時：要讓呼叫端知道，所以擲錯。注意逾時中止的是自己的 controller，
      // 呼叫端的 signal 沒有中止，所以必須先看 timedOutPhase 再看 isAborted。
      // 已經拿到 HTTP 錯誤、只是錯誤內容沒讀完的，狀態碼比「逾時」有用，照原樣往上丟。
      const gotStatus = error instanceof HermesError && error.status !== null
      if (timedOutPhase !== null && !gotStatus) {
        const budget = timedOutPhase === 'connect' ? this.timeouts.connectMs : this.timeouts.idleMs
        throw new HermesError('timeout', `GET ${path} 逾時（${timedOutPhase}，${budget}ms 沒有回應）`)
      }
      if (link.isAborted()) {
        // 打斷（barge-in）：呼叫端主動中止，靜默結束這輪，不往上擲。
        return
      }
      throw error
    } finally {
      disarmIdleTimer()
      link.dispose()
      if (reader !== null) {
        // 取消連線讓資源釋放；已中止時 cancel 會失敗，忽略即可。
        try {
          await reader.cancel()
        } catch {
          // 忽略：連線已經斷了。
        }
      }
    }
  }

  async *run(text: string, options: RunOptions = {}): AsyncGenerator<RunsEvent> {
    const { runId } = await this.startRun(text, { ...options, signal: undefined })
    options.onStarted?.(runId)
    if (options.signal?.aborted === true) return
    yield* this.events(runId, { signal: options.signal })
  }

  async stop(runId: string): Promise<void> {
    await this.send(
      'POST',
      `/v1/runs/${encodeURIComponent(runId)}/stop`,
      this.timeouts.controlMs,
      { headers: { Accept: 'application/json' } },
      async (response) => {
        await this.assertOk(response, 'stop')
        // 讀完後連線才會回池；內容用不到，2xx 就是收下了。
        await response.text().catch(() => '')
      }
    )
  }

  async approve(
    runId: string,
    requestId: string,
    choice: ApprovalChoice,
    options: ApprovalOptions = {}
  ): Promise<void> {
    const body: Record<string, unknown> = { request_id: requestId, choice }
    if (options.executionGeneration !== undefined) body.execution_generation = options.executionGeneration
    if (options.resolveAll === true) body.resolve_all = true

    await this.send(
      'POST',
      `/v1/runs/${encodeURIComponent(runId)}/approval`,
      this.timeouts.controlMs,
      { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: 'application/json' } },
      async (response) => {
        await this.assertOk(response, 'approval')
        await response.text().catch(() => '')
      }
    )
  }

  async health(): Promise<RunsHealth> {
    try {
      const { response, text } = await this.send(
        'GET',
        '/health',
        this.timeouts.controlMs,
        { headers: { Accept: 'application/json' } },
        async (received) => ({ response: received, text: await received.text() })
      )
      if (!response.ok) {
        return { ok: false, status: null, detail: `${statusLabel(response.status)}（HTTP ${response.status}）` }
      }
      let status: string | null = null
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        status = typeof parsed.status === 'string' ? parsed.status : null
      } catch {
        // 不是 JSON：只要 HTTP 是 2xx 就算活著。
      }
      return { ok: true, status, detail: text.length > 0 ? null : '回應是空的' }
    } catch (error) {
      const message = error instanceof HermesError ? error.message : transportMessage(error)
      return { ok: false, status: null, detail: message }
    }
  }
}

/** 建立 Hermes Runs client。`config` 來自 `.env` 的 `HermesConfig`（只有 Main 讀得到）。 */
export function createRunsClient(config: HermesConfig, options: RunsClientOptions = {}): RunsClient {
  return new RunsClientImpl(config, options)
}
