/**
 * IPC 契約：Main ↔ Preload ↔ Renderer。
 * Renderer 拿不到任何機密（`contextIsolation`＋`sandbox`＋CSP），只能透過這裡的白名單方法。
 * 通道名稱直接用字面量，型別由 `RendererEventMap`／`HermesApi` 檢查，避免兩份常數不同步。
 */

import type { AppMode, CueId, LatencyStamps, RunState, VisualCard } from './types'

/** 一句話連同音訊送到 Renderer（S6b）。`wav` 為 null 時只顯示泡泡、不出聲。 */
export interface SentencePayload {
  epoch: number
  seq: number
  /** 中文原句，泡泡依 `durationMs` 的速度打出。 */
  text: string
  wav: ArrayBuffer | null
  /** 音訊長度（毫秒），泡泡打字速度＝字數 ÷ 這個值。 */
  durationMs: number
  /** 翻譯或 TTS 失敗、逾時：這句不出聲，泡泡照樣顯示（§1.4 失敗退回）。 */
  fallback: boolean
  /** 失敗原因，只有 fallback 時有值。 */
  reason?: string
}

/**
 * 過場音（§1.4）：800ms 沒有語音時播的預合成日文短句。
 * Main 從 `assets/fillers/` 讀成位元組再送過來（Renderer 不打網路、也列不了資料夾），
 * 只有聲音、沒有泡泡，走和 {@link SentencePayload} 同一條播放佇列，所以不會和正式回覆疊在一起。
 */
export interface FillerPayload {
  wav: ArrayBuffer
  durationMs: number
}

/**
 * Renderer 回報「實際上聲」，讓 Main 補上 §1.7 的最後一段時間戳（e）。
 * Main 和 Renderer 在同一台機器上，`Date.now()` 可以直接相減。
 */
export interface PlaybackStartReport {
  epoch: number
  seq: number
  /** 開始播放的 wall clock（`Date.now()`）；Main 換算成 `playedMs`。 */
  startedAtMs: number
  /** 從收到 wav 到開始播放的耗時（解碼＋排隊），只在 log 用。 */
  queueMs: number
}

/** Renderer 回報某一句播放出問題，只用來記 log 與判斷整段播完了沒。 */
export interface PlaybackFailureReport {
  epoch: number
  /** 過場音是 -1。 */
  seq: number
  /** `error`＝解碼或播放失敗，這句沒有聲音；`stall`＝超過時限還沒播完，已跳下一句。 */
  kind: 'error' | 'stall'
  message: string
}

/** 需要使用者確認的動作（MCP 工具、Hermes approval）。 */
export interface ApprovalRequest {
  id: string
  /** 來源：本機 MCP 工具或 Hermes 的 approval.request。 */
  source: 'mcp' | 'hermes'
  title: string
  detail: string
}

/** Local MCP Server 狀態，顯示在 UI（§1.6）。 */
export interface McpStatus {
  status: 'up' | 'down' | 'disabled'
  detail?: string
}

/**
 * Renderer 載入角色需要的本機資產 URL（Main 用 `asset://` 協定提供，見 `src/main/assets.ts`）。
 * Renderer 自己算不出來：`LIVE2D_MODEL_PATH` 是只有 Main 讀得到的 `.env` 設定。
 */
export interface Live2dAssets {
  /** Cubism Core 腳本；必須在 Live2D engine 被載入之前就存在（engine 在模組載入時檢查）。 */
  cubismCoreUrl: string
  /** `.model3.json` 的 URL。 */
  modelUrl: string
}

/**
 * Main 請 Renderer 截圖（`local_capture_screen`）。
 * Electron 45 的 `desktopCapturer` 只剩 `getSources()`，Main 沒有直接截圖的 API；
 * 官方做法是讓網頁用 `navigator.mediaDevices.getDisplayMedia()` 擷取，所以這是一個往返請求。
 * 來源已由 Main 的 `setDisplayMediaRequestHandler` 自動核准，畫面上不會再跳選擇器。
 */
export interface CaptureRequest {
  requestId: string
}

/** Renderer 回傳的截圖結果。失敗時 `png` 是 null、`error` 有原因。 */
export interface CaptureResult {
  requestId: string
  png: ArrayBuffer | null
  width: number
  height: number
  error: string | null
}

/** Main → Renderer 的事件。 */
export interface RendererEventMap {
  'app:state': RunState
  'app:cue': CueId
  'app:mode': AppMode
  'app:error': { message: string }
  'app:latency': LatencyStamps
  'app:asr': { text: string; final: boolean }
  'app:approval': ApprovalRequest
  'app:mcp': McpStatus
  /** 新的一輪開始：使用者送出的話（打字或語音），泡泡與對話紀錄用。 */
  'chat:user': { epoch: number; text: string }
  'chat:delta': { epoch: number; seq: number; text: string }
  'chat:sentence': SentencePayload
  'chat:filler': FillerPayload
  'chat:card': VisualCard
  'chat:clear': { epoch: number }
  'app:capture': CaptureRequest
}

export type RendererEventName = keyof RendererEventMap
export type Unsubscribe = () => void

/** Preload 透過 `contextBridge` 掛到 `window.hermes` 的全部能力。 */
export interface HermesApi {
  /** 送出文字訊息（文字輸入框按下送出）。 */
  sendText(text: string): Promise<void>
  /** 中斷目前這輪。 */
  stop(): Promise<void>
  getMode(): Promise<AppMode>
  setMode(mode: AppMode): Promise<void>
  /** 角色需要的本機資產 URL（Cubism Core、Live2D 模型）。 */
  getLive2dAssets(): Promise<Live2dAssets>
  /** Renderer 的 alpha 命中測試結果：透明區要讓滑鼠穿透（S2）。 */
  setPassthrough(ignoreMouseEvents: boolean): Promise<void>
  /** 拖曳視窗：Renderer 滑鼠移動的相對量（像素）。 */
  drag(moveX: number, moveY: number): Promise<void>
  /** 在游標位置彈出右鍵選單（模式切換、顯示／隱藏、結束）。 */
  showMenu(): Promise<void>
  /** 回答確認氣泡。 */
  respondApproval(id: string, approved: boolean): Promise<void>
  /** 回答 {@link CaptureRequest}：把 `getDisplayMedia` 擷到的一幀送回 Main。 */
  resolveCapture(result: CaptureResult): Promise<void>
  /** 回報開始播放（§1.7 的 `playedMs`）；只有第一句有意義，Main 會自己忽略重複回報。 */
  reportPlaybackStart(report: PlaybackStartReport): Promise<void>
  /** 回報播放失敗或卡住。 */
  reportPlaybackFailure(report: PlaybackFailureReport): Promise<void>

  /**
   * 開始聆聽（S4）：Main 起 utility process 並開始收音訊。重複呼叫是 no-op。
   * 模型載入是非同步的，這裡**不等待**；載好或載失敗都由 `app:error` 回報。
   */
  listen(): Promise<void>
  /**
   * 送一串音訊給 utility（16k、單聲道、float32）。
   * 高頻路徑（每秒 10 塊），所以走 `send` 而不是 `invoke`：不等回音、不佔 RPC。
   */
  pushPcm(samples: Float32Array): void
  /** 打斷（S7）：丟掉本輪 VAD／ASR／Smart Turn 狀態，重新聆聽。 */
  bargeIn(): void
  /** 結算本輪收音並釋放串流（utility 常駐，模型不卸載）。 */
  stopListening(): Promise<void>

  on<K extends RendererEventName>(event: K, callback: (payload: RendererEventMap[K]) => void): Unsubscribe
}
