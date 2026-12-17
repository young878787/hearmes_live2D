/**
 * MCP 工具需要使用者放行時的確認流程（總體計畫 §4「權限確認互動」）：
 * 先暫停、把確認請求丟給 UI，等同意／拒絕／逾時再繼續。
 *
 * UI 的接線（hub 廣播確認氣泡、IPC 回應）全部由外部注入，這裡不 import electron、也不 import hub，
 * 所以可以離線測試（含逾時）。
 */

import { randomUUID } from 'node:crypto'
import { APPROVAL_TIMEOUT_MS } from '@shared/constants'
import type { ApprovalRequest } from '@shared/ipc'

/** 確認請求：沿用 shared 的 UI 契約（id、title、detail），補一個逾時毫秒。 */
export type ApprovalPrompt = Omit<ApprovalRequest, 'source'> & { timeoutMs: number }

/** 確認結果。`timeout` 與 `denied` 在工具層都算沒放行。 */
export type ApprovalDecision = 'approved' | 'denied' | 'timeout'

/** 把確認請求丟給 UI；Main 的實作會接 `hub.send('app:approval', { ...prompt, source: 'mcp' })`。 */
export type ApprovalDispatcher = (prompt: ApprovalPrompt) => void

export type TimerHandle = ReturnType<typeof setTimeout>

/** 預設逾時：沒回答就當拒絕；和確認氣泡在畫面上停留的時間相同。 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = APPROVAL_TIMEOUT_MS

export interface ApprovalGateOptions {
  dispatch: ApprovalDispatcher
  /** 預設逾時毫秒，見 `DEFAULT_APPROVAL_TIMEOUT_MS`。 */
  timeoutMs?: number
  /** 產生確認 id；預設用 `crypto.randomUUID()`。 */
  createId?: () => string
  /** 排定逾時計時器；測試可注入假的。 */
  setTimer?: (ms: number, callback: () => void) => TimerHandle
  /** 取消計時器；測試可注入假的。 */
  clearTimer?: (handle: TimerHandle) => void
}

export interface ApprovalGate {
  /** 送出一個確認請求並等結果；不會拋錯，拒絕與逾時都有各自的結果值。 */
  confirm(input: { title: string; detail: string; timeoutMs?: number }): Promise<ApprovalDecision>
  /** UI 回答某個確認請求；回傳 false 表示 id 不存在或已經回答過。 */
  resolve(id: string, approved: boolean): boolean
  /** server 停止時把還在等的請求全部當拒絕，避免工具卡住。 */
  cancelAll(): void
  /** 目前還在等的確認數（UI 與測試用）。 */
  pending(): number
}

interface PendingApproval {
  settle: (decision: ApprovalDecision) => void
  timer: TimerHandle
}

export function createApprovalGate(options: ApprovalGateOptions): ApprovalGate {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const createId = options.createId ?? ((): string => randomUUID())
  const setTimer = options.setTimer ?? ((ms: number, callback: () => void): TimerHandle => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle: TimerHandle): void => clearTimeout(handle))
  const pending = new Map<string, PendingApproval>()

  function settle(id: string, decision: ApprovalDecision): boolean {
    const entry = pending.get(id)
    if (entry === undefined) return false
    pending.delete(id)
    clearTimer(entry.timer)
    entry.settle(decision)
    return true
  }

  function confirm(input: { title: string; detail: string; timeoutMs?: number }): Promise<ApprovalDecision> {
    const id = createId()
    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimer(timeoutMs, () => {
        settle(id, 'timeout')
      })
      pending.set(id, { settle: resolve, timer })
      options.dispatch({ id, title: input.title, detail: input.detail, timeoutMs })
    })
  }

  return {
    confirm,
    resolve(id, approved) {
      return settle(id, approved ? 'approved' : 'denied')
    },
    cancelAll() {
      // settle 會改 map，先複製一份再逐一結算。
      for (const id of [...pending.keys()]) settle(id, 'denied')
    },
    pending: () => pending.size
  }
}