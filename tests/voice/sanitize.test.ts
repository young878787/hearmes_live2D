import { describe, expect, it } from 'vitest'
import { sanitizeJa } from '../../src/main/voice/sanitize'

describe('sanitizeJa：取第一個非空行', () => {
  it('第一行就是台詞時直接使用，後面的行忽略', () => {
    const result = sanitizeJa('[cheerful]こんにちは！\n再見')
    expect(result).toEqual({ ok: true, ja: '[cheerful]こんにちは！' })
  })

  it('模型先講一句中文前言時整句判失敗（計畫 §1.4.1：只取第一個非空行）', () => {
    // 提示詞已要求模型只輸出台詞這一行；真的發生了就放棄這句，只顯示中文泡泡。
    const result = sanitizeJa('好的\n[cheerful]こんにちは！\n再見')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('假名')
  })

  it('跳過前面的空行', () => {
    const result = sanitizeJa('\n\n  \nこんにちは！')
    expect(result).toEqual({ ok: true, ja: 'こんにちは！' })
  })
})

describe('sanitizeJa：程式碼框與前綴', () => {
  it('移除跨行 fenced 程式碼框', () => {
    const result = sanitizeJa('```\n[cheerful]こんにちは\n```')
    expect(result).toEqual({ ok: true, ja: '[cheerful]こんにちは' })
  })

  it('移除單行殘留的 ``` 標記', () => {
    const result = sanitizeJa('```こんにちは```')
    expect(result).toEqual({ ok: true, ja: 'こんにちは' })
  })

  it('移除 ja:／日文：之類的前綴', () => {
    expect(sanitizeJa('ja: こんにちは')).toEqual({ ok: true, ja: 'こんにちは' })
    expect(sanitizeJa('日文：こんにちは')).toEqual({ ok: true, ja: 'こんにちは' })
    expect(sanitizeJa('日本語: こんにちは')).toEqual({ ok: true, ja: 'こんにちは' })
  })

  it('前綴疊兩層也剝得掉', () => {
    expect(sanitizeJa('ja: 日文：こんにちは')).toEqual({ ok: true, ja: 'こんにちは' })
  })
})

describe('sanitizeJa：外層引號', () => {
  it('剝掉成對的引號', () => {
    expect(sanitizeJa('「こんにちは！」')).toEqual({ ok: true, ja: 'こんにちは！' })
    expect(sanitizeJa('『やあ』')).toEqual({ ok: true, ja: 'やあ' })
    expect(sanitizeJa('"\u201Cこんにちは\u201D"')).toEqual({ ok: true, ja: 'こんにちは' })
  })

  it('引號裡有標籤時只剝引號', () => {
    expect(sanitizeJa('「[cheerful]こんにちは」')).toEqual({ ok: true, ja: '[cheerful]こんにちは' })
  })

  it('只有一邊有引號時不剝', () => {
    expect(sanitizeJa('「こんにちは！')).toEqual({ ok: true, ja: '「こんにちは！' })
  })
})

describe('sanitizeJa：假名檢查', () => {
  it('原樣回傳中文時判定失敗', () => {
    const result = sanitizeJa('你好，今天過得還好嗎？')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('假名')
  })

  it('全漢字的日文（了解。）也刻意判定失敗', () => {
    expect(sanitizeJa('了解。').ok).toBe(false)
  })

  it('純英文判定失敗', () => {
    expect(sanitizeJa('Hello there!').ok).toBe(false)
  })

  it('只有標籤沒有文字時判定失敗', () => {
    expect(sanitizeJa('[cheerful, animated]').ok).toBe(false)
  })

  it('半形片假名也算假名', () => {
    expect(sanitizeJa('\uff66\uff94\uff70\uff7e').ok).toBe(true)
  })

  it('漢字＋假名＋英文混用時通過', () => {
    const result = sanitizeJa('[calm]今日はいい天気だネ、バカンス！')
    expect(result.ok).toBe(true)
  })
})

describe('sanitizeJa：空輸出', () => {
  it('空字串與純空白都失敗', () => {
    expect(sanitizeJa('')).toEqual({ ok: false, reason: '輸出是空的' })
    expect(sanitizeJa('  \n  \n ')).toEqual({ ok: false, reason: '輸出是空的' })
  })
})
