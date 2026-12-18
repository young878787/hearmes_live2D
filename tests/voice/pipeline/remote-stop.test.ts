/** 作廢的那一輪一定要請遠端停，而且只請一次（包含還沒拿到 run id 就被打斷的）。 */

import { describe, expect, it } from 'vitest'
import { createRunsClient } from '../../../src/main/hermes/client'
import { createHarness, delta, flush } from './fakes'

/** `POST /v1/runs` 還沒回應的一輪。 */
async function starting() {
  const h = createHarness()
  let respond!: () => void
  h.hermes.startGate = new Promise((resolve) => (respond = resolve))
  void h.pipeline.sendText('查天氣', 'voice')
  await flush()
  return { ...h, respond }
}

describe('語音管線：請遠端停止', () => {
  it.each([
    ['打斷', (h: Awaited<ReturnType<typeof starting>>) => h.pipeline.interrupt()],
    ['停止鈕', (h: Awaited<ReturnType<typeof starting>>) => void h.pipeline.stop()]
  ])('H1 拿到 run id 前%s：回應到了才請遠端停，只請一次', async (_name, cut) => {
    const h = await starting()
    cut(h)
    await flush()
    expect(h.hermes.stopCalls).toEqual([])

    h.respond()
    await flush()
    expect(h.hermes.stopCalls).toEqual(['run-1'])
  })

  it('H1 拿到 run id 前被新的一輪取代：停舊的，不停新的', async () => {
    const h = await starting()
    void h.pipeline.sendText('換個話題')
    h.respond()
    await flush(20)
    expect(h.hermes.stopCalls).toEqual(['run-1'])
  })

  it('串流途中被新的一輪取代也請遠端停', async () => {
    const h = createHarness()
    void h.pipeline.sendText('第一輪')
    await flush()
    h.hermes.streams[0].push(delta('講到一半'))
    await flush()
    void h.pipeline.sendText('第二輪')
    await flush()
    expect(h.hermes.stopCalls).toEqual(['run-1'])
  })

  it('按停止後又開口：只請一次', async () => {
    const h = createHarness()
    void h.pipeline.sendText('第一輪')
    await flush()
    await h.pipeline.stop()
    h.pipeline.interrupt()
    expect(h.hermes.stopCalls).toEqual(['run-1'])
  })

  it('run 已經結束、只剩語音在播：打斷不必請遠端停', async () => {
    const h = createHarness()
    void h.pipeline.sendText('第一輪')
    await flush()
    h.hermes.streams[0].push(delta('講完了。'))
    h.hermes.streams[0].end()
    await flush(30)
    h.pipeline.interrupt()
    expect(h.hermes.stopCalls).toEqual([])
  })

  it('建立 run 的回應內容卡住時按停止：時限到就離開「停止中」', async () => {
    const hermes = createRunsClient(
      { baseUrl: 'http://hermes.test', apiKey: 'k' },
      {
        timeouts: { startMs: 30 },
        fetch: async (_url, init) => {
          const stuck = (): Promise<never> =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
            })
          return { status: 202, ok: true, json: stuck, text: stuck, body: null }
        }
      }
    )
    const h = createHarness({ hermes })
    const turn = h.pipeline.sendText('查天氣')
    await flush()
    await h.pipeline.stop()
    expect(h.sink.states.at(-1)).toBe('stopping')

    await turn
    expect(h.sink.states.at(-1)).toBe('error')
  })
})
