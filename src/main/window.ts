/**
 * 透明、無框、置頂、無陰影的桌面寵物視窗（總體計畫 §2.3）。
 * macOS 要 `visibleOnAllWorkspaces`，切桌面空間時寵物才跟著走；
 * 另外要 `type: 'panel'`，否則一般視窗浮不上別人的全螢幕 App 那一頁（見 pitfalls 12）。
 */

import { BrowserWindow, screen } from 'electron'
import path from 'node:path'
import process from 'node:process'
import type { Hub } from './hub'

export const WINDOW_WIDTH = 480
export const WINDOW_HEIGHT = 480

function bottomRightPosition(): { x: number; y: number } {
  const display = screen.getPrimaryDisplay().workArea
  return {
    x: display.x + display.width - WINDOW_WIDTH - 24,
    y: display.y + display.height - WINDOW_HEIGHT - 24
  }
}

export function createMainWindow(hub: Hub): BrowserWindow {
  const win = new BrowserWindow({
    ...bottomRightPosition(),
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    show: false,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    // 視窗沒有焦點時，第一下點擊就要能點到輸入框與按鈕。
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  // Renderer 不開任何網路，也不開新視窗：一律擋掉。
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(path.join(__dirname, '../renderer/index.html'))

  win.once('ready-to-show', () => win.show())
  win.on('closed', () => hub.send('app:state', 'idle'))
  return win
}
