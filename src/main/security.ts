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
