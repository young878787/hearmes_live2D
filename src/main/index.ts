/**
 * Main Process 進入點：讀 `.env` → 建透明視窗 → 建托盤 → 註冊 IPC。
 * 機密只留在這裡；Hermes、翻譯、TTS、MCP 的 HTTP 全部由 Main 發出。
 */

import { app, BrowserWindow, dialog } from 'electron'
import process from 'node:process'
import type { AppConfig } from '@shared/env-schema'
import { createLogger } from '@shared/log'
import { registerAssetProtocol, registerAssetScheme } from './assets'
import { loadConfig } from './env'
import { Hub } from './hub'
import { registerIpc } from './ipc'
import { installSecurity } from './security'
import { createTray } from './tray'
import { createMainWindow } from './window'

const log = createLogger('main')

function fail(message: string): void {
  log.error(message)
  dialog.showErrorBox('Hermes Live2D 啟動失敗', message)
  app.exit(1)
}

function start(): void {
  let config: AppConfig
  try {
    config = loadConfig()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    return
  }

  installSecurity()
  // Renderer 用 asset:// 載入 Cubism Core 與模型（只有 vendor／models／assets 三個資料夾讀得到）。
  registerAssetProtocol()
  const hub = new Hub()
  const win = createMainWindow(hub)
  hub.attach(win)
  createTray(hub, win)
  // S3 之後會注入真正的 Hermes 服務；現在只有模式、穿透、拖曳、確認可用。
  registerIpc(hub, config)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const next = createMainWindow(hub)
      hub.attach(next)
    }
  })
}

// 自訂協定的 privileges 一定要在 ready 之前登記。
registerAssetScheme()

app.whenReady().then(start)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
