/**
 * Renderer 的 CSP。production 由 electron.vite 的 build 外掛寫進 `index.html` 的 `__CSP__`；
 * dev 走本機 vite server，不注入（HMR 需要 ws）。Main 另外用 `onHeadersReceived` 加一層。
 *
 * `asset:` 是 Main 註冊的本機檔案協定（`src/main/assets.ts`，只允許 `vendor/`、`models/`、
 * `assets/` 三個資料夾），**不是網路**，所以紅線「Renderer 不打任何網路」仍然成立。
 */

const DIRECTIVES = [
  "default-src 'self'",
  // `blob:` 只給 AudioWorklet：收音的 processor 原始碼是內嵌字串，執行時用 Blob URL
  // 交給 `audioWorklet.addModule()`（見 `src/renderer/audio/capture.ts`）。
  // 少了它主控台只會說 worklet 載不進去、狀態列顯示「收音失敗」，看不出是 CSP。
  // 這不開放任何網路來源：blob: 是同源、由本頁自己建立的內容。
  "script-src 'self' asset: blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: asset:",
  "font-src 'self' data:",
  "connect-src 'self' asset:",
  // 沒有 `media-src`：目前沒有從 URL 載媒體的路徑——TTS 的 wav 走 `decodeAudioData()`
  // ＋ `AudioBufferSourceNode`，截圖走 `video.srcObject = MediaStream`，都不吃這個指令，
  // 所以讓它掉回 `default-src 'self'`。（舊寫法 `"media-src 'blob:'"` 是無效來源：
  // 帶引號的值只能是 'self'／'none' 這類關鍵字，瀏覽器會整條忽略並在 console 警告。）
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
] as const

/** production：Renderer 不打任何網路，connect-src 只有 self 與本機 asset 協定。 */
export const CSP = DIRECTIVES.join('; ')

/**
 * dev：在 production 的 connect-src 上**追加** vite HMR 需要的 websocket 與本機來源。
 *
 * 一定要保留 `asset:`：Live2D 引擎用 XHR／fetch 取 `.model3.json`，被擋掉只會看到
 * 「XHRLoader Failed to load resource as json (Status 0)」與「角色載入失敗：Network error.」，
 * 模型不會出現但不看 console 完全猜不到是 CSP（實機驗證時就是這樣卡的）。
 */
export function cspForDev(): string {
  return [
    ...DIRECTIVES.filter((item) => !item.startsWith('connect-src')),
    "connect-src 'self' asset: ws: http://127.0.0.1:* http://localhost:*"
  ].join('; ')
}
