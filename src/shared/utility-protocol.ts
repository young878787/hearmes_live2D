/**
 * utility process 的 MessagePort 通訊契約（S4 收音＋VAD＋ASR、S5 Smart Turn）。
 *
 * 誰送什麼：
 *   Renderer（`src/renderer/audio/capture.ts`）→ utility：`start` / `pcm` / `barge-in` / `stop`
 *   utility → Renderer：`ready` / `error` / `speech:*` / `asr:*` / `turn:*` / `metrics`
 *
 * 這份契約是**單一正本**，放在 `src/shared/`：Renderer、Main 與 utility 三邊都 import 同一份，
 * 不會走鐘（ARCHITECTURE.md 的依賴方向只允許 renderer → shared，所以不能放在 `src/utility/`）。
 * 取樣率與 PCM 塊長也在 `@shared/constants`，Renderer 不必再自己定義一遍。
 *
 * 設計原則：
 *   - 純型別＋純函式，不 import electron、不打網路、不讀檔，才能被 `tests/` 直接測。
 *   - 跨 process 的資料一律經過 `readPcmChunk()`／`isInbound()` 驗證才進管線
 *     （對齊 ARCHITECTURE「IPC 參數一律驗證」的原則）。
 *   - `pcm` 不帶 sampleRate：全管線固定 16k mono float32（見 `constants.ts`），
 *     少一個欄位就少一處不同步的可能。
 */

import { PCM_CHUNK_SAMPLES, SAMPLE_RATE } from './constants'

/** 各階段的識別，用於 `error` 訊息與 log。 */
export type UtilityStage = 'init' | 'vad' | 'asr' | 'turn' | 'pipeline'

/** 一輪結束的原因（`turn:complete` 的 `reason`）。 */
export type TurnEndReason =
  /** Smart Turn 模型判定講完（機率 > 門檻）。 */
  | 'model'
  /** 靜音超過硬上限，模型一直判「沒講完」時的保底結算。 */
  | 'silence-timeout'
  /** 講太短（短於 `TURN_MIN_SPEECH_MS`），不跑模型直接結算。 */
  | 'too-short'
  /** Smart Turn 模型缺席，退回純靜音門檻（`FALLBACK_SILENCE_MS`）。 */
  | 'fallback-silence'
  /** Renderer 主動打斷或停止。 */
  | 'cancelled'

/** utility 啟動後哪些模型真的載起來了（缺模型的階段會降級而不是崩潰）。 */
export interface UtilityReadiness {
  vad: boolean
  asr: boolean
  turn: boolean
  sherpaVersion: string
  modelsRoot: string
}

/** Renderer → utility 的訊息。 */
export type InboundMessage =
  /** 啟動管線。`modelsRoot` 可覆寫模型根目錄（預設見 `resolveModelsRoot`）。 */
  | { type: 'start'; modelsRoot?: string }
  /** 一串音訊：16k、單聲道、float32、[-1, 1]，塊長見 `PCM_CHUNK_SAMPLES`。 */
  | { type: 'pcm'; samples: Float32Array }
  /**
   * 打斷（barge-in）：丟掉目前這輪的 VAD／ASR／Smart Turn 狀態，重新開始聆聽。
   * 舊狀態一律不補送（對齊「打斷後舊 epoch 的封包一律丟棄」的紅線）。
   */
  | { type: 'barge-in' }
  /** 停止：結算目前這輪、釋放串流，但不卸載模型。 */
  | { type: 'stop' }

/** utility → Renderer 的訊息。 */
export type OutboundMessage =
  | { type: 'ready'; readiness: UtilityReadiness }
  | { type: 'error'; stage: UtilityStage; message: string; fatal: boolean }
  /** VAD 偵測到開始說話。 */
  | { type: 'speech:start'; atMs: number }
  /**
   * VAD 偵測到人聲，而且 ASR 辨識出語氣詞以外的字；`speechMs` 是從開口到現在多久。
   *
   * 這是 Barge-in（S7）的觸發訊號：utility 只知道有沒有人在講話，**不知道**角色是不是正在講話，
   * 所以它只回報事實，要不要打斷由 Main 決定（`speech.interrupt()` 在沒有進行中的輪次時是 no-op）。
   * 每段說話只發一次。
   */
  | { type: 'speech:sustained'; atMs: number; speechMs: number }
  /** VAD 交出一段完整語音（已送進 ASR 與 Smart Turn）。 */
  | { type: 'speech:end'; atMs: number; durationMs: number }
  /** 串流 ASR 的部分結果（泡泡可以提前顯示，但 S6 前不要急著上字幕）。 */
  | { type: 'asr:partial'; text: string; segment: number }
  /** 一句話收尾；`text` 是這句的完整文字。 */
  | { type: 'asr:final'; text: string; segment: number }
  /** Smart Turn 的一次探測結果（給 UI 顯示「正在判斷有沒有講完」）。 */
  | { type: 'turn:probe'; probability: number; speechMs: number }
  /** 一輪結束，可以送 Hermes 了。 */
  | { type: 'turn:complete'; reason: TurnEndReason; probability: number | null }
  /**
   * 效能量測（R5：ASR RTF ≤ 0.5）。每結算一句送一次，
   * `asrRtf` = 推論耗時 ÷ 音訊長度，小於 1 才算跟得上即時。
   */
  | { type: 'metrics'; asrRtf: number; turnMs: number; speechMs: number }

