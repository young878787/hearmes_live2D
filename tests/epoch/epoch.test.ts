import { describe, expect, it, vi } from 'vitest'
import { EpochGate } from '../../src/main/epoch'

describe('EpochGate', () => {
  it('初始 epoch 是 0，任何封包都不算目前輪次', () => {
    const gate = new EpochGate()
    expect(gate.epoch).toBe(0)
    expect(gate.isCurrent(-1)).toBe(false)
    expect(gate.isCurrent(1)).toBe(false)
  })

  it('beginTurn 逐輪進位，同一輪的封包才留得住', () => {
    const gate = new EpochGate()
    expect(gate.beginTurn()).toBe(1)
    expect(gate.isCurrent(1)).toBe(true)
    expect(gate.beginTurn()).toBe(2)
    expect(gate.isCurrent(1)).toBe(false)
    expect(gate.isCurrent(2)).toBe(true)
  })

  it('interrupt 進位並觸發 onInterrupt 一次', () => {
    const onInterrupt = vi.fn()
    const gate = new EpochGate({ onInterrupt })
    gate.beginTurn()
    expect(gate.interrupt()).toBe(2)
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onInterrupt).toHaveBeenCalledWith(2)
    expect(gate.isCurrent(1)).toBe(false)
  })

  it('interrupt 之後舊 epoch 的封包全部丟棄，包括遲到的', () => {
    const gate = new EpochGate()
    gate.beginTurn()
    gate.interrupt()
    expect(gate.filter(1, { text: '舊的' })).toBe(null)
    expect(gate.filter(0, { text: '更舊的' })).toBe(null)
    expect(gate.filter(2, { text: '新的' })).toEqual({ text: '新的' })
  })

  it('連續打斷不會退號', () => {
    const gate = new EpochGate()
    gate.beginTurn()
    gate.interrupt()
    gate.interrupt()
    gate.interrupt()
    expect(gate.epoch).toBe(4)
    expect(gate.isCurrent(4)).toBe(true)
    expect(gate.isCurrent(3)).toBe(false)
  })

  it('沒接 onInterrupt 也不會報錯', () => {
    const gate = new EpochGate()
    expect(() => gate.interrupt()).not.toThrow()
  })
})
