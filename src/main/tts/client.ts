/**
 * irodori-tts client（計畫 §1.4、§1.7 手段 4；voice-tags §10）。
 * 在 Main Process 執行（紅線：Renderer 不打網路、機密只在 Main）；不 import electron。
 *
 * - `POST {TTS_BASE_URL}/v1/audio/speech`，`Authorization: Bearer <key>`（`TTS_API_KEY` 未設定時不送這個 header）。
 * - 一句一個請求，body 關掉伺服器切句（`chunking_enabled: false`），避免句首語氣標籤只留在第一塊。
 * - 逾時 `TTS_TIMEOUT_MS`（8 秒）：逾時就放棄這一句，管線退回「只顯示中文泡泡」（紅線 4）。
 * - 並行上限 `TTS_MAX_CONCURRENCY`（2）：超出的請求先排隊，避免遠端 GPU 塞車。
 * - `abortAll()`：barge-in 時由呼叫端呼叫，排隊中的請求直接取消、在飛的請求一併中止。
 * - `fetch` 可注入，測試不打真實網路、不讀 `.env`。
 */

import { TTS_MAX_CONCURRENCY, TTS_TIMEOUT_MS } from '@shared/constants'
import type { TtsConfig } from '@shared/env-schema'
import { parseWav } from './wav'

/** irodori-tts 的 model 名稱（計畫 §1.4 的請求範例；`TtsConfig` 沒有這一欄，所以放這裡）。 */
export const TTS_MODEL = 'irodori-tts'

/** 合成失敗的種類（與 hermes client 的錯誤分類一致）。 */
export type TtsErrorKind =
  /** 超過 `TTS_TIMEOUT_MS`。 */
  | 'timeout'
  /** 呼叫端中止（barge-in、`abortAll()`、外部 signal）。 */
  | 'aborted'
  /** 非 2xx 回應。 */
  | 'http'
  /** 連不上或連線中斷。 */
  | 'network'
  /** 拿到 200 但內容不是可播放的 wav。 */
  | 'invalid'

/** TTS 呼叫失敗。`status` 是 HTTP 狀態碼，非 HTTP 錯誤時為 null。 */
export class TtsError extends Error {
  readonly kind: TtsErrorKind
  readonly status: number | null

  constructor(kind: TtsErrorKind, message: string, status: number | null = null) {
    super(message)
    this.name = 'TtsError'
    this.kind = kind
    this.status = status
  }
}

// ── 可注入的 IO ────────────────────────────────────────────────────────────

