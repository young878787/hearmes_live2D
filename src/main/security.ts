/**
 * Renderer 的安全設定：CSP、擋外部導航與彈窗。
 * Renderer 不打任何網路（HTTP 全在 Main），所以 connect-src 只允許 self（dev 多開 HMR 的 ws）。
 */

import { app, session } from 'electron'
import { CSP, cspForDev } from '@shared/csp'

export function installSecurity(): void {
  const csp = app.isPackaged ? CSP : cspForDev()
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] }
    })
  })
}

/**
 * 權限核准（S4 收音、`local_capture_screen`）。
 *
 * Electron 對 `getUserMedia` 與 `getDisplayMedia` 預設會跳原生確認框；桌面助手是常駐程式，
 * 每次啟動都跳一次框很吵，所以在這裡直接核准。但**只認這兩種**：地理位置、攝影機、通知…
 * 一律拒絕，避免以後某段程式碼無意間要求到不該要的權限也默默過關。
 */
export function installPermissionHandler(): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'media' || permission === 'display-capture')
  })
}
