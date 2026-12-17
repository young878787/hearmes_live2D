/**
 * 系統托盤：四種模式切換（總體計畫 §2.3）＋顯示／隱藏＋結束。
 */

import { Menu, Tray, app, nativeImage, type NativeImage } from 'electron'
import type { BrowserWindow } from 'electron'
import { MODE_LABELS, MODE_ORDER } from '@shared/constants'
import { TRAY_ICON_PNG } from './tray-icon'
import type { Hub } from './hub'

function buildIcon(): NativeImage {
  const image = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_PNG}`)
  image.setTemplateImage(true)
  return image
}

export function createTray(hub: Hub, win: BrowserWindow): Tray {
  const tray = new Tray(buildIcon())
  tray.setToolTip('Hermes Live2D 桌面助手')

  const rebuild = (): void => {
    const menu = Menu.buildFromTemplate([
      ...MODE_ORDER.map((mode) => ({
        label: MODE_LABELS[mode],
        type: 'radio' as const,
        checked: hub.mode === mode,
        click: () => hub.setMode(mode)
      })),
      { type: 'separator' as const },
      {
        label: win.isVisible() ? '隱藏角色' : '顯示角色',
        click: () => (win.isVisible() ? win.hide() : win.show())
      },
      { type: 'separator' as const },
      { label: '結束', click: () => app.quit() }
    ])
    tray.setContextMenu(menu)
  }

  tray.on('click', () => (win.isVisible() ? win.hide() : win.show()))
  rebuild()
  // 模式改變時重建選單，radio 才對得上。
  hub.onModeChange(rebuild)
  return tray
}
