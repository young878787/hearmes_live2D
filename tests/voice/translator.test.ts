import { describe, expect, it, vi } from 'vitest'
import type { TranslateConfig } from '@shared/env-schema'
import {
  buildTranslateBody,
  buildTranslateMessages,
  createTranslator,
  extractCompletionContent,
  type FetchLike,
  type FetchLikeInit,
  type FetchLikeResponse
} from '../../src/main/voice/translator'

const CONFIG: TranslateConfig = {
  baseUrl: 'http://10.8.0.2:8000/v1',
  apiKey: 'secret-key',
  model: 'qwen-translate'
}

const SYSTEM_PROMPT = 'SYSTEM PROMPT 全文'

/** 攔截請求內容的 fetch mock。 */
interface CapturedRequest {
  url: string
  init: FetchLikeInit
}

function capturingFetch(respond: (request: CapturedRequest) => FetchLikeResponse): {
  fetchImpl: FetchLike
  requests: CapturedRequest[]
} {
  const requests: CapturedRequest[] = []
  const fetchImpl: FetchLike = async (url, init) => {
    const request = { url, init }
    requests.push(request)
    return respond(request)
  }
  return { fetchImpl, requests }
}

function okResponse(content: string): FetchLikeResponse {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    json: async () => ({ choices: [{ message: { content } }] })
  }
}

describe('buildTranslateMessages', () => {
  it('第一則 system 是提示詞全文，第二則 user 依 §1.4.1 模板', () => {
    const messages = buildTranslateMessages(SYSTEM_PROMPT, '你好呀。', { emotion: null, previous: [] })
    expect(messages).toHaveLength(2)
    expect(messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT })
    expect(messages[1].role).toBe('user')
    expect(messages[1].content).toBe('情緒提示：無\n前文（只供語氣連貫，不要翻譯）：\n無\n本句：\n你好呀。')
  })

  it('情緒提示與前文照模板填入', () => {
    const messages = buildTranslateMessages(SYSTEM_PROMPT, '本句內容', {
      emotion: 'happy',
      previous: [
        { zh: '第一句', ja: '[calm]一文' },
        { zh: '第二句', ja: '[calm]二文' }
      ]
    })
    expect(messages[1].content).toBe(
      '情緒提示：happy\n前文（只供語氣連貫，不要翻譯）：\n第一句 → [calm]一文\n第二句 → [calm]二文\n本句：\n本句內容'
    )
  })

  it('前文超過 3 句時只帶最後 3 句', () => {
    const previous = [1, 2, 3, 4, 5].map((n) => ({ zh: `句${n}`, ja: `ja${n}` }))
    const messages = buildTranslateMessages(SYSTEM_PROMPT, '本句', { emotion: null, previous })
    const user = messages[1].content
    expect(user).toContain('句3 → ja3\n句4 → ja4\n句5 → ja5\n本句：')
    expect(user).not.toContain('句1')
    expect(user).not.toContain('句2')
  })
})

describe('buildTranslateBody', () => {
  it('參數固定：temperature 0.6、max_tokens 200、關推理、不串流', () => {
    const messages = buildTranslateMessages(SYSTEM_PROMPT, '本句', { emotion: null, previous: [] })
    expect(buildTranslateBody('model-x', messages)).toEqual({
      model: 'model-x',
      messages,
      temperature: 0.6,
      max_tokens: 200,
      reasoning_effort: 'none',
      stream: false
    })
  })
})

describe('extractCompletionContent', () => {
  it('取 choices[0].message.content', () => {
    expect(extractCompletionContent({ choices: [{ message: { content: 'こんにちは' } }] })).toBe('こんにちは')
  })

  it('空內容、缺欄位、非字串都拋錯', () => {
    expect(() => extractCompletionContent({})).toThrow('沒有內容')
    expect(() => extractCompletionContent({ choices: [] })).toThrow('沒有內容')
    expect(() => extractCompletionContent({ choices: [{ message: { content: '  ' } }] })).toThrow('沒有內容')
    expect(() => extractCompletionContent({ choices: [{ message: { content: null } }] })).toThrow('沒有內容')
  })
})

describe('createTranslator：輸出被截斷', () => {
  it('finish_reason 是 length 時記 WARN（只記字數），其他不記', async () => {
    const warn = vi.fn()
    const log = { info: vi.fn(), warn, error: vi.fn() }
    for (const finishReason of ['length', 'stop']) {
      const translator = createTranslator(CONFIG, {
        systemPrompt: SYSTEM_PROMPT,
        log,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ finish_reason: finishReason, message: { content: '[calm]こんにちは' } }] }),
          text: async () => ''
        })
      })
      await translator.translate('你好。', { emotion: null, previous: [] })
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('你好')
  })
})

