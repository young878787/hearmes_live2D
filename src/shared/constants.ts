/**
 * 管線常數。數值來自計畫書 §1.4、§1.7 與總體計畫；改數值要同步改 coding-style 與相關 ADR。
 * 純常數，任何程序都可 import。
 */

import type { AppMode } from './types'

/** 第一句搶快：滿幾個中文字就切出（§1.7 手段 1）。 */
export const FIRST_SENTENCE_MIN_CHARS = 12

/** 一句最多幾個字；超過還沒有句末標點就找停頓處切開，避免翻譯輸出被截斷、久久沒有聲音。 */
export const MAX_SEGMENT_CHARS = 80

/** 翻譯一句的逾時（秒 → 毫秒）。逾時就放棄這句，不出聲（使用者 2026-12-17 確認）。 */
export const TRANSLATE_TIMEOUT_MS = 8_000

/** irodori-tts 合成一句的逾時（毫秒）。 */
export const TTS_TIMEOUT_MS = 8_000

/** 同時送到遠端的請求數上限，避免 GPU 塞車（§1.4）。 */
export const TTS_MAX_CONCURRENCY = 2

/** 沒有語音多久就播過場音（毫秒）。 */
export const FILLER_IDLE_MS = 800

/**
 * 播過一條過場音之後的冷卻時間（毫秒，從那條播完起算，跨輪也算）：冷卻中不播。
 * Hermes 常連續呼叫工具，沒有冷卻會一直重複（使用者 2026-12-17 回報 32 秒內播了 12 條）。
 */
export const FILLER_COOLDOWN_MS = 20_000

/** 確認氣泡沒人回答多久就當拒絕（毫秒，使用者 2026-12-17 決定 2 分鐘）。 */
export const APPROVAL_TIMEOUT_MS = 2 * 60 * 1000

/** 閒置多久後重新預熱連線（毫秒，§1.7 手段 4）。 */
export const PREWARM_IDLE_MS = 5 * 60 * 1000

/** 距上次和 Hermes 對話多久就換新的 session（毫秒，使用者 2026-12-18 決定 6 小時）。 */
export const SESSION_IDLE_MS = 6 * 60 * 60 * 1000

/** R7 的首音延遲門檻（毫秒）。超過不放寬，回報各段耗時由使用者決定。 */
export const FIRST_AUDIO_BUDGET_MS = 1_500

/** log 檔保留幾天；啟動時刪掉更舊的（`src/main/logfile.ts`）。 */
export const LOG_RETENTION_DAYS = 14

/** 翻譯時帶進 user 訊息的前文句數上限（§1.4.1）。 */
export const TRANSLATE_CONTEXT_SENTENCES = 3

/** 補在句首的預設語氣標籤（使用者 2026-12-17 確認）。 */
export const DEFAULT_DELIVERY_TAG = 'cheerful, animated'

/** irodori-tts 範圍標籤白名單（voice-tags §4，只有這 7 個）。 */
export const RANGE_TAGS = [
  'soft',
  'whisper',
  'slow',
  'fast',
  'forceful',
  'emphasis',
  'stress'
] as const

/** 四種模式的中文標籤（托盤選單與 UI 共用）。 */
export const MODE_LABELS: Record<AppMode, string> = {
  full: '語音＋角色',
  visual: '僅角色（氣泡文字）',
  voice: '僅語音',
  muted: '靜音待機'
}

/** 托盤選單的顯示順序。 */
export const MODE_ORDER: AppMode[] = ['full', 'visual', 'voice', 'muted']

// ── 收音管線（Renderer → utility 的 PCM 契約）────────────────────────────
//
// 這三個常數住在 shared 而不是 `src/utility/constants.ts`：Renderer 也要用
// （送出 PCM 塊），但依賴方向不允許 renderer import utility。正本只有一份。

/** 全管線統一取樣率：VAD、ASR、Smart Turn 的模型輸入都是 16k mono。 */
export const SAMPLE_RATE = 16_000

/** 一次從 MessagePort 送進 utility 的 PCM 塊長（取樣數）。1600 = 100ms。 */
export const PCM_CHUNK_SAMPLES = 1_600

/** PCM 塊的型別標記：Float32、單聲道、[-1, 1]。 */
export const PCM_FLOAT32 = true

/**
 * 覆寫模型根目錄的環境變數（只有路徑，不是機密）。
 * Main 用 `utilityProcess.fork()` 的 `env` 傳給 utility；utility 端正本在
 * `src/utility/constants.ts`（那裏會重新匯出這一份），避免兩邊字串不同步。
 */
export const MODELS_ROOT_ENV = 'HERMES_MODELS_ROOT'
