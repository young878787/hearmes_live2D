import { describe, expect, it } from 'vitest'
import { TTS_MAX_CONCURRENCY } from '@shared/constants'
import type { TtsConfig } from '@shared/env-schema'
import {
  TTS_MODEL,
  TtsError,
  buildSpeechBody,
  createTtsClient,
  type TtsFetchLike
} from '../../src/main/tts/client'
import { errorResponse, hangingFetch, recordingFetch, wavResponse } from './fakes'

const CONFIG: TtsConfig = {
  baseUrl: 'http://10.8.0.9:8088',
  apiKey: 'tts-key',
  voice: 'rushia',
  styleCaption: '明るく親しみやすい、快活な話し方。'
}

const NO_KEY_CONFIG: TtsConfig = { ...CONFIG, apiKey: null }

/** 等所有微任務跑完（確認請求已經送出去，而不是還在佇列裡）。 */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/** 取出預期的 `TtsError`；沒有拋錯就讓測試失敗。 */
async function catchTtsError(promise: Promise<unknown>): Promise<TtsError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(TtsError)
    return error as TtsError
  }
  throw new Error('應該要拋出 TtsError，但是沒有')
}

/** 從攔下的請求裡取回 sent body。 */
function sentBody(init: { body?: string }): Record<string, unknown> {
  return JSON.parse(init.body ?? '{}') as Record<string, unknown>
}

describe('buildSpeechBody', () => {
  it('照 voice-tags §10 的官方範例組 body（巢狀 irodori、關閉切句）', () => {
    expect(buildSpeechBody(CONFIG, '[soft]おはよう。')).toEqual({
      model: TTS_MODEL,
      voice: 'rushia',
      response_format: 'wav',
      input: '[soft]おはよう。',
      irodori: {
        style_caption: '明るく親しみやすい、快活な話し方。',
        chunking_enabled: false
      }
    })
  })
})

describe('createTtsClient：請求格式', () => {
  it('POST 到 /v1/audio/speech，帶 Bearer 與 JSON 標頭', async () => {
    const fake = recordingFetch(() => wavResponse(24_000))
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    await client.synthesize('はい。')

    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0].url).toBe('http://10.8.0.9:8088/v1/audio/speech')
    expect(fake.requests[0].init.method).toBe('POST')
    expect(fake.requests[0].init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tts-key'
    })
    expect(sentBody(fake.requests[0].init)).toMatchObject({
      model: 'irodori-tts',
      voice: 'rushia',
      response_format: 'wav',
      input: 'はい。'
    })
  })

  it('TTS_API_KEY 沒設定時不送 Authorization', async () => {
    const fake = recordingFetch(() => wavResponse())
    const client = createTtsClient(NO_KEY_CONFIG, { fetchImpl: fake.fetchImpl })

    await client.synthesize('はい。')

    expect(fake.requests[0].init.headers?.Authorization).toBeUndefined()
  })
})

describe('createTtsClient：成功與失敗', () => {
  it('成功：回傳 wav、音長與耗時', async () => {
    const fake = recordingFetch(() => wavResponse(24_000))
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const result = await client.synthesize('[soft]おはよう。')

    // 24000 bytes ÷ byteRate 48000 ＝ 0.5 秒。
    expect(result.durationMs).toBe(500)
    expect(result.wav.byteLength).toBeGreaterThan(0)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('也接受物件形式的請求（epoch／seq 只是給呼叫端記 log）', async () => {
    const fake = recordingFetch(() => wavResponse())
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const result = await client.synthesize({ text: 'はい。', epoch: 3, seq: 7 })

    expect(result.durationMs).toBe(1_000)
    expect(sentBody(fake.requests[0].init).input).toBe('はい。')
  })

  it('非 2xx：拋 kind "http" 並帶狀態碼', async () => {
    const fake = recordingFetch(() => errorResponse(500, 'model loading'))
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const error = await catchTtsError(client.synthesize('はい。'))

    expect(error.kind).toBe('http')
    expect(error.status).toBe(500)
    expect(error.message).toContain('500')
    expect(error.message).toContain('model loading')
  })

  it('200 但內容不是 wav：拋 kind "invalid"', async () => {
    const bytes = new TextEncoder().encode('not a wav')
    const fake = recordingFetch(() => ({
      ok: true,
      status: 200,
      text: async () => '',
      arrayBuffer: async () => bytes.buffer as ArrayBuffer
    }))
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const error = await catchTtsError(client.synthesize('はい。'))

    expect(error.kind).toBe('invalid')
    expect(error.message).toContain('wav')
  })

  it('空字串不送請求，直接拋 kind "invalid"', async () => {
    const fake = recordingFetch(() => wavResponse())
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const error = await catchTtsError(client.synthesize('   '))

    expect(error.kind).toBe('invalid')
    expect(fake.requests).toHaveLength(0)
  })

  it('連不上伺服器：拋 kind "network"', async () => {
    const failing: TtsFetchLike = async () => {
      throw new TypeError('fetch failed')
    }
    const client = createTtsClient(CONFIG, { fetchImpl: failing })

    const error = await catchTtsError(client.synthesize('はい。'))

    expect(error.kind).toBe('network')
    expect(error.message).toContain('fetch failed')
  })

  it('超過逾時：拋 kind "timeout"', async () => {
    const client = createTtsClient(CONFIG, { fetchImpl: hangingFetch(), timeoutMs: 5 })

    const error = await catchTtsError(client.synthesize('はい。'))

    expect(error.kind).toBe('timeout')
    expect(error.message).toContain('5ms')
  })

  it('外部 signal 已中止：立刻拋 kind "aborted"，不送請求', async () => {
    const fake = recordingFetch(() => wavResponse())
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })
    const controller = new AbortController()
    controller.abort()

    const error = await catchTtsError(client.synthesize({ text: 'はい。', signal: controller.signal }))

    expect(error.kind).toBe('aborted')
    expect(fake.requests).toHaveLength(0)
  })
})

