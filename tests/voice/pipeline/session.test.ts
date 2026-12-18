/** 語音管線沿用 Hermes session（同一段對話接得上上一句）。 */

import { describe, expect, it } from 'vitest'
import { SESSION_IDLE_MS } from '../../../src/shared/constants'
import { createHarness, delta, flush } from './fakes'

describe('語音管線：沿用 Hermes session', () => {
  it('連續兩輪帶同一個 sessionId', async () => {
    const { pipeline, hermes } = createHarness()
    void pipeline.sendText('第一輪')
    await flush()
    hermes.streams[0].end()
    await flush()
    void pipeline.sendText('第二輪')
    await flush()

    const ids = hermes.runs.map((run) => run.options.sessionId)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toMatch(/^desktop-pet-/)
    expect(ids[1]).toBe(ids[0])
  })

  it('一輪跑很久才結束：閒置時間從結束起算', async () => {
    const clock = { at: 0 }
    const { pipeline, hermes } = createHarness({ now: () => clock.at })
    void pipeline.sendText('跑很久')
    await flush()
    clock.at += SESSION_IDLE_MS - 1
    hermes.streams[0].push(delta('好了。'))
    hermes.streams[0].end()
    await flush(30)

    clock.at += SESSION_IDLE_MS - 1
    void pipeline.sendText('還記得嗎')
    await flush()
    expect(hermes.runs[1].options.sessionId).toBe(hermes.runs[0].options.sessionId)
    hermes.streams[1].end()
    await flush(30)

    clock.at += SESSION_IDLE_MS
    void pipeline.sendText('隔天')
    await flush()
    expect(hermes.runs[2].options.sessionId).not.toBe(hermes.runs[0].options.sessionId)
  })
})
