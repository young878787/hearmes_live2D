/** 接話：還沒出聲就接著講會併回前段；講到一半被打斷，下一輪說明使用者聽到哪。 */

import { describe, expect, it } from 'vitest'
import { SESSION_IDLE_MS } from '../../../src/shared/constants'
import type { RunsEvent } from '../../../src/main/hermes/events'
import { createHarness, delta, flush, pick } from './fakes'

const base = { runId: 'run-1', seq: null, timestamp: null, raw: {} }

function toolStarted(tool: string, preview: string, toolCallId: string | null): RunsEvent {
  return { ...base, type: 'tool.started', tool, preview, toolCallId }
}

function toolCompleted(tool: string, error: boolean, toolCallId: string | null): RunsEvent {
  return { ...base, type: 'tool.completed', tool, preview: null, durationSeconds: 1, error, toolCallId }
}

function setup(options: Parameters<typeof createHarness>[0] = {}) {
  const clock = { at: 1000 }
  const h = createHarness({ now: () => clock.at, ...options })
  /** 第 n 輪目前的 epoch（由 chat:user 得知）。 */
  const epoch = (): number => pick(h.sink, 'chat:user').at(-1)!.epoch
  return {
    ...h,
    clock,
    /** Renderer 回報第 seq 句開始播放。 */
    play: (seq: number) =>
      h.pipeline.reportPlayback({ epoch: epoch(), seq, startedAtMs: clock.at, queueMs: 0 }),
    run: (index: number) => h.hermes.runs[index],
    instructions: (index: number) => h.hermes.runs[index].options.instructions
  }
}

describe('接話：還沒出聲就接著講', () => {
  it('C1、C4 併成前段＋後段，說明前段沒聽到回覆、視為同一要求；沒跑工具就不提工具', async () => {
    const h = setup()
    void h.pipeline.sendText('幫我查明天的天氣', 'voice')
    await flush()
    h.pipeline.interrupt()
    void h.pipeline.sendText('台北的', 'voice')
    await flush()

    expect(h.run(1).text).toBe('幫我查明天的天氣台北的')
    expect(h.instructions(1)).toContain('「幫我查明天的天氣」')
    expect(h.instructions(1)).toContain('沒有聽到')
    expect(h.instructions(1)).toContain('同一個要求')
    expect(h.instructions(1)).not.toContain('工具')
    expect(pick(h.sink, 'chat:user').at(-1)?.text).toBe('幫我查明天的天氣台北的')
  })

  it('沒有先打斷、直接被下一段語音取代也一樣；可以連續累積', async () => {
    const h = setup()
    void h.pipeline.sendText('第一段', 'voice')
    await flush()
    void h.pipeline.sendText('第二段', 'voice')
    await flush()
    void h.pipeline.sendText('ok', 'voice')
    await flush()
    expect(h.run(2).text).toBe('第一段第二段 ok')
  })

  it('過場音、已送出但還沒開始播的句子都不算出聲', async () => {
    const h = setup()
    void h.pipeline.sendText('前段', 'voice')
    await flush()
    h.hermes.streams[0].push(delta('好的。'))
    await flush(30)
    expect(pick(h.sink, 'chat:sentence')).toHaveLength(1)
    h.pipeline.interrupt()
    void h.pipeline.sendText('後段', 'voice')
    await flush()
    expect(h.run(1).text).toBe('前段後段')
  })

  it('C3 列出已完成與結果不明的工具，附參數預覽', async () => {
    const h = setup()
    void h.pipeline.sendText('建立行事曆', 'voice')
    await flush()
    const stream = h.hermes.streams[0]
    stream.push(toolStarted('calendar_create', 'title=開會', 'a'))
    stream.push(toolStarted('web_search', 'query=天氣', 'b'))
    stream.push(toolCompleted('calendar_create', false, 'a'))
    await flush(30)
    h.pipeline.interrupt()
    void h.pipeline.sendText('下午三點', 'voice')
    await flush()

    expect(h.run(1).text).toBe('建立行事曆下午三點')
    expect(h.instructions(1)).toMatch(/已完成（成功）：calendar_create（title=開會）/)
    expect(h.instructions(1)).toMatch(/已開始、結果不明：web_search（query=天氣）/)
  })
})

