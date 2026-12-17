/**
 * IPC 註冊：Renderer 能叫的東西全部在這裡，參數一律驗證（Renderer 不是可信任來源）。
 * Hermes 串流（S3）與語音、MCP 的服務由 `IpcServices` 注入；還沒接上的通道會回明確錯誤。
 */

import { BrowserWindow, ipcMain } from 'electron'
import type { AppConfig } from '@shared/env-schema'
import { createLogger } from '@shared/log'
import type { AppMode } from '@shared/types'
import { CUBISM_CORE_PATH, toAssetUrl, toModelAssetUrl } from './assets'
import type { Hub } from './hub'
import { buildAppMenu } from './menu'

const log = createLogger('ipc')

export interface IpcServices {
  /** 送出文字訊息給 Hermes（S3 實作）。 */
  sendText(text: string): Promise<void>
  /** 中斷目前這輪（S3／S7 實作）。 */
  stop(): Promise<void>
}

const MODES: AppMode[] = ['full', 'visual', 'voice', 'muted']

function asMode(value: unknown): AppMode {
  if (typeof value === 'string' && (MODES as string[]).includes(value)) return value as AppMode
  throw new Error(`app:set-mode 的模式不合法：${String(value)}`)
}

function asText(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new Error('必須是字串')
  if (value.length > max) throw new Error(`長度超過上限 ${max}`)
  return value
}

function asNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('必須是有限數字')
  return value
}

export function registerIpc(hub: Hub, config: AppConfig, services: Partial<IpcServices> = {}): void {
  ipcMain.handle('app:get-mode', () => hub.mode)

  ipcMain.handle('app:set-mode', (_event, mode: unknown) => {
    hub.setMode(asMode(mode))
  })

  ipcMain.handle('app:get-live2d-assets', () => ({
    cubismCoreUrl: toAssetUrl('vendor', CUBISM_CORE_PATH),
    modelUrl: toModelAssetUrl(config.live2dModelPath)
  }))

  ipcMain.handle('app:show-menu', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    buildAppMenu(hub, win).popup({ window: win })
  })

  ipcMain.handle('app:set-passthrough', (_event, ignore: unknown) => {
    hub.setMousePassthrough(ignore === true)
  })

  ipcMain.handle('app:drag', (_event, moveX: unknown, moveY: unknown) => {
    hub.moveBy(asNumber(moveX), asNumber(moveY))
  })

  ipcMain.handle('app:send-text', async (_event, text: unknown) => {
    const value = asText(text, 4000)
    if (!services.sendText) throw new Error('Hermes 串流尚未接上（S3）')
    return services.sendText(value)
  })

  ipcMain.handle('app:stop', async () => {
    if (!services.stop) throw new Error('尚未接上可中斷的連線（S3）')
    return services.stop()
  })

  ipcMain.handle('app:respond-approval', (_event, id: unknown, approved: unknown) => {
    const key = asText(id, 200)
    if (typeof approved !== 'boolean') throw new Error('approved 必須是布林值')
    const known = hub.resolveApproval(key)
    if (!known) log.warn('確認要求的 id 不存在或已回答過', { id: key })
    return known
  })
}
