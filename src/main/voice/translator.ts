/**
 * 翻譯器 client（計畫 §1.4.1）：中文句 → 日文＋語音標籤，走 OpenAI 相容 chat completions。
 * 在 Main Process 執行（紅線：Renderer 不打網路）；不 import electron。
 *
 * - `POST {TRANSLATE_BASE_URL}/chat/completions`，`Authorization: Bearer <key>`（key 為 null 時不送這個 header）。
 * - body：`{ model, messages, temperature: 0.6, max_tokens: 200, reasoning_effort: 'none', stream: false }`。
 * - messages：第 1 則 system 是 prompts/zh-to-ja-voice.md 全文（固定不變，方便 prefix cache）；
 *   第 2 則 user 依 §1.4.1 模板（情緒提示／前文最多 3 句「中文 → 日文」／本句）。
 * - 逾時用 TRANSLATE_TIMEOUT_MS，逾時就放棄這句（拋錯，由管線退回「只顯示泡泡」）。
 * - `fetch` 與 system prompt 都可注入，測試不打真實網路、不讀檔。
 */

import { TRANSLATE_CONTEXT_SENTENCES, TRANSLATE_TIMEOUT_MS } from '@shared/constants'
import type { TranslateConfig } from '@shared/env-schema'
import type { Logger } from '@shared/log'
import type { TranslateResult } from '@shared/types'
import { sanitizeJa } from './sanitize'
import { correctTags } from './tags'

/** chat completions 的一則訊息。 */
export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/** chat completions 請求 body。 */
export interface ChatCompletionRequestBody {
  model: string
  messages: ChatMessage[]
  temperature: number
  max_tokens: number
  /**
   * 關掉推理：推理模型會先把 `max_tokens` 花在 `reasoning_content`，
   * 200 的額度用完時 `content` 變成 null（實機驗證時翻譯 100% 失敗就是這樣）。
   * 用 OpenAI 相容的標準欄位而不是 vLLM 專有的 `chat_template_kwargs`；
   * 換到不認得 `'none'` 的端點時會回 400，由既有的失敗退回處理。
   */
  reasoning_effort: 'none'
  stream: boolean
}

/** 翻譯時帶進 user 訊息的上下文（§1.4.1 模板）。 */
export interface TranslateContext {
  /** 情緒提示（preprocessZh 取出的句首標籤），null／空字串時寫「無」。 */
  emotion: string | null
  /** 前文句（已翻譯的「中文 → 日文」），只取最後 TRANSLATE_CONTEXT_SENTENCES 句。 */
  previous: ReadonlyArray<{ zh: string; ja: string }>
}

/** 可注入的 fetch 最小介面（測試用一般物件冒充 Response，不必構造真 Response）。 */
export interface FetchLikeInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export interface FetchLikeResponse {
  ok: boolean
  status: number
  text(): Promise<string>
  json(): Promise<unknown>
}

export type FetchLike = (url: string, init: FetchLikeInit) => Promise<FetchLikeResponse>

export interface TranslatorOptions {
  /** prompts/zh-to-ja-voice.md 全文（由呼叫端讀檔注入；固定不變，方便 prefix cache）。 */
  systemPrompt: string
  /** 注入用 fetch；預設全域 fetch。測試必須注入，不得打真實網路。 */
  fetchImpl?: FetchLike
  /** 逾時毫秒；預設 TRANSLATE_TIMEOUT_MS（8 秒）。 */
  timeoutMs?: number
  /** 記輸出被 `max_tokens` 截斷的警告。 */
  log?: Logger
}

export interface Translator {
  /**
   * 翻譯一句：回傳 `TranslateResult`（ja 已通過 sanitizeJa＋correctTags）。
   * 逾時、HTTP 錯誤、空回應、輸出沒有假名時拋錯，這句不出聲（計畫 §1.4 失敗退回）。
   */
  translate(sentence: string, context: TranslateContext, signal?: AbortSignal): Promise<TranslateResult>
}

/** 組成 messages：system＝提示詞全文，user＝§1.4.1 模板。 */
export function buildTranslateMessages(
  systemPrompt: string,
  sentence: string,
  context: TranslateContext
): ChatMessage[] {
  const emotion = context.emotion !== null && context.emotion.trim().length > 0 ? context.emotion.trim() : '無'
  const previous = context.previous.slice(-TRANSLATE_CONTEXT_SENTENCES)
  const previousLines =
    previous.length === 0 ? '無' : previous.map((item) => `${item.zh} → ${item.ja}`).join('\n')
  const user = ['情緒提示：' + emotion, '前文（只供語氣連貫，不要翻譯）：', previousLines, '本句：', sentence].join('\n')
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: user }
  ]
}

/** 組成請求 body（參數固定：temperature 0.6、max_tokens 200、關推理、不串流，見 §1.7 手段 6）。 */
export function buildTranslateBody(model: string, messages: ChatMessage[]): ChatCompletionRequestBody {
  return { model, messages, temperature: 0.6, max_tokens: 200, reasoning_effort: 'none', stream: false }
}

/** 從 chat completions 回應取內容；沒有內容就拋錯（空回應視同失敗）。 */
export function extractCompletionContent(data: unknown): string {
  const choices = (data as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices
  const content = choices?.[0]?.message?.content
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('翻譯回應沒有內容')
  }
  return content
}

/** 輸出撞到 `max_tokens` 被截斷：這句後半段不會有聲音。 */
function isTruncated(data: unknown): boolean {
  const choices = (data as { choices?: Array<{ finish_reason?: unknown }> } | null)?.choices
  return choices?.[0]?.finish_reason === 'length'
}

/**
 * 建立翻譯器。config 來自 `.env` 的 TRANSLATE_*（@shared/env-schema 的 TranslateConfig）。
 */
export function createTranslator(config: TranslateConfig, options: TranslatorOptions): Translator {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const timeoutMs = options.timeoutMs ?? TRANSLATE_TIMEOUT_MS

  async function translate(
    sentence: string,
    context: TranslateContext,
    signal?: AbortSignal
  ): Promise<TranslateResult> {
    if (signal?.aborted === true) throw new Error('翻譯已取消（外部 signal 已中止）')
    const startedAt = Date.now()

    const messages = buildTranslateMessages(options.systemPrompt, sentence, context)
    const body = buildTranslateBody(config.model, messages)

    // 逾時控制器：到點就 abort，fetch 會以 abort 原因 reject；外掛 signal 中止時一併傳播。
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error(`翻譯逾時（${timeoutMs}ms），放棄這句`))
    }, timeoutMs)
    const onExternalAbort = (): void => {
      controller.abort(signal?.reason)
    }
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (config.apiKey !== null) headers.Authorization = `Bearer ${config.apiKey}`
      const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const suffix = detail.length > 0 ? `：${detail.slice(0, 200)}` : ''
        throw new Error(`翻譯請求失敗（HTTP ${response.status}）${suffix}`)
      }
      const data = await response.json()
      const raw = extractCompletionContent(data)
      if (isTruncated(data)) {
        options.log?.warn('翻譯輸出被截斷', { zhChars: sentence.length, jaChars: raw.length })
      }

      // 後處理：先 sanitizeJa（沒有假名就失敗），再標籤校正。
      const sanitized = sanitizeJa(raw)
      if (!sanitized.ok) throw new Error(`翻譯輸出被拒絕：${sanitized.reason}`)
      const corrected = correctTags(sanitized.ja)

      return {
        ja: corrected.ja,
        emotion: context.emotion !== null && context.emotion.trim().length > 0 ? context.emotion.trim() : null,
        elapsedMs: Date.now() - startedAt
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  return { translate }
}
