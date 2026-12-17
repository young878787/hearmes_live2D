/**
 * 中文句前處理（計畫 §1.4.1）：送翻譯之前清掉不該唸的東西。
 * 純函式：不碰 IO、不 import electron。
 *
 * 規則：
 * - 移除 Markdown 符號、emoji、URL、檔案路徑、行內程式碼；
 * - 取出句首的情緒標籤（例如 `[happy]`）當作 `emotion`，從句子移除；
 * - 處理完只剩標點或空白時 `skippable: true`（不送翻譯，只顯示泡泡）。
 */

export interface PreprocessResult {
  /** 前處理後的中文句（送翻譯的內容）。 */
  text: string
  /** 從句首取出的情緒標籤，例如 `happy`；沒有則為 null。 */
  emotion: string | null
  /** true＝只剩標點或空白：不送翻譯，只顯示泡泡。 */
  skippable: boolean
}

/**
 * 句首情緒標籤：`[happy]`、`[worried]` 之類，單一英文單字。
 * 後面緊接 `(` 時不算（那是 Markdown 連結，例如 `[GitHub](https://…)`），避免把連結文字當情緒。
 */
const LEADING_EMOTION_RE = /^\s*\[([A-Za-z]+)\](?!\()/

/** fenced 程式碼區塊（``` 起、``` 止）。 */
const FENCED_CODE_RE = /```[\s\S]*?```/g

/** 行內程式碼：`...`（不含換行與反引號）。 */
const INLINE_CODE_RE = /`[^`\n]+`/g

/** Markdown 圖片與連結：圖片整個移除，連結只留文字。 */
const MD_LINK_RE = /!?\[([^\]]*)\]\(([^)\s]*)\)/g

/** URL（http(s) 或 www 開頭），遇到空白或常見中英文標點停止。 */
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'()[\]，。！？、；：…」』】～]+/gi

/** Windows 磁碟機路徑：C:\... 或 C:/...。 */
const WIN_PATH_RE = /\b[A-Za-z]:[\\/][^\s]*/g

/** `~/...` 家目錄路徑。 */
const HOME_PATH_RE = /~\/[^\s]*/g

/**
 * Unix 絕對路徑（至少兩段，例如 /Users/demo/notes）。
 * 前一個字元是英數字時不算（避免吃掉 2026/12/17、and/or 這類日期與斜線字）。
 */
const UNIX_PATH_RE = /(?<![\w])\/(?:[^\s/]+\/)+[^\s]*/g

/** 相對路徑：./... 或 ../...。 */
const REL_PATH_RE = /(?:\.\.?\/)[^\s]*/g

/** emoji、修飾符、ZWJ、旗幟等常見範圍。 */
const EMOJI_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{203C}\u{2049}\u{2122}\u{2139}]/gu

/** 行首標題（# ~ ######）。 */
const HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+/gm

/** 行首引用符號（>）。 */
const BLOCKQUOTE_RE = /^[ \t]{0,3}>[ \t]?/gm

/** 行首清單符號（- 、* 、+ 加空白）。 */
const LIST_MARKER_RE = /^[ \t]*[-+*][ \t]+/gm

/** 粗體 **…**（先於斜體處理，避免被單星號規則拆掉）。 */
const BOLD_STAR_RE = /\*\*([^*\n]+)\*\*/g

/** 底線粗體 __…__（兩側相鄰英數字時不算，避免拆散 snake_case）。 */
const BOLD_UNDER_RE = /(?<![\w])__([^_\n]+)__(?![\w])/g

/** 斜體 *…*（兩側相鄰英數字時不算，避免吃掉 2*3*4 這類算式）。 */
const ITALIC_STAR_RE = /(?<![\w])\*([^*\n]+)\*(?!\w)/g

/** 斜體 _…_（兩側相鄰英數字時不算，避免拆散 snake_case）。 */
const ITALIC_UNDER_RE = /(?<![\w])_([^_\n]+)_(?![\w])/g

/** 刪除線 ~~…~~。 */
const STRIKETHROUGH_RE = /~~([^~\n]+)~~/g

/** 連續空白（含全形空白）收斂成單一空格。 */
const MULTI_SPACE_RE = /[ \t\u3000]{2,}/g

/** 是否有可送翻譯的內容：任何字母或數字（含中文字）。 */
const HAS_CONTENT_RE = /[\p{L}\p{N}]/u

/**
 * 前處理一句中文。見檔頭說明。
 */
export function preprocessZh(text: string): PreprocessResult {
  let out = text

  // 1. 句首情緒標籤：先取出，再從句子移除（必須在其他移除之前做）。
  let emotion: string | null = null
  const emotionMatch = LEADING_EMOTION_RE.exec(out)
  if (emotionMatch) {
    emotion = emotionMatch[1].toLowerCase()
    out = out.slice(emotionMatch[0].length)
  }

  // 2. 程式碼：fenced 區塊與行內程式碼整個移除（內容不送翻譯）。
  out = out.replace(FENCED_CODE_RE, ' ')
  out = out.replace(INLINE_CODE_RE, ' ')

  // 3. Markdown 連結與圖片：圖片移除，連結留文字。
  out = out.replace(MD_LINK_RE, (match, linkText: string) => (match.startsWith('!') ? ' ' : linkText))

  // 4. URL 與檔案路徑（先 URL 再路徑，避免路徑規則吃到 URL 裡面；
  //    相對路徑要在 Unix 絕對路徑之前，否則 `./src/a.ts` 會被後面的 `/src/a.ts` 先吃掉一段）。
  out = out.replace(URL_RE, ' ')
  out = out.replace(WIN_PATH_RE, ' ')
  out = out.replace(HOME_PATH_RE, ' ')
  out = out.replace(REL_PATH_RE, ' ')
  out = out.replace(UNIX_PATH_RE, ' ')

  // 5. emoji。
  out = out.replace(EMOJI_RE, '')

  // 6. 行首層級的 Markdown 符號（標題、引用、清單）。
  out = out.replace(HEADING_RE, '')
  out = out.replace(BLOCKQUOTE_RE, '')
  out = out.replace(LIST_MARKER_RE, '')

  // 7. 行內強調符號：只移除成對的標記，保留文字（粗體先於斜體）。
  out = out.replace(BOLD_STAR_RE, '$1')
  out = out.replace(BOLD_UNDER_RE, '$1')
  out = out.replace(ITALIC_STAR_RE, '$1')
  out = out.replace(ITALIC_UNDER_RE, '$1')
  out = out.replace(STRIKETHROUGH_RE, '$1')

  // 8. 收斂空白並 trim。
  out = out.replace(MULTI_SPACE_RE, ' ').trim()

  return { text: out, emotion, skippable: !HAS_CONTENT_RE.test(out) }
}
