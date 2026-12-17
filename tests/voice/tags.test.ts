import { describe, expect, it } from 'vitest'
import { DEFAULT_DELIVERY_TAG, RANGE_TAGS } from '@shared/constants'
import { correctTags } from '../../src/main/voice/tags'

/** 工具：fixes 裡是否有包含某字串的項目。 */
function hasFix(fixes: string[], keyword: string): boolean {
  return fixes.some((fix) => fix.includes(keyword))
}

describe('correctTags：全形轉半形', () => {
  it('全形方括號與角括號都轉半形', () => {
    const result = correctTags('［Cheerful］こんにちは')
    expect(result.ja).toBe('[cheerful]こんにちは')
    expect(hasFix(result.fixes, '全形括號轉半形')).toBe(true)
  })

  it('全形範圍標籤連同全形斜線一起轉（voice-tags §9 範例）', () => {
    const result = correctTags('＜soft＞おやすみ。＜／soft＞')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]<soft>おやすみ。</soft>`)
    expect(hasFix(result.fixes, '全形括號轉半形')).toBe(true)
  })
})

describe('correctTags：自由標籤', () => {
  it('內容轉小寫、收斂空白', () => {
    expect(correctTags('[Shy,  Breathy]あの～').ja).toBe('[shy, breathy]あの～')
    expect(hasFix(correctTags('[Shy]あ').fixes, '自由標籤轉小寫')).toBe(true)
  })

  it('已經是小寫就不動、不報修正', () => {
    const result = correctTags('[soft breathy giggle]もう？')
    expect(result.ja).toBe('[soft breathy giggle]もう？')
    expect(result.fixes).toEqual([])
  })

  it('移除 [n] 與大寫 [N]（句首沒有語氣標籤，所以照樣補預設標籤）', () => {
    const result = correctTags('こんにちは[n]今日はいい天気')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]こんにちは今日はいい天気`)
    expect(hasFix(result.fixes, '移除 [n]')).toBe(true)
    expect(hasFix(correctTags('[N]こんにちは').fixes, '移除 [N]')).toBe(true)
  })

  it('移除空標籤', () => {
    const result = correctTags('[]こんにちは')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]こんにちは`)
    expect(hasFix(result.fixes, '移除空標籤')).toBe(true)
  })

  it('巢狀括號移除外層、保留內層', () => {
    const result = correctTags('[[shy]]こんにちは')
    expect(result.ja).toBe('[shy]こんにちは')
    expect(hasFix(result.fixes, '移除巢狀括號')).toBe(true)
  })
})

describe('correctTags：句首語氣標籤', () => {
  it('沒有標籤時補上預設的 [cheerful, animated]', () => {
    const result = correctTags('こんにちは！')
    expect(result.ja).toBe('[cheerful, animated]こんにちは！')
    expect(hasFix(result.fixes, '句首補預設語氣標籤')).toBe(true)
  })

  it('句首已有自由標籤（含事件標籤）就不補', () => {
    expect(correctTags('[soft breathy giggle]もう？').ja).toBe('[soft breathy giggle]もう？')
    expect(correctTags('[calm]はじめます。').ja).toBe('[calm]はじめます。')
  })

  it('句首是範圍標籤時照樣補（語氣標籤必須在最前面）', () => {
    const result = correctTags('<soft>[gentle]眠れないの?</soft>')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]<soft>[gentle]眠れないの?</soft>`)
  })

  it('空輸入不補標籤', () => {
    expect(correctTags('')).toEqual({ ja: '', fixes: [] })
  })
})

describe('correctTags：範圍標籤白名單', () => {
  it('7 個白名單名稱全部保留', () => {
    for (const name of RANGE_TAGS) {
      const result = correctTags(`<${name}>こんにちは</${name}>`)
      expect(result.ja).toContain(`<${name}>こんにちは</${name}>`)
    }
  })

  it('非白名單標籤移除、內容保留', () => {
    const result = correctTags('<happy>やった！</happy>')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]やった！`)
    expect(hasFix(result.fixes, '移除非白名單範圍標籤 <happy>')).toBe(true)
    expect(hasFix(result.fixes, '移除非白名單範圍標籤 </happy>')).toBe(true)
  })

  it('大小寫不合的白名單標籤正規化成小寫', () => {
    const result = correctTags('<Soft>おやすみ</Soft>')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]<soft>おやすみ</soft>`)
    expect(hasFix(result.fixes, '範圍標籤名稱正規化 <Soft>→<soft>')).toBe(true)
  })

  it('巢狀的白名單標籤原樣保留', () => {
    const input = '<soft><slow>あ</slow></soft>'
    const result = correctTags(input)
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]${input}`)
    expect(result.fixes).toEqual([`句首補預設語氣標籤 [${DEFAULT_DELIVERY_TAG}]`])
  })

  it('未關閉的範圍標籤在結尾補關閉', () => {
    const result = correctTags('<soft><slow>あ、もう眠くない</slow>よ')
    expect(result.ja).toBe(
      `[${DEFAULT_DELIVERY_TAG}]<soft><slow>あ、もう眠くない</slow>よ</soft>`
    )
    expect(hasFix(result.fixes, '補上未關閉的範圍標籤 </soft>')).toBe(true)
  })

  it('多餘的關閉標籤移除', () => {
    const result = correctTags('あ</soft>')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]あ`)
    expect(hasFix(result.fixes, '移除多餘的關閉標籤 </soft>')).toBe(true)
  })

  it('範圍標籤內的自由標籤照常小寫化', () => {
    const result = correctTags('<soft>[Shy, Breathy]こんばんは</soft>')
    expect(result.ja).toBe(`[${DEFAULT_DELIVERY_TAG}]<soft>[shy, breathy]こんばんは</soft>`)
  })
})

describe('correctTags：一般文字不受影響', () => {
  it('沒有標籤的純日文只補句首標籤', () => {
    const result = correctTags('おやすみ。')
    expect(result.ja).toBe('[cheerful, animated]おやすみ。')
  })

  it('比較運算子的小於符號不會被當成標籤', () => {
    const result = correctTags('3<5 だね')
    expect(result.ja).toBe('[cheerful, animated]3<5 だね')
  })
})
