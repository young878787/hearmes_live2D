/**
 * 語音標籤校正器（計畫 §1.4；規則出自 docs/guides/voice-tags.md §1、§3.3、§4、§9）。
 * 純函式：不碰 IO、不 import electron。sanitizeJa 通過後接這個，產出可直送 irodori-tts 的文字。
 *
 * 校正規則：
 * - 全形 ［］＜＞／ 轉半形（語音標籤一律半形，伺服器切句才會不切壞，voice-tags §9、§10）；
 * - 自由標籤 `[...]` 內容轉小寫、去頭尾空白、收斂內部空白（TTS 原樣保留標籤內容，不轉小寫）；
 * - 句首沒有語氣標籤時補上預設的 `[cheerful, animated]`（@shared/constants 的 DEFAULT_DELIVERY_TAG）；
 * - 範圍標籤只保留 7 個白名單（RANGE_TAGS），名稱正規化成小寫；不在白名單的整個移除（只留內容）；
 * - 未配對的範圍標籤在結尾補上關閉標籤；多餘的關閉標籤移除；
 * - 移除 `[n]`（舊版換行記號，voice-tags §9）與空標籤；
 * - 巢狀括號 `[[x]]`：移除外層、保留內層（內層會照自由標籤處理）。
 */

import { DEFAULT_DELIVERY_TAG, RANGE_TAGS } from '@shared/constants'

export interface TagCorrectionResult {
  /** 校正後的文字（可直接送 irodori-tts）。 */
  ja: string
  /** 這次被修正的規則（人類可讀的中文清單，供評測工具與 log）；空陣列＝沒有改動。 */
  fixes: string[]
}

/** 白名單查詢用（RANGE_TAGS 是字面量 tuple，includes 需要先放寬型別）。 */
const RANGE_TAG_NAMES: readonly string[] = RANGE_TAGS

/** 全形括號與斜線 → 半形（對應 voice-tags §9 的 NFKC 行為）。 */
const FULLWIDTH_MAP: ReadonlyArray<readonly [string, string]> = [
  ['［', '['],
  ['］', ']'],
  ['＜', '<'],
  ['＞', '>'],
  ['／', '/']
]

/** 範圍標籤的開／關形式：`<name>`、`</name>`（名稱只允許英文與數字，前後不許空白）。 */
const RANGE_TAG_RE = /^<(\/?)([A-Za-z][A-Za-z0-9]*)>/

type TokenKind = 'text' | 'free' | 'range-open' | 'range-close'

interface Token {
  kind: TokenKind
  /** 自由標籤的內容、範圍標籤的名稱（原始大小寫）。 */
  value: string
  /** 原始比對到的文字（含括號），供修正訊息顯示。 */
  raw: string
}

