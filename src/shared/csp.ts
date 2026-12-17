/**
 * Renderer 的 CSP。production 由 electron.vite 的 build 外掛寫進 `index.html` 的 `__CSP__`；
 * dev 走本機 vite server，不注入（HMR 需要 ws）。Main 另外用 `onHeadersReceived` 加一層。
 */

const DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'blob:'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
] as const

/** production：Renderer 不打任何網路，connect-src 只有 self。 */
export const CSP = DIRECTIVES.join('; ')

/** dev：多開 vite HMR 的 websocket 與本機來源。 */
export function cspForDev(): string {
  return [
    ...DIRECTIVES.filter((item) => !item.startsWith('connect-src')),
    "connect-src 'self' ws: http://127.0.0.1:* http://localhost:*"
  ].join('; ')
}
