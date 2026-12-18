import { describe, expect, it, vi } from 'vitest'
import { createSessionManager } from '../../src/main/hermes/session'
import { SESSION_IDLE_MS } from '../../src/shared/constants'
import type { Logger } from '../../src/shared/log'

const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

function harness() {
  const clock = { at: 0 }
  const info = vi.fn()
  const log: Logger = { info, warn: vi.fn(), error: vi.fn() }
  return { clock, info, session: createSessionManager({ log, now: () => clock.at }) }
}

describe('createSessionManager', () => {
  it('閒置門檻是 6 小時', () => {
    expect(SESSION_IDLE_MS).toBe(6 * HOUR)
  })

  it('連續使用沿用同一個 id', () => {
    const { session } = harness()
    const first = session.acquire()
    expect(first.id).toMatch(/^desktop-pet-[0-9a-f-]{36}$/)
    expect(session.acquire()).toEqual({ id: first.id, renewed: false })
  })

  it('距上次使用 5 小時 59 分沿用，滿 6 小時換新', () => {
    const { session, clock } = harness()
    const first = session.acquire()

    clock.at += 5 * HOUR + 59 * MINUTE
    expect(session.acquire().id).toBe(first.id)

    clock.at += 6 * HOUR
    const next = session.acquire()
    expect(next.id).not.toBe(first.id)
    expect(next.renewed).toBe(true)
  })

  it('touch() 更新使用時間：6 小時從結束起算', () => {
    const { session, clock } = harness()
    const first = session.acquire()
    clock.at += 2 * HOUR
    session.touch()
    clock.at += 5 * HOUR
    expect(session.acquire().id).toBe(first.id)
  })

  it('重開 App（重新建立）就是新的 id', () => {
    expect(harness().session.acquire().id).not.toBe(harness().session.acquire().id)
  })

  it('換新時記 log：有原因，id 只記前 8 碼', () => {
    const { session, clock, info } = harness()
    const first = session.acquire()
    clock.at += 6 * HOUR
    session.acquire()

    expect(info.mock.calls.map((call) => (call[1] as { reason: string }).reason)).toEqual(['startup', 'idle'])
    const uuid = first.id.replace('desktop-pet-', '')
    expect(info.mock.calls[0][1]).toEqual({ reason: 'startup', session: uuid.slice(0, 8) })
  })
})