/** s[start] 必須是 `[`；回傳巢狀平衡的匹配 `]` 位置，找不到回傳 -1。 */
function matchBracket(s: string, start: number): number {
  let depth = 0
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === '[') depth += 1
    else if (s[i] === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** 把文字切成自由標籤、範圍標籤與純文字；巢狀方括號移除外層、遞迴處理內層。 */
function tokenize(s: string, state: { nested: boolean }): Token[] {
  const tokens: Token[] = []
  let buffer = ''
  let i = 0
  const flush = (): void => {
    if (buffer.length > 0) {
      tokens.push({ kind: 'text', value: buffer, raw: buffer })
      buffer = ''
    }
  }
  while (i < s.length) {
    const ch = s[i]
    if (ch === '[') {
      const close = matchBracket(s, i)
      if (close === -1) {
        // 沒有閉合：當成一般文字。
        buffer += ch
        i += 1
        continue
      }
      const inner = s.slice(i + 1, close)
      if (/[[\]]/.test(inner)) {
        // 巢狀括號：移除外層，內層當作新的輸入處理。
        flush()
        state.nested = true
        tokens.push(...tokenize(inner, state))
        i = close + 1
        continue
      }
      flush()
      tokens.push({ kind: 'free', value: inner, raw: s.slice(i, close + 1) })
      i = close + 1
    } else if (ch === '<') {
      const match = RANGE_TAG_RE.exec(s.slice(i))
      if (match) {
        flush()
        const name = match[2]
        tokens.push({
          kind: match[1] === '/' ? 'range-close' : 'range-open',
          value: name,
          raw: match[0]
        })
        i += match[0].length
      } else {
        buffer += ch
        i += 1
      }
    } else {
      buffer += ch
      i += 1
    }
  }
  flush()
  return tokens
}

/**
 * 校正一句日文＋語音標籤。見檔頭說明。
 */
export function correctTags(input: string): TagCorrectionResult {
  const fixes: string[] = []

  // 1. 全形括號與斜線轉半形。
  let text = input
  let hasFullwidth = false
  for (const [full, half] of FULLWIDTH_MAP) {
    if (text.includes(full)) {
      hasFullwidth = true
      text = text.split(full).join(half)
    }
  }
  if (hasFullwidth) fixes.push('全形括號轉半形')

  // 2. 切成 token（巢狀括號在過程中被攤平）。
  const state = { nested: false }
  const tokens = tokenize(text, state)
  if (state.nested) fixes.push('移除巢狀括號')

  // 3. 組回文字：自由標籤小寫化、範圍標籤白名單與配對。
  const parts: string[] = []
  const openStack: string[] = []
  for (const token of tokens) {
    if (token.kind === 'text') {
      parts.push(token.value)
      continue
    }
    if (token.kind === 'free') {
      const content = token.value.trim()
      if (content.length === 0) {
        fixes.push(`移除空標籤 ${token.raw}`)
        continue
      }
      if (content.toLowerCase() === 'n') {
        fixes.push(`移除 ${token.raw}`)
        continue
      }
      const canonical = `[${content.toLowerCase().replace(/\s+/g, ' ')}]`
      if (canonical !== token.raw) fixes.push(`自由標籤轉小寫 ${token.raw}→${canonical}`)
      parts.push(canonical)
      continue
    }
    const name = token.value.toLowerCase()
    if (!RANGE_TAG_NAMES.includes(name)) {
      // 不在白名單：標籤移除，內容當一般文字保留（voice-tags §9：不是專用 token，會被唸出或忽略）。
      fixes.push(`移除非白名單範圍標籤 ${token.raw}`)
      continue
    }
    if (token.kind === 'range-open') {
      if (token.raw !== `<${name}>`) fixes.push(`範圍標籤名稱正規化 ${token.raw}→<${name}>`)
      openStack.push(name)
      parts.push(`<${name}>`)
    } else {
      const idx = openStack.lastIndexOf(name)
      if (idx === -1) {
        fixes.push(`移除多餘的關閉標籤 ${token.raw}`)
        continue
      }
      openStack.splice(idx, 1)
      parts.push(`</${name}>`)
    }
  }

  // 4. 未關閉的範圍標籤：結尾依反順序補上關閉標籤（開了就要關，voice-tags §4）。
  for (let i = openStack.length - 1; i >= 0; i -= 1) {
    parts.push(`</${openStack[i]}>`)
    fixes.push(`補上未關閉的範圍標籤 </${openStack[i]}>`)
  }

  // 5. 句首沒有語氣標籤（自由標籤）時補預設的。
  //    註：事件標籤與語氣標籤都是 `[...]`，無法可靠區分，句首有 `[` 就視為已有標籤。
  let ja = parts.join('')
  if (ja.trim().length > 0 && !ja.trimStart().startsWith('[')) {
    const tag = `[${DEFAULT_DELIVERY_TAG}]`
    ja = tag + ja
    fixes.push(`句首補預設語氣標籤 ${tag}`)
  }

  return { ja, fixes }
}
