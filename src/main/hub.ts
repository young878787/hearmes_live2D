/**
 * Main 的單一狀態中樞：持有視窗、目前模式與 run 狀態，並負責廣播給 Renderer。
 * 各模組（Hermes、語音、MCP）都透過 Hub 對外發事件，不直接抓 BrowserWindow。
 */

import { BrowserWindow, Menu, app, type MenuItemConstructorOptions } from 'electron'
import { MODE_LABELS, MODE_ORDER } from '@shared/constants'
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

  /**
   * 原生選單：托盤的右鍵選單與角色的右鍵選單共用同一份（總體計畫 §2.3 的四種模式）。
   * 每次呼叫都重建，radio 的勾選才對得上目前的模式。
   */
  buildMenu(): Menu {
    const template: MenuItemConstructorOptions[] = [
      ...MODE_ORDER.map((mode) => ({
        label: MODE_LABELS[mode],
        type: 'radio' as const,
        checked: this.currentMode === mode,
        click: () => this.setMode(mode)
      })),
      { type: 'separator' as const },
      {
        label: this.win?.isVisible() ? '隱藏角色' : '顯示角色',
        click: () => (this.win?.isVisible() ? this.win.hide() : this.win?.show())
      },
      { type: 'separator' as const },
      { label: '結束', click: () => app.quit() }
    ]
    return Menu.buildFromTemplate(template)
  }

  /** 在游標位置彈出原生選單（Renderer 的右鍵）。 */
  showMenu(): void {
    if (!this.win || this.win.isDestroyed()) return
    this.buildMenu().popup({ window: this.win })
  }
}
