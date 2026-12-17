/**
 * 情緒標籤 → Live2D cue 的對照表（計畫 S3、§1.5）。
 *
 * Hermes 的口語軌會在句首帶輕量情緒標籤（例如 `[happy]`）；翻譯管線會把它取出來（`TranslateResult.emotion`）。
 * 這裡只做「標籤文字 → cue」的對應，純函式、無 IO。要調整對應只改這個檔的 `EMOTION_TO_CUE`。
 *
 * 大小寫與前後空白不拘；未知標籤回傳 null，由呼叫端決定要不要維持目前的 cue（不要亂切表情）。
 */

import type { CueId } from '@shared/types'

/** 情緒標籤 → cue。索引一律小寫。 */
const EMOTION_TO_CUE: Readonly<Record<string, CueId>> = {
  happy: 'happy',
  excited: 'happy',
  glad: 'happy',
  worried: 'worried',
  sad: 'worried',
  concern: 'worried',
  teasing: 'teasing',
  smug: 'teasing',
  surprised: 'surprised',
  shock: 'surprised',
  thinking: 'thinking',
  hmm: 'thinking'
}

/** 去掉前後空白與一整對外層方括號（`[happy]` 與 `happy` 視為同一個）。 */
function normalize(tag: string): string {
  let value = tag.trim()
  if (value.startsWith('[') && value.endsWith(']') && value.length >= 2) {
    value = value.slice(1, -1).trim()
  }
  return value.toLowerCase()
}

/**
 * 把句首情緒標籤映射成 cue。
 *
 * @param tag 句首情緒標籤（可含方括號、大小寫不拘）；沒有標籤時傳 null。
 * @returns 對應的 cue；標籤是 null、空字串或不在對照表裡時回傳 null。
 */
export function emotionToCue(tag: string | null): CueId | null {
  if (tag === null) return null
  const key = normalize(tag)
  if (key.length === 0) return null
  return EMOTION_TO_CUE[key] ?? null
}
