/**
 * SSE（Server-Sent Events）的增量解析器。純函式、不碰 IO：把任意切塊的字串塞進去，吐出組好的事件。
 *
 * 依 HTML 規格（WHATWG）處理：
 * - 行結尾可以是 `\n`、`\r\n` 或單獨的 `\r`；
 * - `:` 開頭是註解（Hermes 每 10 秒送一次 `: keepalive`），**忽略、不產生事件**；
 * - 一個事件可以有多行 `data:`，派發時用 `\n` 串接；
 * - 空行＝一個事件結束；
 * - `event:`／`id:`／`retry:` 是 recognized 欄位，其他欄位名稱忽略；
 * - 半行與半事件可以跨 chunk：沒收完整的行就留著等下一次 push。
 *
 * 用法：
 * ```ts
 * const parser = createSseParser()
 * for (const message of parser.push(chunk)) { ... }
 * ```
 */

/** 一個組好的 SSE 事件。 */
export interface SseMessage {
  /** `event:` 欄位的值；伺服器沒送時是 null（Hermes 的事件名稱放在 JSON 的 `event` 裡）。 */
  event: string | null
  /** 所有 `data:` 行以 `\n` 串接；只有一行時就是該行內容（可以是空字串）。 */
  data: string
  /** 目前的事件 id（`id:` 欄位）；id 會沿用到目前這輪，沒出現過時是 null。 */
  id: string | null
  /** 這個事件裡出現過的 `retry:` 毫秒值；沒出現時是 null。 */
  retryMs: number | null
}

/** 解析器：一次建立、連續 push（同一條串流不能共用一個）。 */
export interface SseParser {
  /** 塞進一段字串，回傳這次收完整的事件（通常是 0～數個）。 */
  push(chunk: string): SseMessage[]
}

/** `retry:` 只接受純數字。 */
const RETRY_DIGITS = /^\d+$/

/**
 * 建立一個增量解析器。內部狀態只有「還沒收完整的行」與「這個事件已收到的欄位」。
 */
export function createSseParser(): SseParser {
  /** 從上次處理到現在的殘留（可能只收到半行）。 */
  let buffer = ''
  /** 上一行的結尾是 `\r`、而且正好在 chunk 尾端：下一次開頭若是 `\n`，那是一對，要吞掉。 */
  let pendingCrlf = false
  let dataLines: string[] = []
  let eventName: string | null = null
  let lastEventId: string | null = null
  let retryMs: number | null = null

  /** 空行：派發目前的事件。沒有 `data:` 時依規格只重置事件名稱，不派發。 */
  function dispatch(): SseMessage | null {
    if (dataLines.length === 0) {
      eventName = null
      retryMs = null
      return null
    }
    const message: SseMessage = {
      event: eventName,
      data: dataLines.join('\n'),
      id: lastEventId,
      retryMs
    }
    dataLines = []
    eventName = null
    retryMs = null
    return message
  }

  /** 處理一行（不含結尾）。回傳非 null 表示這行正好結束一個事件。 */
  function handleLine(line: string): SseMessage | null {
    if (line.length === 0) return dispatch()
    // 註解（keepalive）：直接忽略，不產生事件、也不動任何欄位。
    if (line.startsWith(':')) return null

    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    // 欄位值只去掉「緊跟在冒號後的一個空白」。
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    switch (field) {
      case 'data':
        dataLines.push(value)
        return null
      case 'event':
        eventName = value
        return null
      case 'id':
        // 規格：值裡有 NULL 就整欄忽略。
        if (!value.includes('\0')) lastEventId = value
        return null
      case 'retry':
        if (RETRY_DIGITS.test(value)) retryMs = Number(value)
        return null
      default:
        return null
    }
  }

  return {
    push(chunk: string): SseMessage[] {
      if (chunk.length === 0) return []
      let text = chunk
      if (pendingCrlf && text.startsWith('\n')) text = text.slice(1)
      pendingCrlf = false
      buffer += text

      const messages: SseMessage[] = []
      for (;;) {
        const nl = buffer.indexOf('\n')
        const cr = buffer.indexOf('\r')
        if (nl === -1 && cr === -1) return messages

        let line: string
        let rest: string
        if (cr !== -1 && (nl === -1 || cr < nl)) {
          line = buffer.slice(0, cr)
          if (nl === cr + 1) {
            // `\r\n` 是一對，兩個一起吃掉。
            rest = buffer.slice(nl + 1)
          } else {
            rest = buffer.slice(cr + 1)
            // `\r` 正好在殘留的最後面：下一次 push 的開頭若是 `\n`，屬於同一個結尾。
            if (rest.length === 0) pendingCrlf = true
          }
        } else {
          line = buffer.slice(0, nl)
          rest = buffer.slice(nl + 1)
        }
        buffer = rest

        const message = handleLine(line)
        if (message !== null) messages.push(message)
      }
    }
  }
}