describe('createTranslator：請求格式', () => {
  it('URL、Bearer、body 都符合 §1.4.1', async () => {
    const { fetchImpl, requests } = capturingFetch(() => okResponse('[cheerful, animated]やあ！'))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    const result = await translator.translate('你好呀。', { emotion: 'happy', previous: [] })

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('http://10.8.0.2:8000/v1/chat/completions')
    expect(requests[0].init.method).toBe('POST')
    expect(requests[0].init.headers?.['Content-Type']).toBe('application/json')
    expect(requests[0].init.headers?.Authorization).toBe('Bearer secret-key')

    const body = JSON.parse(requests[0].init.body ?? '{}') as {
      model: string
      messages: Array<{ role: string; content: string }>
      temperature: number
      max_tokens: number
      reasoning_effort: string
      stream: boolean
    }
    expect(body.model).toBe('qwen-translate')
    expect(body.temperature).toBe(0.6)
    expect(body.max_tokens).toBe(200)
    expect(body.reasoning_effort).toBe('none')
    expect(body.stream).toBe(false)
    expect(body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT })
    expect(body.messages[1].content).toContain('情緒提示：happy')

    expect(result.ja).toBe('[cheerful, animated]やあ！')
    expect(result.emotion).toBe('happy')
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('apiKey 是 null 時不送 Authorization header', async () => {
    const { fetchImpl, requests } = capturingFetch(() => okResponse('[calm]こんにちは'))
    const translator = createTranslator({ ...CONFIG, apiKey: null }, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    await translator.translate('你好。', { emotion: null, previous: [] })
    expect(requests[0].init.headers?.Authorization).toBeUndefined()
  })

  it('baseUrl 結尾斜線由 env-schema 處理，此處照樣組路徑', async () => {
    const { fetchImpl, requests } = capturingFetch(() => okResponse('[calm]こんにちは'))
    const translator = createTranslator(
      { ...CONFIG, baseUrl: 'https://api.openai.com/v1' },
      { systemPrompt: SYSTEM_PROMPT, fetchImpl }
    )
    await translator.translate('你好。', { emotion: null, previous: [] })
    expect(requests[0].url).toBe('https://api.openai.com/v1/chat/completions')
  })
})

describe('createTranslator：失敗處理', () => {
  it('逾時就放棄這句', async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        })
      })
    const translator = createTranslator(CONFIG, {
      systemPrompt: SYSTEM_PROMPT,
      fetchImpl: hangingFetch,
      timeoutMs: 20
    })
    await expect(translator.translate('你好。', { emotion: null, previous: [] })).rejects.toThrow('逾時')
  })

  it('非 200 回應拋錯並附狀態碼', async () => {
    const { fetchImpl } = capturingFetch(() => ({
      ok: false,
      status: 401,
      text: async () => 'invalid api key',
      json: async () => ({})
    }))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    await expect(translator.translate('你好。', { emotion: null, previous: [] })).rejects.toThrow('HTTP 401')
  })

  it('空回應拋錯', async () => {
    const { fetchImpl } = capturingFetch(() => ({
      ok: true,
      status: 200,
      text: async () => '{}',
      json: async () => ({})
    }))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    await expect(translator.translate('你好。', { emotion: null, previous: [] })).rejects.toThrow('沒有內容')
  })

  it('輸出沒有假名（原樣回傳中文）時拒絕', async () => {
    const { fetchImpl } = capturingFetch(() => okResponse('你好，今天過得還好嗎？'))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    await expect(translator.translate('你好。', { emotion: null, previous: [] })).rejects.toThrow('被拒絕')
  })

  it('外部 signal 已中止時直接拋錯、不打請求', async () => {
    const { fetchImpl, requests } = capturingFetch(() => okResponse('[calm]こんにちは'))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    const controller = new AbortController()
    controller.abort()
    await expect(
      translator.translate('你好。', { emotion: null, previous: [] }, controller.signal)
    ).rejects.toThrow('取消')
    expect(requests).toHaveLength(0)
  })
})

describe('createTranslator：後處理串接', () => {
  it('sanitize＋correctTags：去前綴、全形轉半形、小寫、補句首標籤', async () => {
    const { fetchImpl } = capturingFetch(() => okResponse('ja: ［cheerful］やあ！'))
    const translator = createTranslator(CONFIG, { systemPrompt: SYSTEM_PROMPT, fetchImpl })
    const result = await translator.translate('你好呀。', { emotion: null, previous: [] })
    expect(result.ja).toBe('[cheerful]やあ！')
    expect(result.emotion).toBe(null)
  })
})
