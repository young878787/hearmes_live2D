/**
 * 管線常數。數值來自計畫書 §1.4、§1.7 與總體計畫；改數值要同步改計畫書。
 * 純常數，任何程序都可 import。
 */

import type { AppMode } from './types'

/** 第一句搶快：滿幾個中文字就切出（§1.7 手段 1）。 */
export const FIRST_SENTENCE_MIN_CHARS = 12

/** 翻譯一句的逾時（秒 → 毫秒）。逾時就放棄這句，不出聲（使用者 2026-12-17 確認）。 */
export const TRANSLATE_TIMEOUT_MS = 8_000

/** irodori-tts 合成一句的逾時（毫秒）。 */
export const TTS_TIMEOUT_MS = 8_000

/** 同時送到遠端的請求數上限，避免 GPU 塞車（§1.4）。 */
export const TTS_MAX_CONCURRENCY = 2

/** 沒有語音多久就播過場音（毫秒）。 */
export const FILLER_IDLE_MS = 800

/** VAD 偵測到持續人聲多久就觸發 Barge-in（毫秒，S7）。 */
export const BARGE_IN_SPEECH_MS = 200

/** 閒置多久後重新預熱連線（毫秒，§1.7 手段 4）。 */
export const PREWARM_IDLE_MS = 5 * 60 * 1000

/** R7 的首音延遲門檻（毫秒）。超過不放寬，回報各段耗時由使用者決定。 */
export const FIRST_AUDIO_BUDGET_MS = 1_500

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
