/** 工具前的半句先送出；打斷原因與播放問題記 log。 */

import { describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../../src/shared/log'
import { createHarness, delta, flush, pick, sentences } from './fakes'

function recorder() {
  const info = vi.fn()
  const warn = vi.fn()
  const log: Logger = { info, warn, error: vi.fn() }
  return { log, info, warn }
}

describe('語音管線：工具開始前的半句', () => {
  it('E2 半句後接 tool.started：立刻送翻譯，泡泡換行', async () => {
    const translate = vi.fn((zh: string) => ({ ja: zh, emotion: null, elapsedMs: 1 }))
    const { pipeline, hermes, sink } = createHarness({ translate })
    void pipeline.sendText('查天氣')
    await flush()
    hermes.streams[0].push(delta('我查一下'))
    await flush(30)
    expect(translate).not.toHaveBeenCalled()

    hermes.streams[0].push({
      type: 'tool.started',
      runId: 'run-1',
      seq: null,
      timestamp: null,
      raw: {},
      tool: 'weather',
      preview: '',
      toolCallId: null
    })
    await flush(30)
    expect(translate.mock.calls[0][0]).toBe('我查一下')
    expect(sentences(sink)[0].text).toBe('我查一下\n')
  })
})

describe('語音管線：打斷與播放的 log', () => {
  async function speaking() {
    const voice = recorder()
    const playback = recorder()
    const clock = { at: 1000 }
    const h = createHarness({ voiceLog: voice.log, playbackLog: playback.log, now: () => clock.at })
    void h.pipeline.sendText('說個故事', 'voice')
    await flush()
    h.hermes.streams[0].push(delta('第一句。第二句。'))
    h.hermes.streams[0].end()
    await flush(60)
    const { epoch } = pick(h.sink, 'chat:user')[0]
    h.pipeline.reportPlayback({ epoch, seq: 0, startedAtMs: clock.at, queueMs: 0 })
    return { ...h, voice, playback, clock, epoch }
  }

  it.each([
    ['開口', (h: Awaited<ReturnType<typeof speaking>>) => h.pipeline.interrupt()],
    ['停止鈕', (h: Awaited<ReturnType<typeof speaking>>) => void h.pipeline.stop()],
    ['新的一輪', (h: Awaited<ReturnType<typeof speaking>>) => void h.pipeline.sendText('換個話題')]
  ])('記下打斷原因：%s，不記內容', async (reason, cut) => {
    const h = await speaking()
    cut(h)
    expect(h.voice.info).toHaveBeenCalledTimes(1)
    expect(h.voice.info.mock.calls[0][1]).toMatchObject({ reason, heard: 1, sentences: 2 })
    expect(JSON.stringify(h.voice.info.mock.calls)).not.toContain('第一句')
  })

  it('整段播完才開口：不算打斷，不記', async () => {
    const h = await speaking()
    h.pipeline.reportPlayback({ epoch: h.epoch, seq: 1, startedAtMs: h.clock.at, queueMs: 0 })
    h.clock.at += 100
    h.pipeline.interrupt()
    expect(h.voice.info).not.toHaveBeenCalled()
  })

  it('播放失敗與卡住記 WARN；最後一句播放失敗後視為整段播完', async () => {
    const h = await speaking()
    h.pipeline.reportPlaybackFailure({ epoch: h.epoch, seq: 0, kind: 'stall', message: '' })
    h.pipeline.reportPlaybackFailure({ epoch: h.epoch, seq: 1, kind: 'error', message: '解碼失敗' })
    expect(h.playback.warn.mock.calls.map((call) => (call[1] as { seq: number }).seq)).toEqual([0, 1])

    h.clock.at += 60_000
    void h.pipeline.sendText('再說一個', 'voice')
    await flush()
    expect(h.hermes.runs[1].options.instructions).toBeUndefined()
  })
})
