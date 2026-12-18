import { describe, expect, it } from 'vitest'
import { FIRST_SENTENCE_MIN_CHARS, MAX_SEGMENT_CHARS } from '@shared/constants'
import type { Segment } from '../../src/main/voice/segment'
import { createSegmenter } from '../../src/main/voice/segment'

/** 一次整段餵入，回傳所有切出來的句子。 */
function feedAll(text: string): Segment[] {
  const segmenter = createSegmenter()
  const out = [...segmenter.push(text), ...segmenter.flush()]
  return out
}

/** 逐字餵入（模擬 delta 很小的情形），回傳所有切出來的句子。 */
function feedCharByChar(text: string): Segment[] {
  const segmenter = createSegmenter()
  const out: Segment[] = []
  for (const ch of text) out.push(...segmenter.push(ch))
  out.push(...segmenter.flush())
  return out
}

describe('createSegmenter：第一句搶快', () => {
  it('第一句遇到停頓標點就切，切出來是 last: false', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好呀，今天過得怎麼樣？我很好。')).toEqual([
      { text: '你好呀，', last: false },
      { text: '今天過得怎麼樣？', last: true },
      { text: '我很好。', last: true }
    ])
  })

  it(`沒有標點但滿 ${FIRST_SENTENCE_MIN_CHARS} 個字也切`, () => {
    // 前 12 個非空白字：今天的天氣真的很好我們一
    expect(feedAll('今天的天氣真的很好我們一起出門吧')).toEqual([
      { text: '今天的天氣真的很好我們一', last: false },
      { text: '起出門吧', last: true }
    ])
  })

  it(`未滿 ${FIRST_SENTENCE_MIN_CHARS} 個字且沒有標點時不切`, () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('今天天氣不錯')).toEqual([])
    expect(segmenter.flush()).toEqual([{ text: '今天天氣不錯', last: true }])
  })

  it('空白不計入字數', () => {
    // 切點在第 12 個非空白字（不）後面，中間的空白不算字。
    expect(feedAll('你 好 呀 今 天 天 氣 真 的 很 好 不 錯')[0].text).toBe('你 好 呀 今 天 天 氣 真 的 很 好 不')
  })

  it('12 字搶快只對第一句生效，之後只依句末標點切', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好。')).toEqual([{ text: '你好。', last: true }])
    expect(segmenter.push('今天的天氣真的很好我們一起出門吧')).toEqual([])
    expect(segmenter.flush()).toEqual([{ text: '今天的天氣真的很好我們一起出門吧', last: true }])
  })

  it('句末標點切出來是 last: true，逗號在第二句不切', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好。')).toHaveLength(1)
    expect(segmenter.push('今天天氣不錯，我們去散步吧。')).toEqual([
      { text: '今天天氣不錯，我們去散步吧。', last: true }
    ])
  })
})

describe('createSegmenter：字數切點不切斷單字', () => {
  it('切點落在英文單字中間時，往後退到中日文字後面', () => {
    // 前 12 個非空白字的最後一個是 README 的 E，直接切會得到 `…一下READM`＋`E再說吧`。
    expect(feedAll('我幫你查一下README再說吧')).toEqual([
      { text: '我幫你查一下', last: false },
      { text: 'README再說吧', last: true }
    ])
  })

  it('檔名不被切斷，整個檔名留到下一句', () => {
    expect(feedAll('他打開了src/main.py的設定')).toEqual([
      { text: '他打開了', last: false },
      { text: 'src/main.py的設定', last: true }
    ])
  })

  it('數字串不被切斷', () => {
    expect(feedAll('他的帳號是1234567890請記錄')).toEqual([
      { text: '他的帳號是', last: false },
      { text: '1234567890請記錄', last: true }
    ])
  })

  it('純英文字句退到單字邊界（空白前面）', () => {
    // 第 12 個非空白字是 the 的 h，退到 the 前面的空白。
    expect(feedAll('please open the file now and check it')).toEqual([
      { text: 'please open', last: false },
      { text: 'the file now and check it', last: true }
    ])
  })

  it('整段都是同一個字組時不切（退無可退）', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('abcdefghijkl')).toEqual([])
    expect(segmenter.flush()).toEqual([{ text: 'abcdefghijkl', last: true }])
  })

  it('切點前是中日文字時照樣切，不受影響', () => {
    expect(feedAll('今天的天氣真的很好我們一起出門吧')).toEqual([
      { text: '今天的天氣真的很好我們一', last: false },
      { text: '起出門吧', last: true }
    ])
  })
})

