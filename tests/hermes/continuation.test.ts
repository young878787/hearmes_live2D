import { describe, expect, it } from 'vitest'
import { applyCarry, completeTool, startTool, type ToolTrace } from '../../src/main/hermes/continuation'
import type { ToolCompletedEvent, ToolStartedEvent } from '../../src/main/hermes/events'

const base = { runId: 'run-1', seq: null, timestamp: null, raw: {} }

function started(tool: string, toolCallId: string | null): ToolStartedEvent {
  return { ...base, type: 'tool.started', tool, preview: '', toolCallId }
}

function completed(tool: string, toolCallId: string | null, error = false): ToolCompletedEvent {
  return { ...base, type: 'tool.completed', tool, preview: null, durationSeconds: 1, error, toolCallId }
}

describe('工具狀態', () => {
  it('同名工具跑兩次：依 call id 對到正確的那一次', () => {
    const tools: ToolTrace[] = []
    startTool(tools, started('search', 'a'))
    startTool(tools, started('search', 'b'))
    completeTool(tools, completed('search', 'a', true))
    expect(tools.map((item) => item.status)).toEqual(['failed', 'running'])
  })

  it('沒有 call id：用同名、還在跑的最後一個', () => {
    const tools: ToolTrace[] = []
    startTool(tools, started('search', null))
    startTool(tools, started('open', null))
    completeTool(tools, completed('search', null))
    completeTool(tools, completed('unknown', null))
    expect(tools.map((item) => item.status)).toEqual(['done', 'running'])
  })
})

describe('applyCarry', () => {
  it('沒有要帶的東西：文字照舊、沒有說明', () => {
    expect(applyCarry('你好', 'voice', null)).toEqual({
      text: '你好',
      tools: [],
      heard: null,
      instructions: undefined
    })
  })

  it('失敗的工具標成失敗；參數預覽的換行收成一行', () => {
    const carry = {
      priorText: '前段',
      tools: [{ tool: 'mail', preview: 'to=a\n  subject=b', callId: null, status: 'failed' as const }],
      heard: null
    }
    const result = applyCarry('後段', 'voice', carry)
    expect(result.instructions).toContain('已完成（失敗）：mail（to=a subject=b）')
    expect(applyCarry('後段', 'text', carry)).toMatchObject({ text: '後段', tools: [], instructions: undefined })
  })
})
