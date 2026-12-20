import { describe, expect, it } from 'vitest'
import { isTerminalRunEvent, parseRunsEvent } from '../../src/main/hermes/events'

/** Hermes 實際送的幀：事件名稱在 JSON 的 `event` 裡。 */
function frame(payload: Record<string, unknown>): string {
  return JSON.stringify(payload)
}

describe('parseRunsEvent', () => {
  it('message.delta：文字在 delta 欄位', () => {
    const event = parseRunsEvent(
      frame({ event: 'message.delta', run_id: 'run_1', timestamp: 1.5, seq: 0, delta: '你好，' })
    )
    expect(event).toMatchObject({ type: 'message.delta', text: '你好，', runId: 'run_1', seq: 0, timestamp: 1.5 })
    if (event?.type !== 'message.delta') return
    // raw 保留原始 payload，R3 要看實際內容。
    expect(event.raw.delta).toBe('你好，')
    expect(event.raw.event).toBe('message.delta')
  })

  it('tool.started：tool 與 preview', () => {
    const event = parseRunsEvent(
      frame({ event: 'tool.started', run_id: 'run_1', tool: 'terminal', preview: '{"command":"ls"}', tool_call_id: 'c1' })
    )
    expect(event).toMatchObject({
      type: 'tool.started',
      tool: 'terminal',
      preview: '{"command":"ls"}',
      toolCallId: 'c1'
    })
  })

  it('tool.completed：error 是布林，duration 換算成秒', () => {
    const event = parseRunsEvent(
      frame({
        event: 'tool.completed',
        run_id: 'run_1',
        tool: 'terminal',
        duration: 1.234,
        error: true,
        preview: 'BLOCKED: 需要確認'
      })
    )
    expect(event).toMatchObject({
      type: 'tool.completed',
      tool: 'terminal',
      durationSeconds: 1.234,
      error: true,
      preview: 'BLOCKED: 需要確認',
      toolCallId: null
    })
    if (event?.type !== 'tool.completed') return
    expect(event.raw.duration).toBe(1.234)
  })

  it('tool.completed 沒有 error 欄位時是 false', () => {
    const event = parseRunsEvent(frame({ event: 'tool.completed', run_id: 'run_1', tool: 'web', duration: 0.5 }))
    expect(event).toMatchObject({ type: 'tool.completed', error: false })
  })

  it('run.completed：帶 completed／partial／interrupted', () => {
    const event = parseRunsEvent(frame({ event: 'run.completed', run_id: 'run_1', completed: true, partial: false }))
    expect(event).toMatchObject({ type: 'run.completed', completed: true, partial: false, interrupted: false, error: null })
  })

  it('run.failed：error 是文字', () => {
    const event = parseRunsEvent(
      frame({ event: 'run.failed', run_id: 'run_1', completed: false, error: 'model timeout' })
    )
    expect(event).toMatchObject({ type: 'run.failed', completed: false, error: 'model timeout' })
  })

  it('run.cancelled／run.interrupted 也是終止事件', () => {
    expect(parseRunsEvent(frame({ event: 'run.cancelled', run_id: 'r', interrupted: true }))).toMatchObject({
      type: 'run.cancelled'
    })
    expect(parseRunsEvent(frame({ event: 'run.interrupted', run_id: 'r', error: 'x' }))).toMatchObject({
      type: 'run.interrupted'
    })
  })

  it('approval.request：request_id 與可回答的選項', () => {
    const event = parseRunsEvent(
      frame({
        event: 'approval.request',
        run_id: 'run_1',
        request_id: 'p1',
        command: 'rm -rf /tmp/x',
        description: '要刪除檔案',
        choices: ['once', 'deny']
      })
    )
    expect(event).toMatchObject({
      type: 'approval.request',
      requestId: 'p1',
      executionGeneration: null,
      title: 'rm -rf /tmp/x',
      detail: '要刪除檔案',
      choices: ['once', 'deny']
    })
  })

  it('approval.request：/v1/runs 用 prompt_id 帶 id，並附 execution_generation', () => {
    const event = parseRunsEvent(
      frame({
        event: 'approval.request',
        run_id: 'run_1',
        kind: 'approval',
        prompt_id: 'p1',
        execution_generation: 3,
        command: 'execute_code',
        description: '要執行程式碼',
        choices: ['once', 'deny', 'session', 'always']
      })
    )
    expect(event).toMatchObject({
      type: 'approval.request',
      requestId: 'p1',
      executionGeneration: 3,
      title: 'execute_code',
      detail: '要執行程式碼'
    })
  })

  it('approval.request 沒有 command 時用 tool 當標題', () => {
    const event = parseRunsEvent(frame({ event: 'approval.request', run_id: 'r', tool: 'write_file' }))
    expect(event).toMatchObject({ type: 'approval.request', title: 'write_file', choices: [] })
  })

  it('message.interim：already_streamed 轉成 alreadyStreamed', () => {
    const event = parseRunsEvent(frame({ event: 'message.interim', run_id: 'r', text: '旁白', already_streamed: true }))
    expect(event).toMatchObject({ type: 'message.interim', text: '旁白', alreadyStreamed: true })
  })

  it('沒見過的事件包成 OtherRunsEvent，raw 保留全部', () => {
    const event = parseRunsEvent(frame({ event: 'subagent.start', run_id: 'r', goal: '查資料', seq: 3 }))
    expect(event).toMatchObject({ type: 'subagent.start', seq: 3 })
    if (event?.type !== 'subagent.start') return
    expect(event.raw.goal).toBe('查資料')
  })

  it('不是事件的東西回傳 null', () => {
    expect(parseRunsEvent('')).toBe(null)
    expect(parseRunsEvent('[DONE]')).toBe(null)
    expect(parseRunsEvent('不是 JSON')).toBe(null)
    expect(parseRunsEvent('[1,2]')).toBe(null)
    expect(parseRunsEvent('"字串"')).toBe(null)
    expect(parseRunsEvent(frame({ run_id: 'r', delta: '沒有 event 欄位' }))).toBe(null)
  })

  it('缺 run_id／seq／timestamp 時是 null，不是 undefined', () => {
    const event = parseRunsEvent(frame({ event: 'message.delta', delta: 'x' }))
    expect(event).toMatchObject({ type: 'message.delta', runId: null, seq: null, timestamp: null })
  })
})

describe('isTerminalRunEvent', () => {
  it('四個終止名稱', () => {
    for (const name of ['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted']) {
      expect(isTerminalRunEvent(name), name).toBe(true)
    }
  })

  it('其他名稱不是終止', () => {
    expect(isTerminalRunEvent('message.delta')).toBe(false)
    expect(isTerminalRunEvent('tool.completed')).toBe(false)
    expect(isTerminalRunEvent('run.doing')).toBe(false)
  })
})
