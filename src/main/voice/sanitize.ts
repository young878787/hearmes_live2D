/**
 * 日文輸出後處理（計畫 §1.4.1）：把模型回傳的原始文字清理成可送 TTS 的一句。
 * 純函式：不碰 IO、不 import electron。通過後再交給標籤校正器（tags.ts）。
 *
 * 規則：
 * - 只取第一個非空行；
 * - 去掉外層引號、``` 程式碼框、`ja:`／`日文：` 之類的前綴；
 * - 結果裡沒有任何平假名或片假名就回傳失敗（擋住模型原樣回傳中文；
 *   極短、全漢字的日文如「了解。」也會被拒，這是刻意的取捨，見計畫 §4）。
 */

export type SanitizeJaResult = { ok: true; ja: string } | { ok: false; reason: string }

/** 跨行 fenced 程式碼區塊：``` 起、``` 止（含未閉合時取到結尾）。 */
const FENCED_BLOCK_RE = /```[^\n]*\n([\s\S]*?)(?:```|$)/

/** 殘留的 ``` 標記（含單行內貼出來的 ```文字```）。 */
const FENCE_MARKER_RE = /```/g

/** `ja:`、`日文：`、`日本語:` 之類的前綴（可疊多層）。 */
const LANGUAGE_PREFIX_RE = /^(?:ja|jp|japanese|日文|日語|日本語)\s*[:：]\s*/i

/** 外層引號：成對才剝，由外而內剝到沒有一層為止。 */
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['「', '」'],
  ['『', '』'],
  ['\u201C', '\u201D'],
  ['\u2018', '\u2019'],
  ['"', '"'],
  ["'", "'"]
]

/** 平假名、片假名（含半形片假名）。 */
const KANA_RE = /[\u3040-\u30FF\uFF66-\uFF9F]/

/** 去掉一層外層引號；沒有成對引號就原樣回傳。 */
function stripOuterQuotes(line: string): string {
  let out = line
  for (let i = 0; i < 3; i += 1) {
    const trimmed = out.trim()
    if (trimmed.length < 2) break
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    const pair = QUOTE_PAIRS.find(([open, close]) => open === first && close === last)
    if (!pair) break
    out = trimmed.slice(1, -1)
  }
  return out
}

/**
 * 清理模型回傳的原始文字。見檔頭說明。
 */
export function sanitizeJa(raw: string): SanitizeJaResult {
  // 1. 移除 fenced 程式碼區塊與殘留的 ``` 標記。
  let text = raw.replace(FENCED_BLOCK_RE, '$1')
  text = text.replace(FENCE_MARKER_RE, '')

  // 2. 只取第一個非空行。
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  if (line === undefined) return { ok: false, reason: '輸出是空的' }

  // 3. 去掉 `ja:`／`日文：` 之類的前綴（模型偶爾會疊兩層，最多剝 3 次）。
  let current = line
  for (let i = 0; i < 3; i += 1) {
    const next = current.replace(LANGUAGE_PREFIX_RE, '')
    if (next === current) break
    current = next
  }

  // 4. 去掉外層引號，再 trim。
  const ja = stripOuterQuotes(current).trim()
  if (ja.length === 0) return { ok: false, reason: '輸出是空的' }

  // 5. 沒有任何假名 → 失敗（擋住原樣回傳中文或純英文）。
  if (!KANA_RE.test(ja)) {
    return { ok: false, reason: '結果沒有任何平假名或片假名（可能原樣回傳了中文或英文）' }
  }

  return { ok: true, ja }
}
