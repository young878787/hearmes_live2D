import { describe, expect, it } from 'vitest'
import { createSseParser, type SseMessage } from '../../src/main/hermes/sse'

/** 把一串 chunk 依序塞進同一個解析器，回傳全部事件。 */
function collect(chunks: string[]): SseMessage[] {
  const parser = createSseParser()
  const all: SseMessage[] = []
  for (const chunk of chunks) all.push(...parser.push(chunk))
  return all
}

/** 一次塞進整段（對照組）。 */
function once(text: string): SseMessage[] {
  return collect([text])
}

describe('createSseParser：基本欄位', () => {
  it('單一 data 事件', () => {
    expect(once('data: hello\n\n')).toEqual([{ event: null, data: 'hello', id: null, retryMs: null }])
  })

  it('冒號後有兩個空格時只去掉一個', () => {
    expect(once('data:  hi\n\n')[0].data).toBe(' hi')
  })

  it('data: 沒有值時仍然是事件，內容是空字串', () => {
    expect(once('data:\n\n')).toEqual([{ event: null, data: '', id: null, retryMs: null }])
  })

  it('多行 data 用 \\n 串接', () => {
    expect(once('data: a\ndata: b\ndata: c\n\n')[0].data).toBe('a\nb\nc')
  })

  it('event／id／retry 欄位', () => {
    const [message] = once('event: ping\nid: 7\nretry: 3000\ndata: x\n\n')
    expect(message).toEqual({ event: 'ping', data: 'x', id: '7', retryMs: 3000 })
  })

  it('id 會沿用到目前這輪事件', () => {
    const messages = once('id: 1\ndata: a\n\ndata: b\n\n')
    expect(messages.map((message) => message.id)).toEqual(['1', '1'])
  })

  it('retry 不是純數字就忽略', () => {
    expect(once('retry: abc\ndata: x\n\n')[0].retryMs).toBe(null)
  })

  it('unknown 欄位忽略，不影響事件', () => {
    const [message] = once('foo: bar\ndata: x\n\n')
    expect(message.data).toBe('x')
  })

  it('沒有 data 的空行不產生事件（例如只有 event: 的幀）', () => {
    expect(once('event: ping\n\n')).toEqual([])
  })

  it('id 裡有 NULL 就整欄忽略', () => {
    expect(once('id: 1\0\nid: 2\ndata: x\n\n')[0].id).toBe('2')
  })
})

describe('createSseParser：註解與行結尾', () => {
  it('keepalive 註解不產生事件', () => {
    const messages = once(': keepalive\n\ndata: x\n\n: keepalive\n\n')
    expect(messages).toHaveLength(1)
    expect(messages[0].data).toBe('x')
  })

  it('註解不影響同一個事件的其他欄位', () => {
    const [message] = once(': open\n\nevent: ping\n: keepalive\ndata: x\n\n')
    expect(message).toEqual({ event: 'ping', data: 'x', id: null, retryMs: null })
  })

  it('CRLF 行結尾', () => {
    expect(once('data: a\r\ndata: b\r\n\r\n')[0].data).toBe('a\nb')
  })

  it('單獨的 \\r 也是行結尾', () => {
    expect(once('data: a\rdata: b\r\r')[0].data).toBe('a\nb')
  })

  it('\\r 在 chunk 尾、\\n 在下一個 chunk 開頭：同一個結尾，不重複派發', () => {
    const messages = collect(['data: a\r', '\n\r', '\ndata: b\r\n\r\n'])
    expect(messages).toHaveLength(2)
    expect(messages.map((message) => message.data)).toEqual(['a', 'b'])
  })

  it('\\r\\r\\n 只切兩行', () => {
    expect(once('data: a\r\r\ndata: b\r\n\r\n').map((message) => message.data)).toEqual(['a', 'b'])
  })
})

describe('createSseParser：跨 chunk', () => {
  const hermesFrames =
    ': open\n\n' +
    'id: 0\ndata: {"event":"message.delta","run_id":"run_1","delta":"你好"}\n\n' +
    ': keepalive\n\n' +
    'id: 1\ndata: {"event":"run.completed","run_id":"run_1","completed":true}\n\n' +
    ': stream closed\n\n'

  it('任意碎片切法都解析得出一樣的事件', () => {
    const reference = once(hermesFrames)
    expect(reference).toHaveLength(2)

    // 逐字元喂：最極端的碎片。
    const chars = collect([...hermesFrames])
    expect(chars).toEqual(reference)

    // -random 長度的碎片。
    for (const size of [2, 3, 5, 7, 13]) {
      const pieces: string[] = []
      for (let i = 0; i < hermesFrames.length; i += size) pieces.push(hermesFrames.slice(i, i + size))
      expect(collect(pieces), `碎片長度 ${size}`).toEqual(reference)
    }
  })

  it('半行跨 chunk', () => {
    expect(collect(['data: he', 'llo\n', '\n'])).toEqual([
      { event: null, data: 'hello', id: null, retryMs: null }
    ])
  })

  it('半個事件跨 chunk：欄位齊了但還沒空行，不派發', () => {
    const parser = createSseParser()
    expect(parser.push('data: a\n')).toEqual([])
    expect(parser.push('event: ping\n')).toEqual([])
    expect(parser.push('\n')).toEqual([{ event: 'ping', data: 'a', id: null, retryMs: null }])
  })

  it('空 chunk 不影響狀態', () => {
    const parser = createSseParser()
    expect(parser.push('data: a')).toEqual([])
    expect(parser.push('')).toEqual([])
    expect(parser.push('\n\n')).toEqual([{ event: null, data: 'a', id: null, retryMs: null }])
  })

  it('串流結尾的半事件會被丟棄，不會吐出來', () => {
    const parser = createSseParser()
    expect(parser.push('data: 沒有空行結尾')).toEqual([])
  })
})
