/**
 * Renderer 的 CSP。production 由 electron.vite 的 build 外掛寫進 `index.html` 的 `__CSP__`；
 * dev 走本機 vite server，不注入（HMR 需要 ws）。Main 另外用 `onHeadersReceived` 加一層。
 *
 * `asset:` 是 Main 註冊的本機檔案協定（`src/main/assets.ts`，只允許 `vendor/`、`models/`、
 * `assets/` 三個資料夾），**不是網路**，所以紅線「Renderer 不打任何網路」仍然成立。
 */

const DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' asset:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: asset:",
  "font-src 'self' data:",
  "connect-src 'self' asset:",
  "media-src 'blob:'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
] as const

/** production：Renderer 不打任何網路，connect-src 只有 self 與本機 asset 協定。 */
export const CSP = DIRECTIVES.join('; ')

/** dev：多開 vite HMR 的 websocket 與本機來源。 */
export function cspForDev(): string {
  return [
    ...DIRECTIVES.filter((item) => !item.startsWith('connect-src')),
    "connect-src 'self' ws: http://127.0.0.1:* http://localhost:*"
  ].join('; ')
}
