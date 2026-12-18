/**
 * 系統托盤：點一下顯示／隱藏角色，右鍵是原生選單（模式切換等，選單本身由 `Hub.buildMenu()` 建）。
 */

import { Tray, nativeImage, type NativeImage } from 'electron'
import type { BrowserWindow } from 'electron'
import type { Hub } from './hub'

/**
 * 托盤圖示：22×22 的黑色圓點（含 alpha），以 template image 方式讓系統自動轉成列/深色。
 * 直接內嵌 base64，避免打包後找不到資源檔。要換圖示：產生同尺寸 PNG 後取代這個常數。
 */
const TRAY_ICON_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAAeElEQVR4nN2UywnAIBBEXzE2YiNbiYXZXXJRkBA/MTsQMjAXkXeY2V34pQJgQCq28ratCGTg6DiXP4+UBsCrkwK6DI8b0OphLKNMZ849aHgBrb6dFnMAm1dpSyXKwLIoZOXJxg3lguyWKLkXy9A2Fvez2cr90H9SJ0Y54skQXBhzAAAAAElFTkSuQmCC'

function buildIcon(): NativeImage {
  const image = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_PNG}`)
  image.setTemplateImage(true)
  return image
}

export function createTray(hub: Hub, win: BrowserWindow): Tray {
  const tray = new Tray(buildIcon())
  tray.setToolTip('Hermes Live2D 桌面助手')

  const rebuild = (): void => {
    tray.setContextMenu(hub.buildMenu())
  }

  tray.on('click', () => (win.isVisible() ? win.hide() : win.show()))
  rebuild()
  // 模式改變時重建選單，radio 才對得上。
  hub.onModeChange(rebuild)
  return tray
}