import { describe, expect, it } from 'vitest'
import { hasWords, joinSpoken, needsSpace } from '../../src/shared/spoken-text'

describe('needsSpace', () => {
  it('兩側都是中文就不補空白', () => {
    expect(needsSpace('幫我查', '一下')).toBe(false)
  })

  it('有一邊是英文或數字才補空白', () => {
    expect(needsSpace('查詢', 'GitHub')).toBe(true)
    expect(needsSpace('版本', '3')).toBe(true)
    expect(needsSpace('python', '的')).toBe(true)
  })

  it('任一邊是空字串就不補', () => {
    expect(needsSpace('', '文字')).toBe(false)
    expect(needsSpace('文字', '')).toBe(false)
  })
})

describe('joinSpoken', () => {
  it('中文直接相連，碰到英數補空白，空的段略過', () => {
    expect(joinSpoken(['幫我開', '', 'GitHub', '好嗎'])).toBe('幫我開 GitHub 好嗎')
  })
})

describe('hasWords', () => {
  it.each(['', '  ', '嗯', '嗯嗯', '呃 啊', '喔，哦。', '欸？唔'])('「%s」沒有語氣詞以外的字', (text) => {
    expect(hasWords(text)).toBe(false)
  })

  it.each(['停', '好', '嗯好', '等一下', 'ok', '3'])('「%s」有內容', (text) => {
    expect(hasWords(text)).toBe(true)
  })
})
