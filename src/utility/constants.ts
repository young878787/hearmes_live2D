/**
 * 語音管線常數：模型路徑、取樣率、窗長與各種門檻全部集中在這裡，方便調整。
 * 純常數、純函式，不 import electron、不打網路；Main 與 utility 都可讀。
 *
 * 數值來源：總體計畫 §2.1（四階段收音管線）、計畫書 §4 的風險項，
 * 以及各模型的官方規格（Silero VAD、sherpa-onnx Zipformer、Smart Turn v3）。
 */

import { join } from 'node:path'

// 取樣率、PCM 塊長與模型根目錄環境變數的正本在 `@shared/constants`
// （Renderer 與 Main 也要用，依賴方向不允許 utility import main），
// 這裡先 import 再重新匯出：`export … from` 不會在本地建立綁定，
// 而下面的 `resolveModelsRoot()` 要用 `MODELS_ROOT_ENV` 當預設值。
import { MODELS_ROOT_ENV, PCM_CHUNK_SAMPLES, PCM_FLOAT32, SAMPLE_RATE } from '@shared/constants'

export { MODELS_ROOT_ENV, PCM_CHUNK_SAMPLES, PCM_FLOAT32, SAMPLE_RATE }

// ── Silero VAD（總體計畫 §2.1 第 2 階段）───────────────────────────────

/**
 * Silero VAD 的窗長（取樣數）。Silero v5 在 16k 下固定吃 512 或 256；
 * sherpa-onnx 的 SileroVadModelConfig.windowSize 只接受 512/256/128/64。
 */
export const VAD_WINDOW_SAMPLES = 512

/** 判定為人聲的最低後驗機率。調到 0.7 連「等一下」都偵測不到（2026-12-18 用合成語音實測）。 */
export const VAD_THRESHOLD = 0.6

/** 語句前後至少要有多少音訊才算一段語音（秒）。太短的咳嗽不會觸發。 */
export const VAD_MIN_SPEECH_SEC = 0.25

/**
 * 多短的靜音就把語句切開（秒）。這個值同時決定「短停頓」的偵測粒度：
 * 設定越小，pipeline 越快拿到語句邊界去跑 Smart Turn，但句中換氣也會被切開：
 * 門檻 0.6 配 0.25 秒時，Smart Turn 會在換氣處誤判講完，一句話被送出兩次。
 */
export const VAD_MIN_SILENCE_SEC = 0.35

/** 單句最長允許多長（秒）。超過就強制切開，避免串流記憶體無限成長。 */
export const VAD_MAX_SPEECH_SEC = 30

/** VAD 內部環形緩衝的秒數（sherpa-onnx 建 Vad 時要吃這個值）。 */
export const VAD_BUFFER_SECONDS = 60

// ── 串流 ASR（總體計畫 §2.1 第 3 階段）─────────────────────────────────

/** ASR 模型檔名，對應 `Luigi/x-asr-zh-tw-en-streaming-ft75m` 的 repo 內容。 */
export const ASR_FILES = {
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.onnx',
  joiner: 'joiner.int8.onnx',
  tokens: 'tokens.txt'
} as const

/** VAD 沒有確認過的辨識文字，多久沒變化就丟掉（毫秒）。 */
export const UNCONFIRMED_TEXT_MS = 2000

/** Zipformer 串流模型的特徵維度（kaldi fbank）。 */
export const ASR_FEATURE_DIM = 80

/** sherpa-onnx 的解碼方式；`greedy_search` 是本專案要的最低延遲選項。 */
export const ASR_DECODING_METHOD = 'greedy_search'

/**
 * 是否讓 sherpa-onnx 自己判句末。本專案關掉它：輪次結束交給 Smart Turn
 * （總體計畫 §2.1 第 4 階段），避免兩套斷句邏輯互相打架。
 */
export const ASR_ENABLE_ENDPOINT = false

// ── Smart Turn（總體計畫 §2.1 第 4 階段）───────────────────────────────

/** Smart Turn v3 的模型檔名（CPU int8 版，8MB）。 */
export const SMART_TURN_FILE = 'smart-turn-v3.2-cpu.onnx'

/**
 * Smart Turn 單次吃多少音訊（秒）。模型輸入窗固定 8 秒（128000 取樣），
 * 不足時在**前端補零**，讓語音貼齊窗尾（見 `mel.ts` 的 `fitWindow`）。
 */
export const SMART_TURN_WINDOW_SEC = 8

/** 講完的機率超過這個值就判定輪次結束。 */
export const SMART_TURN_THRESHOLD = 0.5

/** ONNX 模型的輸入／輸出名稱（pipecat `inference.py` 的契約）。 */
export const SMART_TURN_INPUT_NAME = 'input_features'
export const SMART_TURN_OUTPUT_NAME = 'logits'

// ── 收音管線的時序門檻 ────────────────────────────────────────────────

/**
 * VAD 偵測到多短的靜音後，就送最近 ≤ 8 秒音訊進 Smart Turn 探測（毫秒）。
 * 這就是「短停頓」的定義；太早探測會浪費算力，太晚會拖到 R6 的 500ms 門檻。
 */
export const TURN_PROBE_SILENCE_MS = 300

/** 兩次 Smart Turn 探測之間的最短間隔（毫秒），避免長停頓裡每 100ms 打一次模型。 */
export const TURN_PROBE_COOLDOWN_MS = 400

/**
 * Smart Turn 模型缺席時退回的靜音門檻（毫秒）。
 * 總體計畫 §2.1 第 4 點提到「傳統 VAD 只能靠靜音超過 1.5 秒判斷說完」。
 */
export const FALLBACK_SILENCE_MS = 1_500

/** 語音短於這個長度就不跑 Smart Turn（毫秒），直接等靜音門檻。 */
export const TURN_MIN_SPEECH_MS = 400

/** 靜音超過這個長度就無條件結算這輪（毫秒），避免模型一直判「沒講完」。 */
export const TURN_HARD_TIMEOUT_MS = 6_000

// ── 模型路徑 ──────────────────────────────────────────────────────────

/** 各模型的子資料夾名稱，與 `.gitignore`、`scripts/fetch-assets.mjs` 一致。 */
export const MODEL_DIRS = {
  vad: 'vad',
  asr: 'asr',
  smartTurn: 'smart-turn'
} as const

/** 預設模型根目錄（相對於 app 根目錄）。可用 `start` 訊息或環境變數覆寫。 */
export const DEFAULT_MODELS_ROOT = 'models'

/**
 * 組出模型檔的絕對路徑。`root` 已解析過（見 `resolveModelsRoot`）。
 * 純函式，方便測試。
 */
export function modelPath(root: string, ...parts: string[]): string {
  return join(root, ...parts)
}

/**
 * 解析模型根目錄：環境變數優先，否則用 app 根目錄下的 `models/`。
 *
 * app 根目錄的推斷方式：從 bundle 所在目錄往上找有 `package.json` 且 name 對得上的資料夾；
 * 找不到就退回 `process.cwd()`。pure enough，不打網路、不讀檔以外的東西。
 */
export function resolveModelsRoot(
  cwd: string = process.cwd(),
  envRoot: string | undefined = process.env[MODELS_ROOT_ENV]
): string {
  if (envRoot && envRoot.trim() !== '') return envRoot
  return join(cwd, DEFAULT_MODELS_ROOT)
}