/** 可注入的 fetch 最小介面（回應是二進位 wav，所以要 `arrayBuffer()`）。 */
export interface TtsFetchLikeInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export interface TtsFetchLikeResponse {
  ok: boolean
  status: number
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

export type TtsFetchLike = (url: string, init: TtsFetchLikeInit) => Promise<TtsFetchLikeResponse>

export interface TtsClientOptions {
  /** 注入用 fetch；預設全域 fetch。測試必須注入，不得打真實網路。 */
  fetchImpl?: TtsFetchLike
  /** 逾時毫秒；預設 TTS_TIMEOUT_MS（8 秒）。 */
  timeoutMs?: number
  /** 並行上限；預設 TTS_MAX_CONCURRENCY（2）。 */
  maxConcurrency?: number
}

/** 一句合成請求。`text` 是日文台詞＋語音標籤。 */
export interface TtsSynthesisRequest {
  /** 要合成的文字（日文＋語音標籤）。 */
  text: string
  /** 外部中止訊號（barge-in）；不傳就只受 `abortAll()` 與逾時控制。 */
  signal?: AbortSignal
  /** 只供呼叫端記 log 用，client 不依賴。 */
  epoch?: number
  /** 只供呼叫端記 log 用，client 不依賴。 */
  seq?: number
}

/** 一句合成結果。呼叫端會把它接成 @shared/types 的 `SpeechResult`（補上 epoch／seq）。 */
export interface TtsSynthesisResult {
  /** 整句 wav。 */
  wav: ArrayBuffer
  /** 音訊長度（毫秒），泡泡打字速度用。 */
  durationMs: number
  /** 從送出請求到拿到 wav 的耗時（毫秒），不含排隊等待。 */
  elapsedMs: number
}

/** 預熱結果。`ok: false` 時 `detail` 是原因，warmup 本身不拋錯。 */
export interface TtsWarmupResult {
  ok: boolean
  detail: string
  elapsedMs: number
}

export interface TtsClient {
  /**
   * 合成一句。逾時、HTTP 錯誤、連不上、回應不是 wav 時拋 `TtsError`，
   * 由管線退回「這句不出聲、泡泡照樣顯示」。
   */
  synthesize(request: TtsSynthesisRequest | string): Promise<TtsSynthesisResult>
  /**
   * 連線預熱（計畫 §1.7 手段 4）：送一句極短合成、結果丟棄，讓 GPU 保持熱的。
   * 失敗不拋錯，回傳 `{ ok: false, detail }` 供 log。
   */
  warmup(): Promise<TtsWarmupResult>
  /** barge-in：取消排隊中的請求、中止在飛的請求。本身不拋錯。 */
  abortAll(): void
}

/** `/v1/audio/speech` 的請求 body（巢狀 `irodori`，見 voice-tags §10 的官方範例）。 */
export interface SpeechRequestBody {
  model: string
  voice: string
  response_format: string
  input: string
  irodori: {
    style_caption: string
    /** 一句一個請求，所以關掉伺服器切句。 */
    chunking_enabled: boolean
  }
}

/** 組成請求 body。獨立成純函式：body 形狀若與實機不符（R12 待確認），改這一個函式就好。 */
export function buildSpeechBody(config: TtsConfig, text: string): SpeechRequestBody {
  return {
    model: TTS_MODEL,
    voice: config.voice,
    response_format: 'wav',
    input: text,
    irodori: {
      style_caption: config.styleCaption,
      chunking_enabled: false
    }
  }
}

/** 從任意例外取可讀訊息。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 預熱用的極短句子：夠短（合成快）、又會用到同一條連線與同一組參數。 */
const WARMUP_TEXT = 'はい。'

/** 排隊中的一個請求。 */
interface Waiter {
  grant(): void
  cancel(): void
}

/**
 * 建立 irodori-tts client。config 來自 `.env` 的 TTS_*（@shared/env-schema 的 TtsConfig）。
 */
export function createTtsClient(config: TtsConfig, options: TtsClientOptions = {}): TtsClient {
  const fetchImpl: TtsFetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const timeoutMs = options.timeoutMs ?? TTS_TIMEOUT_MS
  const maxConcurrency = options.maxConcurrency ?? TTS_MAX_CONCURRENCY

  /** 正在合成（已送出請求）的數量。 */
  let active = 0
  /** 等名額的請求（先到先服務）。 */
  const waiters: Waiter[] = []
  /** 在飛的請求控制器：`abortAll()` 要一次中止全部。 */
  const inFlight = new Set<AbortController>()
  /** `abortAll()` 的世代計數：排隊中、還沒登記 controller 的請求靠它判斷自己已被作廢。 */
  let generation = 0

  /** 拿到名額才送請求；超過上限就排隊。 */
  async function acquire(signal: AbortSignal | undefined): Promise<void> {
    if (active < maxConcurrency) {
      active += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const waiter: Waiter = {
        grant() {
          if (settled) return
          settled = true
          dequeue()
          detach()
          active += 1
          resolve()
        },
        cancel() {
          if (settled) return
          settled = true
          dequeue()
          detach()
          reject(new TtsError('aborted', 'TTS 請求已取消（還在排隊，尚未送出）'))
        }
      }
      // 被取消的請求要真的離開隊列，否則 `release()` 會 shift 到它、白白扔掉一個名額。
      const dequeue = (): void => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
      }
      // 外部 signal 在排隊期間被中止：直接退出隊列，不要之後又打出去。
      const onAbort = (): void => waiter.cancel()
      const detach = (): void => signal?.removeEventListener('abort', onAbort)
      waiters.push(waiter)
      if (signal !== undefined) {
        if (signal.aborted) waiter.cancel()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /** 騰出名額：把隊伍前面的請求放進來（`grant()` 會自己 ++active）。 */
  function release(): void {
    while (active < maxConcurrency && waiters.length > 0) {
      const waiter = waiters.shift()
      waiter?.grant()
    }
  }

  async function synthesize(request: TtsSynthesisRequest | string): Promise<TtsSynthesisResult> {
    const text = typeof request === 'string' ? request : request.text
    const external = typeof request === 'string' ? undefined : request.signal
    if (text.trim().length === 0) throw new TtsError('invalid', 'TTS 合成沒有內容（空字串）')
    const cancelled = (): boolean => external?.aborted === true
    if (cancelled()) throw new TtsError('aborted', 'TTS 合成已取消（外部 signal 已中止）')

    // 輪到名額的同時可能剛好被 abortAll() 或外部 signal 中止（那一刻還沒登記 controller），所以再確認一次。
    const generationAtQueue = generation
    await acquire(external)
    if (generation !== generationAtQueue || cancelled()) {
      // 名額已經拿到了，先歸還再拋錯，否則 active 會一路漏下去、之後的請求全部卡住。
      active -= 1
      release()
      throw new TtsError('aborted', 'TTS 合成已中止（還沒送出）')
    }

    // 逾時控制器：到點就 abort；外部 signal 中止時一併傳播到同一個 controller。
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onExternalAbort = (): void => controller.abort()
    external?.addEventListener('abort', onExternalAbort, { once: true })
    inFlight.add(controller)

    const startedAt = Date.now()
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (config.apiKey !== null) headers.Authorization = `Bearer ${config.apiKey}`
      const response = await fetchImpl(`${config.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildSpeechBody(config, text)),
        signal: controller.signal
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const suffix = detail.length > 0 ? `：${detail.slice(0, 200)}` : ''
        throw new TtsError('http', `TTS 合成失敗（HTTP ${response.status}）${suffix}`, response.status)
      }

      const wav = await response.arrayBuffer()
      let durationMs: number
      try {
        durationMs = parseWav(wav).durationMs
      } catch (error) {
        throw new TtsError('invalid', `TTS 回應不是可播放的 wav：${errorMessage(error)}`)
      }

      return { wav, durationMs, elapsedMs: Date.now() - startedAt }
    } catch (error) {
      // 區分逾時／中止／連不上：逾時與中止都體現為 fetch 以 abort reject。
      if (timedOut) throw new TtsError('timeout', `TTS 合成逾時（${timeoutMs}ms），放棄這句`)
      if (error instanceof TtsError) throw error
      if (controller.signal.aborted) throw new TtsError('aborted', 'TTS 合成已中止')
      throw new TtsError('network', `無法完成 TTS 請求：${errorMessage(error)}`)
    } finally {
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
      inFlight.delete(controller)
      active -= 1
      release()
    }
  }

  async function warmup(): Promise<TtsWarmupResult> {
    const startedAt = Date.now()
    try {
      const result = await synthesize(WARMUP_TEXT)
      return {
        ok: true,
        detail: `預熱成功：拿到 ${result.durationMs}ms 的音訊（結果丟棄）`,
        elapsedMs: Date.now() - startedAt
      }
    } catch (error) {
      return { ok: false, detail: `預熱失敗：${errorMessage(error)}`, elapsedMs: Date.now() - startedAt }
    }
  }

  function abortAll(): void {
    // 先記世代：已經拿到名額、但還沒送出去的請求會在送出前自己作廢。
    generation += 1
    // 排隊中的：直接取消，不要之後又打出去。
    const queued = waiters.splice(0, waiters.length)
    for (const waiter of queued) waiter.cancel()
    // 在飛的：全部中止，各自的 synthesize 以 'aborted' 結案。
    for (const controller of [...inFlight]) controller.abort()
  }

  return { synthesize, warmup, abortAll }
}