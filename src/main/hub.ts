/**
 * Main 的單一狀態中樞：持有視窗、目前模式與 run 狀態，並負責廣播給 Renderer。
 * 各模組（Hermes、語音、MCP）都透過 Hub 對外發事件，不直接抓 BrowserWindow。
 */

import { BrowserWindow } from 'electron'
import type { RendererEventMap, RendererEventName } from '@shared/ipc'
import type { AppMode, RunState } from '@shared/types'

export class Hub {
  private win: BrowserWindow | null = null
  private currentMode: AppMode = 'full'
  private currentRunState: RunState = 'idle'
  private pendingApprovals = new Set<string>()
  private modeListeners = new Set<(mode: AppMode) => void>()

  attach(win: BrowserWindow): void {
    this.win = win
    this.send('app:mode', this.currentMode)
    this.send('app:state', this.currentRunState)
  }

  send<K extends RendererEventName>(event: K, payload: RendererEventMap[K]): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(event, payload)
  }

  get mode(): AppMode {
    return this.currentMode
  }

  setMode(mode: AppMode): void {
    if (this.currentMode === mode) return
    this.currentMode = mode
    this.send('app:mode', mode)
    for (const listener of this.modeListeners) listener(mode)
  }

  /** 模式改變時callbacks；回傳取消註冊函式。托盤用它重建 radio 選單。 */
  onModeChange(listener: (mode: AppMode) => void): () => void {
    this.modeListeners.add(listener)
    return () => this.modeListeners.delete(listener)
  }

  get runState(): RunState {
    return this.currentRunState
  }

  setRunState(state: RunState): void {
    if (this.currentRunState === state) return
    this.currentRunState = state
    this.send('app:state', state)
  }

  /** 登記一個待確認動作；回傳 true 表示這個 id 存在。 */
  trackApproval(id: string): void {
    this.pendingApprovals.add(id)
  }

  /** 回答確認氣泡。回傳 false 表示 id 不存在或已回答過。 */
  resolveApproval(id: string): boolean {
    return this.pendingApprovals.delete(id)
  }

  /** 滑鼠穿透：透明區設 true，讓點擊落到下方的視窗（S2 的 alpha 命中測試）。 */
  setMousePassthrough(ignore: boolean): void {
    if (this.win && !this.win.isDestroyed()) this.win.setIgnoreMouseEvents(ignore, { forward: true })
  }

  /** 拖曳無框視窗。 */
  moveBy(dx: number, dy: number): void {
    if (!this.win || this.win.isDestroyed()) return
    const bounds = this.win.getBounds()
    this.win.setBounds({ ...bounds, x: Math.round(bounds.x + dx), y: Math.round(bounds.y + dy) })
  }
}
