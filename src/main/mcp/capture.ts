/**
 * 截圖的實際取得方式（`local_capture_screen`）。
 *
 * Electron 45 的 `desktopCapturer` 只剩 `getSources()`，`capture()` 已被移除，Main 沒有直接截圖的 API。
 * 官方做法是讓網頁用 `navigator.mediaDevices.getDisplayMedia()` 擷取，所以這裡做三件事：
 *
 * 1. {@link enableDisplayMediaAutoGrant}：Main 自動核准來源（拿第一塊螢幕），畫面上不跳選擇器。
 *    深層的使用者同意由 MCP 工具的確認氣泡負責（`tools.ts` 的 `approval.confirm`），
 *    使用者按了「同意」才走到截圖，所以這裡不用再跳一次。
 * 2. {@link createCaptureBridge}：Main ↔ Renderer 的往返（發出請求、等回傳、逾時、丟棄遲到的結果）。
 * 3. Renderer 端把算繪結果畫進 canvas 轉成 PNG，見 `src/renderer/src/capture.ts`。
 *
 * **已知風險**：Chromium 的 `getDisplayMedia` 在某些情況下要求 user gesture，而 MCP 觸發時沒有。
 * 能不能用要等 R9 實測；失敗時工具會收到 Renderer 回來的錯誤訊息，不會讓程式掛掉。
 */

import { randomUUID } from 'node:crypto'
import { desktopCapturer, session } from 'electron'
import type { CaptureRequest, CaptureResult } from '@shared/ipc'
import type { Logger } from '@shared/log'

/** 等 Renderer 回傳截圖的期限：超過就放棄這次請求（Renderer 卡住時不要讓 MCP 一直等）。 */
export const CAPTURE_TIMEOUT_MS = 10_000

/** 自動核准顯示來源。要在建視窗之前呼叫。 */
export function enableDisplayMediaAutoGrant(): void {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'] })
      .then((sources) => {
        // 只給影像、不要系統音訊：截圖工具不需要聲音，少一條權限少一個麻煩。
        callback(sources.length > 0 ? { video: sources[0] } : null)
      })
      .catch(() => callback(null))
  })
}

export interface CapturedFrame {
  png: ArrayBuffer
  width: number
  height: number
}

export interface CaptureBridge {
  /** 請 Renderer 截一張圖；逾時或 Renderer 回報失敗時拋錯。 */
  requestPng(): Promise<CapturedFrame>
  /** Renderer 的回答。回傳 false 表示這個 requestId 已經不存在（逾時或重複回答）。 */
  resolve(result: CaptureResult): boolean
  /** 應用結束前把還在等的請求全部拒絕，避免 promise 一直吊著。 */
  dispose(): void
  /** 目前還在等待的請求數（測試與診斷用）。 */
  pending(): number
}

interface PendingCapture {
  resolve(frame: CapturedFrame): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface CaptureBridgeOptions {
  /** 把請求送出去（接線時是 `hub.send('app:capture', request)`）。 */
  send(request: CaptureRequest): void
  logger?: Logger
}

export function createCaptureBridge(options: CaptureBridgeOptions): CaptureBridge {
  const pending = new Map<string, PendingCapture>()

  function settle(requestId: string, done: () => void): void {
    const entry = pending.get(requestId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    pending.delete(requestId)
    done()
  }

  return {
    requestPng() {
      return new Promise<CapturedFrame>((resolve, reject) => {
        const requestId = randomUUID()
        const timer = setTimeout(() => {
          settle(requestId, () => reject(new Error('Renderer 沒有在期限內回傳截圖')))
          options.logger?.warn('截圖逾時', { requestId, timeoutMs: CAPTURE_TIMEOUT_MS })
        }, CAPTURE_TIMEOUT_MS)
        pending.set(requestId, { resolve, reject, timer })
        options.send({ requestId })
      })
    },

    resolve(result) {
      const entry = pending.get(result.requestId)
      if (entry === undefined) return false
      settle(result.requestId, () => {
        if (result.error !== null || result.png === null) {
          entry.reject(new Error(result.error ?? 'Renderer 沒有回傳圖片'))
          return
        }
        entry.resolve({ png: result.png, width: result.width, height: result.height })
      })
      return true
    },

    dispose() {
      const entries = [...pending.entries()]
      pending.clear()
      for (const [, entry] of entries) {
        clearTimeout(entry.timer)
        entry.reject(new Error('截圖已中止'))
      }
    },

    pending() {
      return pending.size
    }
  }
}