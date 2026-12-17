import { describe, expect, it } from 'vitest'
import { preprocessZh } from '../../src/main/voice/preprocess'

describe('preprocessZh：Markdown 與行內程式碼', () => {
  it('移除粗體、斜體、刪除線標記，保留文字', () => {
    const result = preprocessZh('**重要**：這個*很*好吃，~~過期~~別吃。')
    expect(result.text).toBe('重要：這個很好吃，過期別吃。')
    expect(result.skippable).toBe(false)
  })

  it('移除行首標題、引用、清單符號', () => {
    expect(preprocessZh('# 標題內容').text).toBe('標題內容')
    expect(preprocessZh('> 引用內容').text).toBe('引用內容')
    expect(preprocessZh('- 項目一').text).toBe('項目一')
  })

  it('底線強調不會拆散 snake_case', () => {
    expect(preprocessZh('變數 foo_bar_baz 名字').text).toBe('變數 foo_bar_baz 名字')
    expect(preprocessZh('_提醒_一下').text).toBe('提醒一下')
  })

  it('移除行內程式碼', () => {
    expect(preprocessZh('執行 `npm test` 就行').text).toBe('執行 就行')
  })

  it('Markdown 連結只留文字，圖片整個移除', () => {
    expect(preprocessZh('[GitHub](https://github.com) 看看').text).toBe('GitHub 看看')
    expect(preprocessZh('![圖片](https://a.com/x.png)你好').text).toBe('你好')
  })
})

describe('preprocessZh：emoji、URL、路徑', () => {
  it('移除 emoji', () => {
    expect(preprocessZh('今天天氣真好😀🎉').text).toBe('今天天氣真好')
  })

  it('移除 URL，遇到中文標點停止', () => {
    expect(preprocessZh('看看 https://example.com/foo?bar=1 很棒').text).toBe('看看 很棒')
    expect(preprocessZh('連結 https://a.com/b，存好了').text).toBe('連結 ，存好了')
    expect(preprocessZh('開 www.example.org 看看').text).toBe('開 看看')
  })

  it('移除 Unix、Windows、家目錄與相對路徑', () => {
    expect(preprocessZh('檔案在 /Users/demo/notes/a.txt 裡').text).toBe('檔案在 裡')
    expect(preprocessZh('存到 C:\\Users\\demo\\a.txt 了').text).toBe('存到 了')
    expect(preprocessZh('設定在 ~/notes/x.md 裡').text).toBe('設定在 裡')
    expect(preprocessZh('see ./src/a.ts ok').text).toBe('see ok')
  })

  it('日期與斜線字不會被誤判為路徑', () => {
    expect(preprocessZh('2026/12/17 那天').text).toBe('2026/12/17 那天')
    expect(preprocessZh('和/或 都行').text).toBe('和/或 都行')
  })

  it('只剩 URL 時視為可跳過', () => {
    const result = preprocessZh('https://example.com')
    expect(result.text).toBe('')
    expect(result.skippable).toBe(true)
  })
})

describe('preprocessZh：情緒標籤', () => {
  it('取出句首 [happy] 並從句子移除', () => {
    const result = preprocessZh('[happy]太高興了！')
    expect(result.emotion).toBe('happy')
    expect(result.text).toBe('太高興了！')
  })

  it('忽略大小寫與前後空白', () => {
    const result = preprocessZh('  [Worried] 你還好嗎')
    expect(result.emotion).toBe('worried')
    expect(result.text).toBe('你還好嗎')
  })

  it('只有情緒標籤時沒有可翻譯內容', () => {
    const result = preprocessZh('[happy]')
    expect(result.emotion).toBe('happy')
    expect(result.text).toBe('')
    expect(result.skippable).toBe(true)
  })

  it('句子中間出現的括號標籤不算情緒標籤', () => {
    const result = preprocessZh('他說[happy]你好')
    expect(result.emotion).toBe(null)
  })
})

describe('preprocessZh：只剩標點或空白', () => {
  it('純標點、空白、emoji 都是 skippable', () => {
    for (const input of ['。。。？？', '……', '   ', '', '😀😀', '~~~']) {
      const result = preprocessZh(input)
      expect(result.skippable, `input=${JSON.stringify(input)}`).toBe(true)
    }
  })

  it('有文字或數字就不跳過', () => {
    expect(preprocessZh('嗯。').skippable).toBe(false)
    expect(preprocessZh('3.14 圓周率').skippable).toBe(false)
    expect(preprocessZh('A').skippable).toBe(false)
  })
})
