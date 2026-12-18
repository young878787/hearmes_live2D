/**
 * 中文斷句器（計畫 §1.4、§1.7 手段 1；總體計畫 §3.2「第一句搶快策略」）。
 * 純邏輯＋狀態物件：不碰 IO、不 import electron，Hermes 的 delta 直接餵進來。
 *
 * 規則：
 * - **第一句搶快**：遇到第一個 `，`、`、`、`。`、`！`、`？` 就切；整段都還沒有標點、
 *   但已經累積滿 `FIRST_SENTENCE_MIN_CHARS`（12）個字也切。這兩種切出來都是 `last: false`。
 *   字數切點如果落在非中日文字的字組中間（英文單字、數字、檔名），會**往後退到最近的可切點**
 *   （空白或中日文字之後），避免把 `src/main.py` 切成 `src/mai`＋`n.py`；退無可退就不切。
 * - **後續句子**：依 `。`、`！`、`？`、`；`、`～`、換行與句尾的 `…` 切，逗號不切；
 *   這些切出來是 `last: true`。數字範圍的 `～`（`3～5`）不切。
 * - **太長就切**：`MAX_SEGMENT_CHARS`（80）個字內都沒有句末，就切在其中最後一個 `，`、`、`；
 *   沒有停頓標點就切在最後一個可切點（`last: false`）。
 * - 切出來的句子**保留句末標點**（TTS 要靠標點判語調），只去掉頭尾空白；
 *   以換行切開的句子在句尾留一個換行，泡泡才分得出段落。
 * - 只剩空白或標點的片段不產生句子（例如串流開頭就是 `。`）。
 *
 * 半形標點的取捨（重要）：
 * - `.`、`,`、`!`、`?` 分別對應全形的句末與停頓，但半形符號也出現在小數點（`3.14`）、
 *   英文縮寫（`Mr.`）、檔名（`a.ts`）裡面，切下去會把句子切壞。
 * - 這裡採保守判斷：**前後相鄰字元都是中日文字**才認它是標點，其他一律當內容；
 *   句末的 `.`、`!`、`?` 另外接受「前面是中日文字、後面是空白」（`先這樣. 再來`）。
 *   換句話說：寧可晚切，也不要切壞。
 */

import { FIRST_SENTENCE_MIN_CHARS, MAX_SEGMENT_CHARS } from '@shared/constants'

export interface Segment {
  /** 這一句的文字（已經去掉頭尾空白，句末標點保留）。 */
  text: string
  /** true＝這一句以句末標點結尾（目前已知的最後一句）；false＝搶快切出來的前段，後面還有。 */
  last: boolean
}

export interface Segmenter {
  /** 餵進新收到的字（Hermes 的 delta），回傳這次可以送翻譯的完整句。 */
  push(delta: string): Segment[]
  /** 串流結束：把還留在緩衝裡的字全部送出去（`last: true`）。沒有剩餘就回傳空陣列。 */
  flush(): Segment[]
  /** 清空緩衝（barge-in 開新的一輪時用）。 */
  reset(): void
}

/** 句末標點（全形）：任何時候遇到都切，切出來是 `last: true`。 */
const SENTENCE_ENDS = new Set(['。', '！', '？', '；', '\n'])

/** 波浪號：句末，但夾在數字中間（`3～5`）是範圍。 */
const TILDE = '～'

/** 停頓標點（全形）：只有第一句搶快時才切，切出來是 `last: false`。 */
const CLAUSE_ENDS = new Set(['，', '、'])

/** 句尾省略號：只有後續句子才當句末（第一句搶快不等它）。 */
const ELLIPSIS = '…'

/** 半形句末標點，分別對應全形的 `。`、`！`、`？`。 */
const HALF_SENTENCE_ENDS = new Set(['.', '!', '?'])

/** 半形停頓標點，對應全形的 `，`（只有第一句搶快時才切）。 */
const HALF_CLAUSE_END = ','