describe('createTtsClient：並行上限', () => {
  it(`同時在飛的請求不超過 ${TTS_MAX_CONCURRENCY} 個`, async () => {
    const fake = recordingFetch(() => wavResponse(), { delayMs: 10 })
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const results = await Promise.all(
      ['一。', '二。', '三。', '四。', '五。'].map((text) => client.synthesize(text))
    )

    expect(results).toHaveLength(5)
    expect(fake.requests).toHaveLength(5)
    expect(fake.peakInFlight).toBe(TTS_MAX_CONCURRENCY)
  })

  it('名額騰出來之後排隊的請求才送出去', async () => {
    const fake = recordingFetch((_request, index) => wavResponse(index === 0 ? 48_000 : 24_000), {
      delayMs: 5
    })
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl, maxConcurrency: 1 })

    const first = client.synthesize('一。')
    const second = client.synthesize('二。')
    await Promise.all([first, second])

    expect(fake.peakInFlight).toBe(1)
    // 第二個請求要等第一個結束才送出（請求順序就是送出的順序）。
    expect(fake.requests.map((request) => sentBody(request.init).input)).toEqual(['一。', '二。'])
  })
})

describe('createTtsClient：abortAll', () => {
  it('排隊中的請求直接取消、在飛的請求一併中止', async () => {
    const fake = hangingFetch()
    const client = createTtsClient(CONFIG, { fetchImpl: fake, maxConcurrency: 1 })

    const first = client.synthesize('一。')
    await tick() // 確認第一個已經送出去（佔住唯一的名額）。
    const second = client.synthesize('二。')

    client.abortAll()

    expect((await catchTtsError(second)).kind).toBe('aborted')
    expect((await catchTtsError(first)).kind).toBe('aborted')
  })

  it('拿到名額但還沒送出去的請求也一併取消（不會打出去、名額也還得回來）', async () => {
    const fake = recordingFetch(() => wavResponse(), { delayMs: 5 })
    // 只給一個名額：如果取消時漏還名額，最後一個請求就會永遠卡住。
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl, maxConcurrency: 1 })

    const first = client.synthesize('一。')
    client.abortAll()

    expect((await catchTtsError(first)).kind).toBe('aborted')
    expect(fake.requests).toHaveLength(0)

    const after = await client.synthesize('二。')
    expect(after.durationMs).toBe(1_000)
  })

  it('abortAll 不會把名額卡住：之後的請求照常送出', async () => {
    const fake = recordingFetch(() => wavResponse(24_000), { delayMs: 5 })
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl, maxConcurrency: 1 })

    const first = client.synthesize('一。')
    const second = client.synthesize('二。')
    await tick()
    client.abortAll()

    await expect(first).rejects.toBeInstanceOf(TtsError)
    await expect(second).rejects.toBeInstanceOf(TtsError)

    const result = await client.synthesize('三。')
    expect(result.durationMs).toBe(500)
  })

  it('外部 signal 在排隊期間中止：退出隊列，不送出去', async () => {
    const fake = hangingFetch()
    const client = createTtsClient(CONFIG, { fetchImpl: fake, maxConcurrency: 1 })
    const controller = new AbortController()

    const first = client.synthesize('一。')
    await tick()
    const second = client.synthesize({ text: '二。', signal: controller.signal })

    controller.abort()

    expect((await catchTtsError(second)).kind).toBe('aborted')
    client.abortAll()
    await expect(first).rejects.toBeInstanceOf(TtsError)
  })

  it('剛拿到名額、外部 signal 就中止：不送出去，名額還回來', async () => {
    const texts: unknown[] = []
    const client = createTtsClient(CONFIG, {
      maxConcurrency: 1,
      fetchImpl: async (_url, init) => {
        texts.push(sentBody(init).input)
        return wavResponse(24_000)
      }
    })
    const controller = new AbortController()

    // 第一句一結束就中止：這時第二句已經輪到名額，但還沒送出請求。
    const first = client.synthesize('一。').then(() => controller.abort())
    const second = client.synthesize({ text: '二。', signal: controller.signal })

    expect((await catchTtsError(second)).kind).toBe('aborted')
    await first
    await client.synthesize('三。')
    expect(texts).toEqual(['一。', '三。'])
  })
})

describe('createTtsClient：預熱', () => {
  it('warmup 送一句極短合成、結果丟棄，回傳 ok', async () => {
    const fake = recordingFetch(() => wavResponse(24_000))
    const client = createTtsClient(CONFIG, { fetchImpl: fake.fetchImpl })

    const result = await client.warmup()

    expect(result.ok).toBe(true)
    expect(result.detail).toContain('預熱成功')
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(fake.requests).toHaveLength(1)
    // 預熱句要極短：幾個字以內，不能拖到首音延遲。
    const warmupInput = String(sentBody(fake.requests[0].init).input)
    expect(warmupInput.length).toBeGreaterThan(0)
    expect(warmupInput.length).toBeLessThanOrEqual(5)
  })

  it('warmup 失敗不拋錯，回傳 ok: false 與原因', async () => {
    const failing: TtsFetchLike = async () => {
      throw new TypeError('fetch failed')
    }
    const client = createTtsClient(CONFIG, { fetchImpl: failing })

    const result = await client.warmup()

    expect(result.ok).toBe(false)
    expect(result.detail).toContain('預熱失敗')
    expect(result.detail).toContain('fetch failed')
  })
})