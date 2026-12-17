/**
 * 網域型別：Main、Utility、Renderer 共用的資料契約。
 * 這個檔案必須保持「純型別、無 IO、無 electron import」，Renderer 才能類型檢查。
 */

/** Live2D 動作提示。對應 `src/renderer/live2d/motions.json`（計畫 §1.5）。 */
export type CueId =
  | 'idle'
  | 'focus'
  | 'thinking'
  | 'happy'
  | 'worried'
  | 'teasing'
  | 'surprised'
  | 'listening'
  | 'sleepy'

/** 四種顯示模式（托盤切換）。full＝語音＋角色、visual＝僅角色、voice＝僅語音、muted＝靜音待機。 */
export type AppMode = 'full' | 'visual' | 'voice' | 'muted'

/** 一輪對話（Hermes run）的狀態。 */
export type RunState = 'idle' | 'running' | 'stopping' | 'error'

/** 一句話：中文泡泡與語音的最小單位。 */
export interface Utterance {
  /** 打斷編號。epoch 不同的封包一律丟棄（計畫 §2.2、S7）。 */
  epoch: number
  /** 同一 epoch 內的句序，從 0 起算。播放佇列依 (epoch, seq) 排序。 */
  seq: number
  /** 中文原句（泡泡顯示的內容）。 */
  text: string
}

/** 雙軌輸出中的視覺軌：只進卡片、不送 TTS（總體計畫 §3.1）。 */
export interface VisualCard {
  id: string
  kind: 'code' | 'list' | 'text'
  title?: string
  /** 原始內容（程式碼、清單項目或長文）。 */
  body: string
  /** code 區塊的語言標記，例如 `python`。 */
  lang?: string
}

/** 翻譯結果（中文句 → 日文＋語音標籤）。 */
export interface TranslateResult {
  /** 日文台詞（含標籤），已通過後處理。 */
  ja: string
  /** 從中文句首取出的情緒標籤，例如 `happy`；沒有則為 null。 */
  emotion: string | null
  /** 送翻譯與收到的耗時（毫秒），供 §1.7 各段耗時統計。 */
  elapsedMs: number
}

/** 一句話的合成請求（Main → irodori-tts）。 */
export interface SpeechRequest {
  epoch: number
  seq: number
  /** 日文台詞＋標籤。 */
  text: string
}

/** 一句話的合成結果。 */
export interface SpeechResult {
  epoch: number
  seq: number
  wav: ArrayBuffer
  durationMs: number
  elapsedMs: number
}

/** §1.7 首音延遲各段時間戳。缺段的值是 undefined，不補 0。 */
export interface LatencyStamps {
  epoch: number
  seq: number
  /** Hermes 首字抵達。 */
  firstDeltaMs?: number
  /** 第一句切出。 */
  firstSentenceMs?: number
  /** 翻譯完成。 */
  translatedMs?: number
  /** TTS 回傳。 */
  synthesizedMs?: number
  /** 開始播放。 */
  playedMs?: number
}