/** 中日文字（含擴展 A 區與相容區、平假名、片假名）：半形標點的保守判斷用。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/u

/** 有內容＝任何字母或數字（含中日文字）；只剩空白或標點的片段不產生句子。 */
const HAS_CONTENT_RE = /[\p{L}\p{N}]/u

/** 一個切點。 */
interface Cut {
  /** 切點位置（不含），也就是這一段在緩衝裡佔的長度。 */
  end: number
  /** 這一段是否以句末標點結尾。 */
  last: boolean
}

/** 半形標點是不是真的標點：前後相鄰字元都要是中日文字（見檔頭的取捨說明）。 */
function isPunctuationBetweenCjk(text: string, index: number): boolean {
  const prev = index > 0 ? text[index - 1] : ''
  const next = index + 1 < text.length ? text[index + 1] : ''
  if (prev.length === 0 || next.length === 0) return false
  return CJK_RE.test(prev) && CJK_RE.test(next)
}

/** 半形句末標點後面是空白（前面仍要是中日文字）：`先這樣. 再來`。 */
function isSentenceEndBeforeSpace(text: string, index: number): boolean {
  return index > 0 && CJK_RE.test(text[index - 1]) && /\s/.test(text[index + 1] ?? '')
}

/** `～` 是不是句末。前面是數字時要等下一個字才知道是不是範圍。 */
function isTildeEnd(text: string, index: number): boolean {
  if (!/\d/.test(text[index - 1] ?? '')) return true
  const next = text[index + 1]
  return next !== undefined && !/\d/.test(next)
}

/**
 * 字數切點能不能落在這裡：**切點前一個字**是空白或中日文字才可以。
 *
 * 前一個字是其他字元（英文字母、數字、`/`、`.` 等）代表切點落在字組中間，切下去會把單字、
 * 數字或檔名切成兩半，翻譯與 TTS 都會拿到破字。只看切點左邊、不看右邊，是為了讓
 * 「逐字餵入」與「一次整段餵入」得到相同結果（右邊的字在兩種餵法下不一定已經收到）。
 */
function isSafeLengthCut(text: string, end: number): boolean {
  const prev = text[end - 1]
  if (/\s/.test(prev)) return true
  return CJK_RE.test(prev)
}

/**
 * 沒有標點時的搶快切點：湊滿 `FIRST_SENTENCE_MIN_CHARS` 個非空白字就切。
 * 只對第一句生效；切點落在第 12 個非空白字之後，所以逐字餵入與一次整段餵入結果相同。
 * 切點會先往後退到最近的可切點（見 `isSafeLengthCut`）；退到 0 表示整段都是同一個字組，不切。
 */
function findLengthCut(text: string, firstSentence: boolean): Cut | null {
  if (!firstSentence) return null
  let count = 0
  let index = 0
  let end = 0
  for (const ch of text) {
    index += ch.length
    if (/\s/.test(ch)) continue
    count += 1
    if (count >= FIRST_SENTENCE_MIN_CHARS) {
      end = index
      break
    }
  }
  // 往後退：每次少一個字，直到切點前是空白或中日文字。代理對不會被切開，
  // 因為孤立的代理對既不是空白也不是中日文字，一定會繼續往前退。
  while (end > 0 && !isSafeLengthCut(text, end)) end -= 1
  if (end === 0) return null
  return { end, last: false }
}

/** 找標點切點：回傳第一個符合規則的標點位置；沒有就回傳 null。 */
function findPunctuationCut(text: string, firstSentence: boolean): Cut | null {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (SENTENCE_ENDS.has(ch)) return { end: i + 1, last: true }
    if (ch === TILDE && isTildeEnd(text, i)) return { end: i + 1, last: true }
    if (ch === ELLIPSIS && !firstSentence) return { end: i + 1, last: true }
    if (firstSentence && CLAUSE_ENDS.has(ch)) return { end: i + 1, last: false }
    const halfSentence = HALF_SENTENCE_ENDS.has(ch)
    if (!halfSentence && !(firstSentence && ch === HALF_CLAUSE_END)) continue
    // 半形符號要先確認前後都是中日文字，否則當內容（小數點、Mr.、檔名）。
    if (!isPunctuationBetweenCjk(text, i) && !(halfSentence && isSentenceEndBeforeSpace(text, i))) continue
    return halfSentence ? { end: i + 1, last: true } : { end: i + 1, last: false }
  }
  return null
}

