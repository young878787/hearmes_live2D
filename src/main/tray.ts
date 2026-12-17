/**
 * 系統托盤：四種模式切換（總體計畫 §2.3）＋顯示／隱藏＋結束。
 */

import { Tray, nativeImage, type NativeImage } from 'electron'
import type { BrowserWindow } from 'electron'
import { TRAY_ICON_PNG } from './tray-icon'
import type { Hub } from './hub'
import { buildAppMenu } from './menu'

function buildIcon(): NativeImage {
  const image = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_PNG}`)
  image.setTemplateImage(true)
  return image
}

export function createTray(hub: Hub, win: BrowserWindow): Tray {
  const tray = new Tray(buildIcon())
  tray.setToolTip('Hermes Live2D 桌面助手')

  const rebuild = (): void => {
    tray.setContextMenu(buildAppMenu(hub, win))
  }

  tray.on('click', () => (win.isVisible() ? win.hide() : win.show()))
  rebuild()
  // 模式改變時重建選單，radio 才對得上。
  hub.onModeChange(rebuild)
  return tray
}
