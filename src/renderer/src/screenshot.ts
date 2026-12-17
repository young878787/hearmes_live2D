/**
 * Renderer 端的截圖（`local_capture_screen`）。
 *
 * Electron 45 的 Main 程序沒有截圖 API（`desktopCapturer.capture()` 已被移除），
 * 只能用 `navigator.mediaDevices.getDisplayMedia()` 擷取一幀再畫進 canvas。
 * 來源由 Main 的 `setDisplayMediaRequestHandler` 自動核准，所以不會跳選擇器；
 * 深層同意由 MCP 工具的確認氣泡負責（見 `src/main/mcp/capture.ts`）。
 *
 * 這條路能不能在「沒有 user gesture」的情況下成功，要等 R9 實測；
 * 失敗時把錯誤回傳給 Main，由工具層轉成模型看得懂的訊息。
 */

import type { CaptureRequest } from '@shared/ipc'

/** 等第一幀真的進畫的上限：影片軌建立不等於已經有畫面。 */
const FRAME_TIMEOUT_MS = 3000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 等影片真的推出第一幀（有 `requestVideoFrameCallback` 就用它，沒有就等 `loadeddata`＋影格）。 */
function waitForFrame(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('等待畫面逾時')), FRAME_TIMEOUT_MS)
    const frameCallback = (video as HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: () => void) => void
    }).requestVideoFrameCallback
    const onReady = (): void => finish()

    function finish(error?: Error): void {
      clearTimeout(timer)
      video.removeEventListener('loadeddata', onReady)
      if (error === undefined) resolve()
      else reject(error)
    }

    video.addEventListener('loadeddata', onReady, { once: true })
    if (typeof frameCallback === 'function') frameCallback.call(video, () => finish())
  })
}

async function captureOne(request: CaptureRequest): Promise<void> {
  let stream: MediaStream | null = null
  try {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('這個環境沒有 getDisplayMedia（需要在 Electron 視窗中執行）')
    }
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1 },
      audio: false
    })
    const track = stream.getVideoTracks()[0]
    if (track === undefined) throw new Error('取得串流但沒有影像軌')

    const video = document.createElement('video')
    video.srcObject = stream
    video.muted = true
    await video.play()
    await waitForFrame(video)
    if (video.videoWidth === 0 || video.videoHeight === 0) throw new Error('畫面的尺寸是 0')

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    if (context === null) throw new Error('無法建立 2d canvas')
    context.drawImage(video, 0, 0)

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (blob === null) throw new Error('無法把畫面轉成 PNG')

    await window.hermes.resolveCapture({
      requestId: request.requestId,
      png: await blob.arrayBuffer(),
      width: video.videoWidth,
      height: video.videoHeight,
      error: null
    })
  } catch (error) {
    await window.hermes.resolveCapture({
      requestId: request.requestId,
      png: null,
      width: 0,
      height: 0,
      error: errorMessage(error)
    })
  } finally {
    for (const track of stream?.getTracks() ?? []) track.stop()
  }
}

/** 掛上截圖請求的處理；重複呼叫只會多掛一個 listener，呼叫端確保只呼叫一次。 */
export function installScreenCapture(): void {
  window.hermes.on('app:capture', (request) => {
    void captureOne(request)
  })
}