/** 前 `MAX_SEGMENT_CHARS` 個字在字串裡佔的長度；不足就是整段。 */
function segmentLimit(text: string): number {
  let end = 0
  let count = 0
  for (const ch of text) {
    if (count === MAX_SEGMENT_CHARS) break
    end += ch.length
    count += 1
  }
  return end
}

/**
 * 太長的切點：優先切在上限內最後一個停頓標點，其次是上限內最後一個可切點；
 * 都沒有（例如超長網址）就往後找第一個可切點。
 */
function findOverflowCut(text: string, limit: number): Cut | null {
  for (let end = limit; end > 0; end -= 1) {
    if (CLAUSE_ENDS.has(text[end - 1])) return { end, last: false }
  }
  for (let end = limit; end > 0; end -= 1) {
    if (isSafeLengthCut(text, end)) return { end, last: false }
  }
  for (let end = limit + 1; end <= text.length; end += 1) {
    if (isSafeLengthCut(text, end)) return { end, last: false }
  }
  return null
}

function earliest(a: Cut | null, b: Cut | null): Cut | null {
  if (a === null) return b
  if (b === null) return a
  return a.end <= b.end ? a : b
}

/**
 * 找緩衝裡**最早**的切點：標點切點與 12 字搶快切點取先到的那一個；上限內都沒有才輪到太長的切點。
 *
 * 取最早而不是「標點優先」，為了讓逐字餵入與一次整段餵入結果一致：整段餵時，
 * 如果 12 字的切點比後面的標點早，也照樣先切，才不會因為 delta 大小不同而切出不一樣的句子。
 *
 * 每次 push 都重掃整個緩衝（不記憶掃過的位置）：半形標點要看相鄰字元、`…` 要看是不是
 * 第一句，快取容易出錯；句子本來就短，重掃的成本可以忽略。
 */
function findCut(text: string, firstSentence: boolean): Cut | null {
  const cut = earliest(findPunctuationCut(text, firstSentence), findLengthCut(text, firstSentence))
  const limit = segmentLimit(text)
  if (text.length <= limit || (cut !== null && cut.end <= limit)) return cut
  return earliest(cut, findOverflowCut(text, limit))
}

/**
 * 建立中文斷句器。每輪對話（每個 epoch）用一個，barge-in 時呼叫 `reset()`。
 */
export function createSegmenter(): Segmenter {
  /** 已經收到但還沒切出去的文字。 */
  let buffer = ''
  /** 第一句是否已經切出去；true＝之後只認句末標點。 */
  let firstDone = false

  return {
    push(delta: string): Segment[] {
      if (delta.length === 0) return []
      buffer += delta
      const out: Segment[] = []
      for (;;) {
        const cut = findCut(buffer, !firstDone)
        if (cut === null) break
        // 每輪至少吃掉一個字元，不會無限迴圈。
        const raw = buffer.slice(0, cut.end)
        const text = raw.trim()
        buffer = buffer.slice(cut.end)
        if (!HAS_CONTENT_RE.test(text)) continue
        out.push({ text: raw.endsWith('\n') ? `${text}\n` : text, last: cut.last })
        firstDone = true
      }
      return out
    },

    flush(): Segment[] {
      const text = buffer.trim()
      buffer = ''
      if (!HAS_CONTENT_RE.test(text)) return []
      firstDone = true
      return [{ text, last: true }]
    },

    reset(): void {
      buffer = ''
      firstDone = false
    }
  }
}
