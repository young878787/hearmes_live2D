/**
 * Hermes 對話 session：同一個 id 會沿用遠端的對話歷史，Hermes 才記得上一句（ADR 0011）。
 *
 * id 只放記憶體：閒置滿 `SESSION_IDLE_MS` 換新的，重開 App 自然也是新的。
 * 「使用」＝送一輪給 Hermes，開始（`acquire`）與結束（`touch`）都算。
 */

import { randomUUID } from 'node:crypto'
import { SESSION_IDLE_MS } from '@shared/constants'
import type { Logger } from '@shared/log'

export interface SessionManager {
  /** 開一輪之前呼叫：回傳要帶的 id；`renewed` 表示這是新的 session（沒有之前的歷史）。 */
  acquire(): { id: string; renewed: boolean }
  /** 一輪結束時呼叫，更新最後使用時間。 */
  touch(): void
}

export interface SessionManagerOptions {
  log: Logger
  /** 注入時鐘（測試用）。 */
  now?: () => number
}

export function createSessionManager(options: SessionManagerOptions): SessionManager {
  const now = options.now ?? (() => Date.now())
  let current: string | null = null
  let lastUsedAt = 0

  function renew(reason: 'startup' | 'idle'): string {
    const uuid = randomUUID()
    options.log.info('換新的對話 session', { reason, session: uuid.slice(0, 8) })
    return `desktop-pet-${uuid}`
  }

  return {
    acquire() {
      let renewed = true
      if (current === null) current = renew('startup')
      else if (now() - lastUsedAt >= SESSION_IDLE_MS) current = renew('idle')
      else renewed = false
      lastUsedAt = now()
      return { id: current, renewed }
    },

    touch() {
      lastUsedAt = now()
    }
  }
}