describe('createSegmenter：句末標點', () => {
  it('。！？都算句末', () => {
    expect(feedAll('你好。！？')).toEqual([{ text: '你好。', last: true }])
    expect(feedAll('真的嗎！')).toEqual([{ text: '真的嗎！', last: true }])
    expect(feedAll('真的嗎？')).toEqual([{ text: '真的嗎？', last: true }])
  })

  it('… 只在非第一句算句末', () => {
    const first = createSegmenter()
    expect(first.push('真的嗎…')).toEqual([])
    expect(first.flush()).toEqual([{ text: '真的嗎…', last: true }])

    const second = createSegmenter()
    expect(second.push('你好。嗯…')).toEqual([
      { text: '你好。', last: true },
      { text: '嗯…', last: true }
    ])
  })
})

describe('createSegmenter：半形標點的取捨', () => {
  it('前後都是中日文字時，半形逗號與句號算標點', () => {
    expect(feedAll('你好啊,今天天氣不錯。')).toEqual([
      { text: '你好啊,', last: false },
      { text: '今天天氣不錯。', last: true }
    ])
    expect(feedAll('你好.世界。')).toEqual([
      { text: '你好.', last: true },
      { text: '世界。', last: true }
    ])
  })

  it('小數點不切', () => {
    expect(feedAll('半徑是 3.14 公分。')).toEqual([{ text: '半徑是 3.14 公分。', last: true }])
  })

  it('英文縮寫與檔名裡的半形標點不切', () => {
    expect(feedAll('Mr. Smith 來了。')).toEqual([{ text: 'Mr. Smith 來了。', last: true }])
    expect(feedAll('檔案是 a.ts 格式。')).toEqual([{ text: '檔案是 a.ts 格式。', last: true }])
  })

  it('半形標點落在 delta 邊界時，等下一個字到了才認出', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好')).toEqual([])
    expect(segmenter.push(',')).toEqual([])
    expect(segmenter.push('世界。')).toEqual([
      { text: '你好,', last: false },
      { text: '世界。', last: true }
    ])
  })
})

/** 第一句已經切出去之後，串流中（不 flush）切得出哪些。 */
function pushAfterFirst(text: string): string[] {
  const segmenter = createSegmenter()
  segmenter.push('好。')
  return segmenter.push(text).map((segment) => segment.text)
}

describe('createSegmenter：換行、～、；與半形標點', () => {
  it('換行就切，換行符留在句尾給泡泡用', () => {
    expect(pushAfterFirst('第一點要先準備\n第二點')).toEqual(['第一點要先準備\n'])
  })

  it('～ 與 ； 是句末；數字範圍的 ～ 不切', () => {
    expect(pushAfterFirst('這樣就好囉～我們走吧；你先請。')).toEqual(['這樣就好囉～', '我們走吧；', '你先請。'])
    expect(pushAfterFirst('大約 3～5 分鐘。')).toEqual(['大約 3～5 分鐘。'])
  })

  it('中文字＋半形 .!? ＋空白算句末', () => {
    expect(pushAfterFirst('先這樣. 再來! 可以嗎? 好')).toEqual(['先這樣.', '再來!', '可以嗎?'])
  })

  it('小數、檔名、條列編號不切', () => {
    expect(pushAfterFirst('圓周率 3.14 寫在 a.ts 裡 1. 準備。')).toEqual(['圓周率 3.14 寫在 a.ts 裡 1. 準備。'])
  })
})

