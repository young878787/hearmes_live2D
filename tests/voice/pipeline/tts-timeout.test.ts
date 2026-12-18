/** 一句 TTS 逾時後，這一輪後面的句子不再合成、直接顯示泡泡；下一輪恢復。用真的 TTS client 測排隊。 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TtsConfig } from '../../../src/shared/env-schema'
import { createTtsClient, type TtsFetchLikeInit, type TtsFetchLikeResponse } from '../../../src/main/tts/client'
import { buildWav } from '../../tts/fakes'
import { createHarness, delta, flush, sentences, type HarnessOptions } from './fakes'

const TIMEOUT_MS = 1_000
const CONFIG: TtsConfig = { baseUrl: 'http://tts.test', apiKey: null, voice: 'v', styleCaption: 's' }
const EIGHT = ['一。', '二。', '三。', '四。', '五。', '六。', '七。', '八。']

/** 永遠不回應，只有被中止時才失敗（真的 fetch 也是這樣）。 */
function stuck(init: TtsFetchLikeInit): Promise<TtsFetchLikeResponse> {
  return new Promise((_resolve, reject) => {
    if (init.signal?.aborted === true) reject(new Error('AbortError'))
    init.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
  })
}

async function spoken(): Promise<TtsFetchLikeResponse> {
  return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buildWav() }
}

async function failed(): Promise<TtsFetchLikeResponse> {
  return { ok: false, status: 500, text: async () => 'boom', arrayBuffer: async () => new ArrayBuffer(0) }
}

/** `respond` 依第幾個請求決定 TTS 怎麼回；`inputs` 是實際送出的句子。 */
function setup(
  respond: (index: number, init: TtsFetchLikeInit) => Promise<TtsFetchLikeResponse>,
  translate?: HarnessOptions['translate']
) {
  const inputs: string[] = []
  const tts = createTtsClient(CONFIG, {
    timeoutMs: TIMEOUT_MS,
    fetchImpl: (_url, init) => {
      inputs.push((JSON.parse(init.body ?? '{}') as { input: string }).input)
      return respond(inputs.length - 1, init)
    }
  })
  return { ...createHarness({ tts, translate }), inputs }
}

async function say(h: ReturnType<typeof setup>, turn: number, lines: string[]): Promise<void> {
  void h.pipeline.sendText(`第 ${turn + 1} 輪`)
  await flush()
  for (const line of lines) h.hermes.streams[turn].push(delta(line))
  h.hermes.streams[turn].end()
  await flush(60)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('語音管線：TTS 逾時', () => {
  it('TTS 全部卡住、8 句：所有泡泡在 2 倍逾時內依序出現，排隊中的不再送出', async () => {
    const h = setup((_index, init) => stuck(init))
    await say(h, 0, EIGHT)
    expect(sentences(h.sink)).toEqual([])

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 2 - 1)
    expect(sentences(h.sink).map((item) => item.text)).toEqual(EIGHT)
    expect(sentences(h.sink).every((item) => item.wav === null && item.fallback)).toBe(true)
    expect(h.inputs).toHaveLength(2)
  })

  it('翻譯完成的順序相反、前面的句子排在後面：一樣在 2 倍逾時內全部出現', async () => {
    const h = setup(
      (_index, init) => stuck(init),
      async (zh) => {
        // 第 8 句最先翻好，第 1 句最後。
        await new Promise((resolve) => setTimeout(resolve, EIGHT.length - EIGHT.indexOf(zh)))
        return { ja: zh, emotion: null, elapsedMs: 1 }
      }
    )
    await say(h, 0, EIGHT)
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 2 - 1)
    expect(sentences(h.sink).map((item) => item.text)).toEqual(EIGHT)
  })

  it('逾時之後才到的句子：不合成，馬上顯示泡泡', async () => {
    const h = setup((_index, init) => stuck(init))
    void h.pipeline.sendText('第 1 輪')
    await flush()
    h.hermes.streams[0].push(delta('一。'))
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    h.hermes.streams[0].push(delta('二。'))
    await flush(60)
    expect(sentences(h.sink).map((item) => item.text)).toEqual(['一。', '二。'])
    expect(h.inputs).toHaveLength(1)
  })

  it('下一輪會重新合成', async () => {
    const h = setup((index, init) => (index === 0 ? stuck(init) : spoken()))
    await say(h, 0, ['一。'])
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(sentences(h.sink).at(-1)).toMatchObject({ text: '一。', wav: null })

    await say(h, 1, ['二。'])
    expect(sentences(h.sink).at(-1)).toMatchObject({ text: '二。', durationMs: 1_000, fallback: false })
  })

  it('HTTP 錯誤不觸發：下一句照常合成', async () => {
    const h = setup((index) => (index === 0 ? failed() : spoken()))
    await say(h, 0, ['一。', '二。', '三。'])
    expect(sentences(h.sink).map((item) => item.fallback)).toEqual([true, false, false])
    expect(h.inputs).toHaveLength(3)
  })

  it('被打斷不觸發：下一輪照常合成', async () => {
    const h = setup((index, init) => (index < 2 ? stuck(init) : spoken()))
    await say(h, 0, ['一。', '二。', '三。'])
    h.pipeline.interrupt()
    await flush(60)
    expect(sentences(h.sink)).toEqual([])

    await say(h, 1, ['四。'])
    expect(sentences(h.sink).at(-1)).toMatchObject({ text: '四。', fallback: false })
  })

  it('已經合成好、在等前面那句的：照樣出聲', async () => {
    const h = setup((index, init) => (index === 0 ? stuck(init) : spoken()))
    await say(h, 0, ['一。', '二。', '三。'])
    expect(sentences(h.sink)).toEqual([])
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(sentences(h.sink).map((item) => item.wav !== null)).toEqual([false, true, true])
  })
})