describe('接話：不併前段的情況', () => {
  it('C2 已出聲才打斷：只送新的文字', async () => {
    const h = setup()
    void h.pipeline.sendText('前段', 'voice')
    await flush()
    h.hermes.streams[0].push(delta('好的。'))
    await flush(30)
    h.play(0)
    h.pipeline.interrupt()
    void h.pipeline.sendText('後段', 'voice')
    await flush()
    expect(h.run(1).text).toBe('後段')
  })

  it('C2 打字不併（前後任一段是打字都一樣）', async () => {
    for (const [first, second] of [
      ['voice', 'text'],
      ['text', 'voice']
    ] as const) {
      const h = setup()
      void h.pipeline.sendText('前段', first)
      await flush()
      void h.pipeline.sendText('後段', second)
      await flush()
      expect(h.run(1).text).toBe('後段')
      expect(h.instructions(1)).toBeUndefined()
    }
  })

  it('C2 按過停止的那一輪不併', async () => {
    const h = setup()
    void h.pipeline.sendText('前段', 'voice')
    await flush()
    await h.pipeline.stop()
    void h.pipeline.sendText('後段', 'voice')
    await flush()
    expect(h.run(1).text).toBe('後段')
    expect(h.instructions(1)).toBeUndefined()
  })

  it('翻譯失敗、只顯示文字也算已出聲', async () => {
    const h = setup({ translate: () => Promise.reject(new Error('壞了')) })
    void h.pipeline.sendText('前段', 'voice')
    await flush()
    h.hermes.streams[0].push(delta('好的。'))
    await flush(30)
    h.pipeline.interrupt()
    void h.pipeline.sendText('後段', 'voice')
    await flush()
    expect(h.run(1).text).toBe('後段')
    expect(h.instructions(1)).toContain('畫面上')
  })

  it('隔太久換了新 session：前一段對話的說明不帶過去', async () => {
    const h = setup()
    void h.pipeline.sendText('前段', 'voice')
    await flush()
    h.pipeline.interrupt()
    h.clock.at += SESSION_IDLE_MS
    void h.pipeline.sendText('後段', 'voice')
    await flush()
    expect(h.run(1).text).toBe('後段')
    expect(h.instructions(1)).toBeUndefined()
  })
})

describe('講到一半被打斷：告知聽到哪', () => {
  /** 回覆四句，播到第 3 句（每句 100ms）。 */
  async function playThree() {
    const h = setup()
    void h.pipeline.sendText('說個故事', 'voice')
    await flush()
    h.hermes.streams[0].push(delta('第一句。第二句。第三句。第四句。'))
    h.hermes.streams[0].end()
    await flush(60)
    expect(pick(h.sink, 'chat:sentence')).toHaveLength(4)
    for (const seq of [0, 1, 2]) {
      h.play(seq)
      h.clock.at += 50
    }
    return h
  }

  it.each(['voice', 'text'] as const)('C5 下一輪（%s）列出聽到的 3 句，第 3 句可能沒聽完', async (source) => {
    const h = await playThree()
    h.pipeline.interrupt()
    void h.pipeline.sendText('繼續', source)
    await flush()

    expect(h.run(1).text).toBe('繼續')
    const note = h.instructions(1) ?? ''
    expect(note).toContain('第一句。')
    expect(note).toContain('第二句。')
    expect(note).toMatch(/第三句。（可能沒聽完）/)
    expect(note).not.toContain('第四句')
  })

  it('C6 只帶一次', async () => {
    const h = await playThree()
    h.pipeline.interrupt()
    void h.pipeline.sendText('繼續', 'voice')
    await flush()
    h.hermes.streams[1].push(delta('好。'))
    h.hermes.streams[1].end()
    await flush(30)
    h.play(0)
    h.clock.at += 100
    void h.pipeline.sendText('謝謝', 'voice')
    await flush()
    expect(h.run(2).text).toBe('謝謝')
    expect(h.instructions(2)).toBeUndefined()
  })

  it('C6 整段播完才開口：不算打斷', async () => {
    const h = await playThree()
    h.play(3)
    h.clock.at += 100
    h.pipeline.interrupt()
    void h.pipeline.sendText('再說一個', 'voice')
    await flush()
    expect(h.instructions(1)).toBeUndefined()
  })

  it('最後一句還沒播完就開口：算打斷', async () => {
    const h = await playThree()
    h.play(3)
    h.clock.at += 99
    h.pipeline.interrupt()
    void h.pipeline.sendText('等一下', 'voice')
    await flush()
    expect(h.instructions(1)).toMatch(/第四句。（可能沒聽完）/)
  })

  it('按停止鈕也會說明，而且以按下的時間為準', async () => {
    const h = await playThree()
    await h.pipeline.stop()
    h.clock.at += 60_000
    void h.pipeline.sendText('繼續', 'text')
    await flush()
    expect(h.instructions(1)).toMatch(/第三句。（可能沒聽完）/)
  })

  it('說明還沒送達（下一輪沒出聲又被接話）就往後帶', async () => {
    const h = await playThree()
    h.pipeline.interrupt()
    void h.pipeline.sendText('繼續', 'voice')
    await flush()
    h.pipeline.interrupt()
    void h.pipeline.sendText('說快一點', 'voice')
    await flush()
    expect(h.run(2).text).toBe('繼續說快一點')
    expect(h.instructions(2)).toContain('第三句。（可能沒聽完）')
    expect(h.instructions(2)).toContain('「繼續」')
  })
})