/** 單塊音訊的取樣數上限：超過視為異常（例如 Renderer bug 或記憶體爆掉）。 */
export const MAX_PCM_SAMPLES_PER_CHUNK = PCM_CHUNK_SAMPLES * 4

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isTurnEndReason(value: unknown): value is TurnEndReason {
  return (
    value === 'model' ||
    value === 'silence-timeout' ||
    value === 'too-short' ||
    value === 'fallback-silence' ||
    value === 'cancelled'
  )
}

function isUtilityStage(value: unknown): value is UtilityStage {
  return (
    value === 'init' || value === 'vad' || value === 'asr' || value === 'turn' || value === 'pipeline'
  )
}

function isUtilityReadiness(value: unknown): value is UtilityReadiness {
  if (!isRecord(value)) return false
  return (
    typeof value['vad'] === 'boolean' &&
    typeof value['asr'] === 'boolean' &&
    typeof value['turn'] === 'boolean' &&
    typeof value['sherpaVersion'] === 'string' &&
    typeof value['modelsRoot'] === 'string'
  )
}

/**
 * 驗證 utility 收到的訊息。回傳 `false` 時呼叫端應該丟掉該訊息並記 log，
 * 不要throw（utility process 掛掉會讓整個收音停擺，代價比丟一封訊息大）。
 */
export function isInboundMessage(value: unknown): value is InboundMessage {
  if (!isRecord(value)) return false
  switch (value['type']) {
    case 'start':
      return value['modelsRoot'] === undefined || typeof value['modelsRoot'] === 'string'
    case 'pcm':
      // 不在這裡做取樣驗證： pcm 是高頻路徑，交給 readPcmChunk 一次處理。
      return 'samples' in value
    case 'barge-in':
    case 'stop':
      return true
    default:
      return false
  }
}

/** 驗證 utility 要送出的訊息，避免把半成品型別送進 Renderer。主要用於測試與開發期防呆。 */
export function isOutboundMessage(value: unknown): value is OutboundMessage {
  if (!isRecord(value)) return false
  switch (value['type']) {
    case 'ready':
      return isUtilityReadiness(value['readiness'])
    case 'error':
      return isUtilityStage(value['stage']) && typeof value['message'] === 'string' && typeof value['fatal'] === 'boolean'
    case 'speech:start':
      return typeof value['atMs'] === 'number'
    case 'speech:sustained':
      return typeof value['atMs'] === 'number' && typeof value['speechMs'] === 'number'
    case 'speech:end':
      return typeof value['atMs'] === 'number' && typeof value['durationMs'] === 'number'
    case 'asr:partial':
    case 'asr:final':
      return typeof value['text'] === 'string' && typeof value['segment'] === 'number'
    case 'turn:probe':
      return typeof value['probability'] === 'number' && typeof value['speechMs'] === 'number'
    case 'turn:complete':
      return isTurnEndReason(value['reason']) && (value['probability'] === null || typeof value['probability'] === 'number')
    case 'metrics':
      return (
        typeof value['asrRtf'] === 'number' &&
        typeof value['turnMs'] === 'number' &&
        typeof value['speechMs'] === 'number'
      )
    default:
      return false
  }
}

/**
 * 把跨 process 傳來的 pcm payload 收成可用的 `Float32Array`。
 *
 * 為什麼需要：MessagePort 的 structured clone 在大多數情況下保留 `Float32Array`，
 * 但經由 IPC 中轉、或從測試塞進普通 `number[]` 時就會變形；而且音訊裡偶爾一個 NaN
 * 會讓整段 ASR 出 garbage。這裡的策略是「能救就救、救不了就丟」：
 *   - `Float32Array` → 直接用（不複製，避免高頻路徑多一次配置）。
 *   - `number[]` → 轉成 Float32Array。
 *   - 含非有限值（NaN/±Infinity）→ 該取樣歸零，不丟整塊。
 *   - 其他型別、或長度超過 `MAX_PCM_SAMPLES_PER_CHUNK` → 回傳 `null`。
 */
export function readPcmChunk(value: unknown): Float32Array | null {
  if (!(value instanceof Float32Array)) {
    if (!Array.isArray(value)) return null
    if (value.length === 0 || value.length > MAX_PCM_SAMPLES_PER_CHUNK) return null
    const out = new Float32Array(value.length)
    for (let i = 0; i < value.length; i += 1) {
      const n = value[i]
      out[i] = Number.isFinite(n) ? clampSample(n) : 0
    }
    return out
  }
  if (value.length === 0 || value.length > MAX_PCM_SAMPLES_PER_CHUNK) return null
  // 高頻路徑不逐樣本掃 NaN（1600 個×每秒 10 塊不值得），只在必要時重建：
  // 若呼叫端送來的不是 Float32Array 而是 Float64Array 之類，上面已擋掉。
  return value
}

/** 把取樣限縮到 [-1, 1]；只給 `number[]` 路徑用，Float32Array 原樣回傳。 */
function clampSample(n: number): number {
  if (n > 1) return 1
  if (n < -1) return -1
  return n
}

/** 由取樣數算出毫秒。純函式，方便測試與 log。 */
export function samplesToMs(samples: number, sampleRate: number = SAMPLE_RATE): number {
  return (samples / sampleRate) * 1000
}