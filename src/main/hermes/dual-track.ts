/**
 * 雙軌切分（總體計畫 §3.1、計畫 S3）：把 Hermes 的中文輸出拆成「口語軌」與「視覺軌」。
 *
 * 輸出格式約定（Hermes 端的 SOUL 與 S9 的範本都照這個寫）：
 * - **口語軌**：所有不在 card 圍籬裡的純文字，1～3 句繁體中文，句首可能有 `[happy]` 之類的情緒標籤。
 * - **視覺軌**：以 ```` card:<kind> ```` 開頭的圍籬區塊，`kind` 是 `code`／`list`／`text`，
 *   kind 後面可以加語言標記（例如 ```` ```card:code python ````），以單獨一行 ```` ``` ```` 結尾。
 *
 * 這個函式是**純函式**，不記狀態。串流時圍籬可能只到一半，所以：
 * - 只有「已經閉合」的圍籬才會變成 `VisualCard`；
 * - 還沒處理完的尾巴放在 `pending`，**呼叫端要把上一次的 `pending` 接在這次的新文字前面再呼叫**；
 * - 半個圍籬（例如只收到 `` ```c ``）留在 `pending`，**絕對不會**混進 `spoken` 送去 TTS。
 *
 * `spoken` 是「這次輸入相對於上次多出來的口語文字」（不是整段重講），呼叫端逐次累加即可。
 */

import type { VisualCard } from '@shared/types'

/** 切分結果。 */
export interface DualTrackSplit {
  /** 口語軌：非圍籬的純文字（送斷句器 → 翻譯 → TTS）。 */
  spoken: string
  /** 這次輸入裡已經閉合的卡片，依出現順序。 */
  cards: VisualCard[]
  /** 還沒處理完的尾巴（未閉合的圍籬、或可能只收到一半的圍籬開頭）；下一次呼叫要接在前面。 */
  pending: string
}

/** 圍籬開頭：`` ```card:<kind> ``，kind 後面可以帶語言標記（`` ```card:code python ``）。 */
const CARD_OPEN = /^ {0,3}```card:([A-Za-z0-9_+-]+)(?:[ \t]+([A-Za-z0-9_+#.]+))?[ \t]*$/

/** 圍籬結尾：單獨一行 `` ``` ``（允許前面的縮排與後面的空白）。 */
const CARD_CLOSE = /^ {0,3}```[ \t]*$/

/**
 * 判斷「這一行還有沒有可能變成 card 圍籬的開頭」（含只收到一半的情況）。
 * 用來判斷最後一條沒有換行的文字能不能先當口語放出去：像圍籬開頭就先留在 pending。
 */
const CARD_OPEN_PREFIX = /^ {0,3}`{0,3}(?:c(?:a(?:r(?:d(?::[A-Za-z0-9_+-]*)?)?)?)?)?[ \t]*$/

/** 已知的 kind（`VisualCard['kind']` 只有這三個）。 */
const KNOWN_KINDS: readonly VisualCard['kind'][] = ['code', 'list', 'text']

interface OpenCard {
  kind: VisualCard['kind']
  lang: string | null
  title: string | null
  lines: string[]
}

/** 已知的 kind 回傳原值，未知（例如 `` ```card:report ``）回傳 null。 */
function knownKind(value: string): VisualCard['kind'] | null {
  return KNOWN_KINDS.find((kind) => kind === value) ?? null
}

/** 字串雜湊（djb2），用來產生可重現的卡片 id。 */
function fingerprint(parts: string[]): string {
  let hash = 5381
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      hash = ((hash << 5) + hash + part.charCodeAt(i)) >>> 0
    }
    hash = (hash ^ 0x3c3c3c3c) >>> 0
  }
  return hash.toString(16)
}

function buildCard(index: number, card: OpenCard): VisualCard {
  const body = card.lines.join('\n')
  const built: VisualCard = {
    id: `card-${index}-${fingerprint([card.kind, card.lang ?? '', card.title ?? '', body])}`,
    kind: card.kind,
    body
  }
  if (card.lang !== null) built.lang = card.lang
  if (card.title !== null) built.title = card.title
  return built
}

/** 把 3 個以上的連續換行壓成 2 個：拿掉圍籬後留下的空行不影響泡泡排版。 */
function collapseBlankLines(spoken: string): string {
  return spoken.replace(/\n{3,}/g, '\n\n')
}

/**
 * 切分一段（可能是半截的）雙軌輸出。
 *
 * @param text 本次要處理的文字；呼叫端要先接上上次回傳的 `pending`。
 */
export function splitDualTrack(text: string): DualTrackSplit {
  // 行結尾統一成 \n，避免 CRLF 讓圍籬判定失效。
  const normalized = text.replace(/\r\n?/g, '\n')
  const cards: VisualCard[] = []
  let spoken = ''
  /** 已處理到的位置；pending 就是從這裡切到結尾。 */
  let cursor = 0
  let cardIndex = 0
  let open: OpenCard | null = null
  /** 圍籬開頭行的起點，未閉合時用它把整段留成 pending。 */
  let openStart = 0

  while (cursor < normalized.length) {
    const newline = normalized.indexOf('\n', cursor)
    const complete = newline !== -1
    const line = complete ? normalized.slice(cursor, newline) : normalized.slice(cursor)
    const next = complete ? newline + 1 : normalized.length

    if (open !== null) {
      // 已在圍籬裡：除了結尾那一行，其他行都收進卡片內容。
      if (CARD_CLOSE.test(line)) {
        cards.push(buildCard(cardIndex, open))
        cardIndex += 1
        open = null
      } else {
        open.lines.push(line)
      }
      cursor = next
      continue
    }

    const match = CARD_OPEN.exec(line)
    if (match !== null) {
      const kind = knownKind(match[1])
      open = {
        kind: kind ?? 'text',
        lang: match[2] ?? null,
        // 未知 kind 存進 title，避免資訊遺失。
        title: kind === null ? match[1] : null,
        lines: []
      }
      openStart = cursor
      cursor = next
      continue
    }

    if (complete) {
      spoken += line + '\n'
      cursor = next
      continue
    }

    // 最後一行沒有換行、可能只收到一半：像圍籬開頭就先留在 pending。
    if (CARD_OPEN_PREFIX.test(line)) {
      return { spoken: collapseBlankLines(spoken), cards, pending: normalized.slice(cursor) }
    }
    spoken += line
    cursor = normalized.length
  }

  // 圍籬還沒閉合：整段（含開頭那一行）留到下一次呼叫。
  if (open !== null) {
    return { spoken: collapseBlankLines(spoken), cards, pending: normalized.slice(openStart) }
  }
  return { spoken: collapseBlankLines(spoken), cards, pending: '' }
}
