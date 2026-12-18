/**
 * 語音辨識文字的小工具。純函式：utility 用來判斷「有沒有內容」，Main 用來串接與過濾。
 */

/** 中英數字等「需要空白隔開」的字元。 */
const WORD_CHAR = /[0-9A-Za-z]/

/** 整段只剩語氣詞、標點或空白（使用者 2026-12-18 決定的清單）。 */
const ONLY_INTERJECTIONS = /^[嗯呃啊喔哦欸唔\s\p{P}]*$/u

/**
 * 兩段文字相連時要不要補空白：兩側都是中文就直接相連，有一邊是英文或數字才補空白。
 * 全用空白串接會把中文切碎（「幫我查 一下台北的天氣」），影響遠端斷句與翻譯品質。
 */
export function needsSpace(before: string, after: string): boolean {
  const head = before.charAt(before.length - 1)
  const tail = after.charAt(0)
  if (head === '' || tail === '') return false
  return WORD_CHAR.test(head) || WORD_CHAR.test(tail)
}

/** 把分段的文字串成一句；空的段略過。 */
export function joinSpoken(parts: readonly string[]): string {
  let out = ''
  for (const part of parts) {
    if (needsSpace(out, part)) out += ' '
    out += part
  }
  return out.trim()
}

/** 有沒有語氣詞以外的字；「嗯」「啊」或辨識不出字都是 false。 */
export function hasWords(text: string): boolean {
  return !ONLY_INTERJECTIONS.test(text)
}
