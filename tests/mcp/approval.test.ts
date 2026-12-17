import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createApprovalGate,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  type ApprovalPrompt
} from '../../src/main/mcp/approval'

afterEach(() => {
  vi.useRealTimers()
})

/** 收集 dispatch 丟出来的確认請求，并用固定的 id 产生器方便断言。 */
function setup(options: { timeoutMs?: number } = {}) {
  const prompts: ApprovalPrompt[] = []
  const gate = createApprovalGate({
    dispatch: (prompt) => {
      prompts.push(prompt)
    },
    createId: () => `id-${prompts.length}`,
    ...options
  })
  return { gate, prompts }
}

describe('createApprovalGate', () => {
  it('丟給 UI 的確认請求帶 id、title、detail 與逾時毫秒', async () => {
    const { gate, prompts } = setup()
    const pending = gate.confirm({ title: '要截圖嗎？', detail: '遠端要求截圖' })
    expect(prompts).toEqual([
      { id: 'id-0', title: '要截圖嗎？', detail: '遠端要求截圖', timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS }
    ])
    expect(gate.pending()).toBe(1)
    gate.resolve('id-0', true)
    expect(await pending).toBe('approved')
    expect(gate.pending()).toBe(0)
  })

  it('使用者同意 → approved', async () => {
    const { gate } = setup()
    const pending = gate.confirm({ title: 't', detail: 'd' })
    gate.resolve('id-0', true)
    expect(await pending).toBe('approved')
  })

  it('使用者拒絕 → denied', async () => {
    const { gate } = setup()
    const pending = gate.confirm({ title: 't', detail: 'd' })
    gate.resolve('id-0', false)
    expect(await pending).toBe('denied')
  })

  it('沒有回答、逾時 → timeout', async () => {
    vi.useFakeTimers()
    const { gate } = setup({ timeoutMs: 5000 })
    const pending = gate.confirm({ title: 't', detail: 'd' })
    await vi.advanceTimersByTimeAsync(4999)
    expect(gate.pending()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe('timeout')
    expect(gate.pending()).toBe(0)
  })

  it('單次可以覆盖預設逾時', async () => {
    vi.useFakeTimers()
    const { gate } = setup({ timeoutMs: 60_000 })
    const pending = gate.confirm({ title: 't', detail: 'd', timeoutMs: 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await pending).toBe('timeout')
  })

  it('回答過或亂數 id 都回 false，重複回答不會改结果', async () => {
    const { gate } = setup()
    const pending = gate.confirm({ title: 't', detail: 'd' })
    gate.resolve('id-0', false)
    expect(await pending).toBe('denied')
    expect(gate.resolve('id-0', true)).toBe(false)
    expect(gate.resolve('不存在的 id', true)).toBe(false)
  })

  it('cancelAll 把還在等的請求全部当拒絕', async () => {
    const { gate } = setup()
    const first = gate.confirm({ title: 'a', detail: 'd' })
    const second = gate.confirm({ title: 'b', detail: 'd' })
    expect(gate.pending()).toBe(2)
    gate.cancelAll()
    expect(await first).toBe('denied')
    expect(await second).toBe('denied')
    expect(gate.pending()).toBe(0)
  })

  it('UI 在 dispatch 里直接回答也来得及（不會漏掉结果）', async () => {
    const gate = createApprovalGate({
      dispatch: (prompt) => {
        gate.resolve(prompt.id, true)
      },
      createId: () => 'sync-id'
    })
    expect(await gate.confirm({ title: 't', detail: 'd' })).toBe('approved')
    expect(gate.pending()).toBe(0)
  })

  it('逾時后使用者才回答，不會影響已结算的請求', async () => {
    vi.useFakeTimers()
    const { gate } = setup({ timeoutMs: 100 })
    const pending = gate.confirm({ title: 't', detail: 'd' })
    await vi.advanceTimersByTimeAsync(100)
    expect(await pending).toBe('timeout')
    expect(gate.resolve('id-0', true)).toBe(false)
  })
})