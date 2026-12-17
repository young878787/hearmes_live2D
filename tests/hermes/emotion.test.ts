import { describe, expect, it } from 'vitest'
import { emotionToCue } from '../../src/main/hermes/emotion'

describe('emotionToCue', () => {
  it('計畫 §1.5 規定的對應', () => {
    expect(emotionToCue('happy')).toBe('happy')
    expect(emotionToCue('excited')).toBe('happy')
    expect(emotionToCue('glad')).toBe('happy')
    expect(emotionToCue('worried')).toBe('worried')
    expect(emotionToCue('sad')).toBe('worried')
    expect(emotionToCue('concern')).toBe('worried')
    expect(emotionToCue('teasing')).toBe('teasing')
    expect(emotionToCue('smug')).toBe('teasing')
    expect(emotionToCue('surprised')).toBe('surprised')
    expect(emotionToCue('shock')).toBe('surprised')
    expect(emotionToCue('thinking')).toBe('thinking')
    expect(emotionToCue('hmm')).toBe('thinking')
  })

  it('大小寫與前後空白不拘', () => {
    expect(emotionToCue('Happy')).toBe('happy')
    expect(emotionToCue('  HAPPY  ')).toBe('happy')
  })

  it('帶方括號的標籤視為同一個', () => {
    expect(emotionToCue('[happy]')).toBe('happy')
    expect(emotionToCue('[ Worried ]')).toBe('worried')
  })

  it('null、空字串與未知標籤回傳 null', () => {
    expect(emotionToCue(null)).toBe(null)
    expect(emotionToCue('')).toBe(null)
    expect(emotionToCue('   ')).toBe(null)
    expect(emotionToCue('[]')).toBe(null)
    expect(emotionToCue('angry')).toBe(null)
    expect(emotionToCue('happy, playful')).toBe(null)
  })

  it('不會把 cue 名稱當成情緒標籤', () => {
    // idle／focus／listening 是 UI 狀態，不是 Hermes 的情緒標籤。
    expect(emotionToCue('idle')).toBe(null)
    expect(emotionToCue('focus')).toBe(null)
  })
})
