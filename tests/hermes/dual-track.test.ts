import { describe, expect, it } from 'vitest'
import { splitDualTrack } from '../../src/main/hermes/dual-track'

const CODE_CARD = [
  '```card:code python',
  'def fib(n):',
  '    return n',
  '```'
].join('\n')

describe('splitDualTrack：口語軌', () => {
  it('沒有圍籬時整段都是口語', () => {
    const result = splitDualTrack('[happy] 我看一下這段程式碼。')
    expect(result.spoken).toBe('[happy] 我看一下這段程式碼。')
    expect(result.cards).toEqual([])
    expect(result.pending).toBe('')
  })

  it('空字串什麼都不動', () => {
    expect(splitDualTrack('')).toEqual({ spoken: '', cards: [], pending: '' })
  })

  it('圍籬前後的口語都保留，中間的空行壓成一個', () => {
    const text = ['[happy] 我看一下。', '', CODE_CARD, '', '有兩個地方要注意。', ''].join('\n')
    const result = splitDualTrack(text)
    expect(result.spoken).toBe('[happy] 我看一下。\n\n有兩個地方要注意。\n')
    expect(result.pending).toBe('')
  })

  it('CRLF 輸入照樣切', () => {
    const text = ['我看一下。', '', CODE_CARD.replace(/\n/g, '\r\n'), '結束。'].join('\r\n')
    const result = splitDualTrack(text)
    expect(result.cards).toHaveLength(1)
    expect(result.spoken).toBe('我看一下。\n\n結束。')
  })
})

describe('splitDualTrack：視覺軌', () => {
  it('完整的 code 圍籬變成卡片，內容不進口語', () => {
    const result = splitDualTrack(CODE_CARD)
    expect(result.spoken).toBe('')
    expect(result.pending).toBe('')
    expect(result.cards).toHaveLength(1)
    expect(result.cards[0].kind).toBe('code')
    expect(result.cards[0].lang).toBe('python')
    expect(result.cards[0].body).toBe('def fib(n):\n    return n')
  })

  it('list 與 text 沒有語言標記時不設 lang', () => {
    const result = splitDualTrack(['```card:list', '- 第一項', '- 第二項', '```'].join('\n'))
    expect(result.cards[0].kind).toBe('list')
    expect(result.cards[0].lang).toBeUndefined()
    expect(result.cards[0].body).toBe('- 第一項\n- 第二項')
  })

  it('多個圍籬依出現順序，id 不重複', () => {
    const text = ['```card:code', 'a = 1', '```', '中間口語。', '```card:text', '長文報告', '```'].join('\n')
    const result = splitDualTrack(text)
    expect(result.cards.map((card) => card.kind)).toEqual(['code', 'text'])
    expect(result.cards.map((card) => card.body)).toEqual(['a = 1', '長文報告'])
    expect(new Set(result.cards.map((card) => card.id)).size).toBe(2)
    expect(result.spoken).toBe('中間口語。\n')
  })

  it('未知的 kind 當成 text 卡片，kind 存進 title（不會漏到口語）', () => {
    const result = splitDualTrack(['```card:report', '重點一', '```'].join('\n'))
    expect(result.spoken).toBe('')
    expect(result.cards[0].kind).toBe('text')
    expect(result.cards[0].title).toBe('report')
  })

  it('卡片內容裡的空行與標點原樣保留', () => {
    const result = splitDualTrack(['```card:text', '第一行', '', '第三行', '```'].join('\n'))
    expect(result.cards[0].body).toBe('第一行\n\n第三行')
  })

  it('一般Markdown圍籬（沒有 card:）不是卡片，照樣當口語', () => {
    const result = splitDualTrack(['```python', 'print(1)', '```'].join('\n'))
    expect(result.cards).toEqual([])
    expect(result.spoken).toBe('```python\nprint(1)\n')
    // 結尾的 ``` 還可能是 card 圍籬的開頭，先留在 pending。
    expect(result.pending).toBe('```')
  })
})

describe('splitDualTrack：串流中的半截圍籬', () => {
  it('圍籬還沒閉合：整段留 pending，口語不含圍籬', () => {
    const result = splitDualTrack('[happy] 我看一下。\n\n```card:code python\ndef fib(n):\n    return n\n')
    expect(result.spoken).toBe('[happy] 我看一下。\n\n')
    expect(result.cards).toEqual([])
    expect(result.pending).toBe('```card:code python\ndef fib(n):\n    return n\n')
  })

  it('只收到圍籬開頭的一部分：留在 pending，不送 TTS', () => {
    const result = splitDualTrack('我看一下。\n```c')
    expect(result.spoken).toBe('我看一下。\n')
    expect(result.pending).toBe('```c')
  })

  it('補上 pending 後就能閉合成卡片', () => {
    const first = splitDualTrack('我看一下。\n```card:code python\ndef fib(n):\n')
    expect(first.cards).toEqual([])
    const second = splitDualTrack(first.pending + '    return n\n```\n好了。')
    expect(second.cards).toHaveLength(1)
    expect(second.cards[0].body).toBe('def fib(n):\n    return n')
    expect(second.spoken).toBe('好了。')
    expect(second.pending).toBe('')
  })

  it('一般口語的半句不會卡在 pending（只擋像圍籬開頭的）', () => {
    const result = splitDualTrack('我看一下這段')
    expect(result.spoken).toBe('我看一下這段')
    expect(result.pending).toBe('')
  })

  it('逐字元喂完，結果跟一次喂完整字串一樣', () => {
    const text = ['[happy] 我看一下。', '', CODE_CARD, '', '好了。', ''].join('\n')

    let pending = ''
    let spoken = ''
    let cards = splitDualTrack('').cards
    for (const char of text) {
      const result = splitDualTrack(pending + char)
      spoken += result.spoken
      if (result.cards.length > 0) cards = result.cards
      pending = result.pending
    }

    const whole = splitDualTrack(text)
    // 空白行壓縮是單次呼叫內的行為，累加後再壓一次比對。
    expect(spoken.replace(/\n{3,}/g, '\n\n')).toBe(whole.spoken)
    expect(cards).toEqual(whole.cards)
    expect(pending).toBe('')
  })

  it('圍籬開到一半就沒後續：pending 一直留著，不會吐半截去 TTS', () => {
    let pending = ''
    let spoken = ''
    for (const char of '```card:code python\nabcdef') {
      const result = splitDualTrack(pending + char)
      spoken += result.spoken
      pending = result.pending
    }
    expect(spoken).toBe('')
    expect(pending).toBe('```card:code python\nabcdef')
  })
})
