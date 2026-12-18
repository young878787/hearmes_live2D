/**
 * IPC 註冊：Renderer 能叫的東西全部在這裡，參數一律驗證（Renderer 不是可信任來源）。
 * Hermes 串流（S3）與語音、MCP 的服務由 `IpcServices` 注入；還沒接上的通道會回明確錯誤。
 */

import { ipcMain } from 'electron'
import type { AppConfig } from '@shared/env-schema'
import type { CaptureResult, PlaybackFailureReport, PlaybackStartReport } from '@shared/ipc'
import { createLogger } from '@shared/log'
import type { AppMode } from '@shared/types'
import { readPcmChunk } from '@shared/utility-protocol'
import { CUBISM_CORE_PATH, toAssetUrl, toModelAssetUrl } from './assets'
import type { Hub } from './hub'

const log = createLogger('ipc')

export interface IpcServices {
  /** 送出文字訊息給 Hermes。 */
  sendText(text: string): Promise<void>
  /** 中斷目前這輪。 */
  stop(): Promise<void>
  /** Renderer 回傳的截圖結果（`local_capture_screen`）。 */
  resolveCapture?(result: CaptureResult): boolean
  /** 回答確認氣泡（MCP 工具的確認閘門）；沒注入時退回 Hub 的登記表。 */
  resolveApproval?(id: string, approved: boolean): boolean
  /** Renderer 回報某一句開始播放（§1.7 量首音延遲用）。 */
  reportPlayback?(report: PlaybackStartReport): void
  /** Renderer 回報某一句播放失敗或卡住。 */
  reportPlaybackFailure?(report: PlaybackFailureReport): void
  /** 開始聆聽（S4）：起 utility process。重複呼叫是 no-op。 */
  listen?(): void
  /** Renderer 送來的一串 16k mono float32（高頻路徑）。 */
  pushPcm?(samples: Float32Array): void
  /** 打斷本輪收音（S7 的 Barge-in）。 */
  bargeIn?(): void
  /** 結算本輪收音（utility 常駐，模型不卸載）。 */
  stopListening?(): void
}

const MODES: AppMode[] = ['full', 'visual', 'voice', 'muted']

function asMode(value: unknown): AppMode {
  if (typeof value === 'string' && (MODES as string[]).includes(value)) return value as AppMode
  throw new Error(`app:set-mode 的模式不合法：${String(value)}`)
}

function asText(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new Error('必須是字串')
  if (value.length > max) throw new Error(`長度超過上限 ${max}`)
  return value
}

function asNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('必須是有限數字')
  return value
}

/**
 * 驗證 Renderer 回來的截圖結果。`png` 走 structured clone，可能是 `ArrayBuffer`、
 * `SharedArrayBuffer` 或是被序列化成物件的殘骸，所以只認這兩種、其他一律當失敗。
 */
function asCaptureResult(value: unknown): CaptureResult {
  if (typeof value !== 'object' || value === null) throw new Error('截圖結果必須是物件')
  const record = value as Record<string, unknown>
  const requestId = asText(record.requestId, 200)
  const width = asNumber(record.width)
  const height = asNumber(record.height)
  const error = typeof record.error === 'string' ? record.error : null

  if (record.png === null) return { requestId, png: null, width, height, error: error ?? '沒有圖片' }
  if (!(record.png instanceof ArrayBuffer)) {
    return { requestId, png: null, width, height, error: 'png 不是 ArrayBuffer' }
  }
  return { requestId, png: record.png, width, height, error }
}

/** 驗證 Renderer 回報的「開始播放」（數值只當 log 用，不合法就退回 0，不擋Renderer）。 */
function asPlaybackStartReport(value: unknown): PlaybackStartReport {
  if (typeof value !== 'object' || value === null) return { epoch: 0, seq: 0, startedAtMs: 0, queueMs: 0 }
  const record = value as Record<string, unknown>
  const number = (key: string): number => (typeof record[key] === 'number' ? (record[key] as number) : 0)
  return {
    epoch: number('epoch'),
    seq: number('seq'),
    startedAtMs: number('startedAtMs'),
    queueMs: number('queueMs')
  }
}