describe(`createSegmenter：超過 ${MAX_SEGMENT_CHARS} 字沒有句末`, () => {
  const size = (text: string): number => [...text].length

  it('300 字無標點：每段 ≤ 80 字，內容不漏', () => {
    const text = '一二三四五六七八九十'.repeat(30)
    const out = feedAll(`好。${text}`).slice(1)
    expect(out.every((segment) => size(segment.text) <= MAX_SEGMENT_CHARS)).toBe(true)
    expect(out.map((segment) => segment.text).join('')).toBe(text)
  })

  it('有 ， 就在上限內最後一個 ， 切', () => {
    const text = `${'字'.repeat(30)}，${'字'.repeat(40)}，${'字'.repeat(40)}`
    expect(pushAfterFirst(text)).toEqual([`${'字'.repeat(30)}，${'字'.repeat(40)}，`])
  })

  it('剛好 80 字就有句末：不切', () => {
    const text = `${'字'.repeat(40)}，${'字'.repeat(38)}。`
    expect(pushAfterFirst(text)).toEqual([text])
  })

  it('超長網址不從中間切開', () => {
    const url = `https://example.com/${'a'.repeat(100)}`
    expect(pushAfterFirst(`${url} 就是這個網址。`)).toEqual([url, '就是這個網址。'])
  })
})

describe('createSegmenter：代理對與空白', () => {
  it('emoji 算一個字，不會被切成半個代理對', () => {
    // 一二三四五六七八九十(10) ＋ 😀(11) ＋ 甲(12) → 切在「甲」後面。
    expect(feedAll('一二三四五六七八九十😀甲乙')).toEqual([
      { text: '一二三四五六七八九十😀甲', last: false },
      { text: '乙', last: true }
    ])
  })

  it('切出來的句子去掉頭尾空白，但保留句末標點', () => {
    expect(feedAll('  你好呀。  ')).toEqual([{ text: '你好呀。', last: true }])
    expect(feedAll('你好呀，今天不錯。')).toEqual([
      { text: '你好呀，', last: false },
      { text: '今天不錯。', last: true }
    ])
  })

  it('只去掉頭尾空白：標點前面的空白留著不動', () => {
    expect(feedAll(' 你好呀 ， 今天不錯 。 ')).toEqual([
      { text: '你好呀 ，', last: false },
      { text: '今天不錯 。', last: true }
    ])
  })
})

describe('createSegmenter：邊界情況', () => {
  it('只剩標點或空白的片段不產生句子', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('。')).toEqual([])
    expect(segmenter.push('  ，  ')).toEqual([])
    expect(segmenter.flush()).toEqual([])
  })

  it('空字串不影響結果', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('')).toEqual([])
    expect(segmenter.push('你好。')).toEqual([{ text: '你好。', last: true }])
  })

  it('flush 補送剩下的字並標成 last: true', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好呀，今天過得')).toEqual([{ text: '你好呀，', last: false }])
    expect(segmenter.flush()).toEqual([{ text: '今天過得', last: true }])
    expect(segmenter.flush()).toEqual([])
  })

  it('工具開始前 flush 過第一句，之後不再用第一句的搶快規則', () => {
    const segmenter = createSegmenter()
    segmenter.push('我查一下')
    expect(segmenter.flush()).toHaveLength(1)
    expect(segmenter.push('查到了，')).toEqual([])
  })

  it('reset 清空緩衝並恢復第一句搶快', () => {
    const segmenter = createSegmenter()
    expect(segmenter.push('你好。')).toEqual([{ text: '你好。', last: true }])
    segmenter.reset()
    expect(segmenter.flush()).toEqual([])
    // reset 後「今天天氣不錯，」又會被當第一句搶快切出來。
    expect(segmenter.push('今天天氣不錯，')).toEqual([{ text: '今天天氣不錯，', last: false }])
  })
})

describe('createSegmenter：逐字餵入與整段餵入結果一致', () => {
  it.each([
    '你好呀，今天過得怎麼樣？我很好。',
    '今天的天氣真的很好我們一起出門吧',
    '一二三四五六七八九十😀甲乙',
    '你好,世界。',
    '真的嗎……我再想想。',
    '半徑是 3.14 公分，檔案是 a.ts 格式。',
    '我幫你查一下README再說吧',
    '他打開了src/main.py的設定',
    '他的帳號是1234567890請記錄',
    'please open the file now and check it',
    'abcdefghijkl',
    '好。第一點\n第二點～大約 3～5 分鐘；先這樣. 再來! 好',
    `好。${'一二三四五六七八九十'.repeat(20)}，${'甲乙丙丁'.repeat(15)}、尾巴`,
    `好。看 https://example.com/${'a'.repeat(100)} 這個。`
  ])('%s', (text) => {
    expect(feedCharByChar(text)).toEqual(feedAll(text))
  })
})