/** 驗證 Renderer 回報的播放失敗；訊息只進 log，截到 200 字。 */
function asPlaybackFailureReport(value: unknown): PlaybackFailureReport {
  if (typeof value !== 'object' || value === null) throw new Error('播放失敗回報必須是物件')
  const record = value as Record<string, unknown>
  return {
    epoch: asNumber(record.epoch),
    seq: asNumber(record.seq),
    kind: record.kind === 'stall' ? 'stall' : 'error',
    message: typeof record.message === 'string' ? record.message.slice(0, 200) : ''
  }
}

export function registerIpc(hub: Hub, config: AppConfig, services: Partial<IpcServices> = {}): void {
  ipcMain.handle('app:get-mode', () => hub.mode)

  ipcMain.handle('app:set-mode', (_event, mode: unknown) => {
    hub.setMode(asMode(mode))
  })

  ipcMain.handle('app:get-live2d-assets', () => ({
    cubismCoreUrl: toAssetUrl('vendor', CUBISM_CORE_PATH),
    modelUrl: toModelAssetUrl(config.live2dModelPath)
  }))

  ipcMain.handle('app:show-menu', () => {
    hub.showMenu()
  })

  ipcMain.handle('app:set-passthrough', (_event, ignore: unknown) => {
    hub.setMousePassthrough(ignore === true)
  })

  ipcMain.handle('app:drag', (_event, moveX: unknown, moveY: unknown) => {
    hub.moveBy(asNumber(moveX), asNumber(moveY))
  })

  ipcMain.handle('app:send-text', async (_event, text: unknown) => {
    const value = asText(text, 4000)
    if (!services.sendText) throw new Error('Hermes 串流尚未接上（S3）')
    return services.sendText(value)
  })

  ipcMain.handle('app:stop', async () => {
    if (!services.stop) throw new Error('尚未接上可中斷的連線（S3）')
    return services.stop()
  })

  ipcMain.handle('app:respond-approval', (_event, id: unknown, approved: unknown) => {
    const key = asText(id, 200)
    if (typeof approved !== 'boolean') throw new Error('approved 必須是布林值')
    const known = services.resolveApproval ? services.resolveApproval(key, approved) : hub.resolveApproval(key)
    if (!known) log.warn('確認要求的 id 不存在或已回答過', { id: key })
    return known
  })

  // Renderer 用 getDisplayMedia 擷到的一幀（見 src/renderer/src/screenshot.ts）。
  ipcMain.handle('app:capture-result', (_event, result: unknown) => {
    if (!services.resolveCapture) return false
    return services.resolveCapture(asCaptureResult(result))
  })

  // 開始播放的回報只用於記 log 與量首音延遲（§1.7），不影響播放本身。
  ipcMain.handle('app:playback-started', (_event, report: unknown) => {
    if (!services.reportPlayback) return
    services.reportPlayback(asPlaybackStartReport(report))
  })

  ipcMain.handle('app:playback-failed', (_event, report: unknown) => {
    services.reportPlaybackFailure?.(asPlaybackFailureReport(report))
  })

  // ── 收音（S4）─────────────────────────────────────────────
  // pcm 是高頻路徑（16k mono float32、每秒 10 塊），用 `ipcMain.on` 而不是 `handle`：
  // 不需要回音、不必等 RPC 往返，控制類（起停、打斷）才用 handle。

  ipcMain.handle('voice:listen', () => {
    services.listen?.()
  })

  ipcMain.on('voice:pcm', (_event, samples: unknown) => {
    if (!services.pushPcm) return
    // Renderer 不是可信任來源：跨 IPC 過來的 TypedArray 可能變身，先驗證再往下傳。
    const chunk = readPcmChunk(samples)
    if (chunk === null) return
    services.pushPcm(chunk)
  })

  ipcMain.on('voice:barge-in', () => {
    services.bargeIn?.()
  })

  ipcMain.handle('voice:stop', () => {
    services.stopListening?.()
  })
}
