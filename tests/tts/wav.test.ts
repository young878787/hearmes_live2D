import { describe, expect, it } from 'vitest'
import { parseWav } from '../../src/main/tts/wav'
import { buildWav, writeAsciiTag } from './fakes'

describe('parseWav', () => {
  it('正常 wav：算出取樣率、聲道、位元組率與時長', () => {
    // 24kHz／mono／16bit → byteRate 48000；data 48000 bytes → 1000ms。
    expect(parseWav(buildWav())).toEqual({
      sampleRate: 24_000,
      channels: 1,
      byteRate: 48_000,
      durationMs: 1_000
    })
  })

  it('不同取樣率與聲道也算對', () => {
    // 44.1kHz／stereo／16bit → byteRate 176400；data 17640 bytes → 100ms。
    const info = parseWav(buildWav({ sampleRate: 44_100, channels: 2, dataBytes: 17_640 }))
    expect(info.byteRate).toBe(176_400)
    expect(info.durationMs).toBe(100)
  })

  it('時長四捨五入到毫秒', () => {
    // byteRate 48000：24 bytes → 0.5ms → 1；11 bytes → 0.23ms → 0。
    expect(parseWav(buildWav({ dataBytes: 24 })).durationMs).toBe(1)
    expect(parseWav(buildWav({ dataBytes: 11 })).durationMs).toBe(0)
  })

  it('跳過不認識的 chunk（含奇數長度的補位）', () => {
    // 'x' 只有 1 byte，chunk 之後要補一個 0 才是偶數長度。
    const info = parseWav(buildWav({ leadingChunks: ['LIST', 'fact', 'x'] }))
    expect(info.durationMs).toBe(1_000)
  })

  it('data 宣告長度超過實際內容時夾到剩餘位元組', () => {
    // 串流式 wav 常見：data 長度填 0xFFFFFFFF 或填一個比實際大的值。
    const info = parseWav(buildWav({ declaredDataSize: 0xffffffff }))
    expect(info.durationMs).toBe(1_000)
  })

  it('data 區塊是空的就拋錯', () => {
    expect(() => parseWav(buildWav({ dataBytes: 0 }))).toThrow(/沒有音訊資料/)
  })

  it('完全沒有 data chunk 就拋錯', () => {
    expect(() => parseWav(buildWav({ omitData: true }))).toThrow(/沒有音訊資料/)
  })

  it('不是 wav 就拋錯', () => {
    const bytes = new TextEncoder().encode('{"error":"model not found"}')
    expect(() => parseWav(bytes.buffer as ArrayBuffer)).toThrow(/不是 wav/)
  })

  it('檔頭太短就拋錯', () => {
    expect(() => parseWav(new ArrayBuffer(4))).toThrow(/太小/)
  })

  it('取樣率是 0 就拋錯', () => {
    expect(() => parseWav(buildWav({ sampleRate: 0, byteRate: 0 }))).toThrow(/取樣率/)
  })

  it('byteRate 留 0 時用取樣率×聲道×位元組數推導', () => {
    const info = parseWav(buildWav({ byteRate: 0 }))
    expect(info.byteRate).toBe(48_000)
    expect(info.durationMs).toBe(1_000)
  })

  it('byteRate 與 bitsPerSample 都是 0 就推導不出來，拋錯', () => {
    expect(() => parseWav(buildWav({ byteRate: 0, bitsPerSample: 0 }))).toThrow(/算不出位元組率/)
  })

  it('fmt 區塊不完整就拋錯', () => {
    // 只有 RIFF／WAVE 標頭＋一個長度不足的 fmt chunk。
    const buffer = new ArrayBuffer(12 + 8 + 4)
    const view = new DataView(buffer)
    writeAsciiTag(view, 0, 'RIFF')
    view.setUint32(4, 12, true)
    writeAsciiTag(view, 8, 'WAVE')
    writeAsciiTag(view, 12, 'fmt ')
    view.setUint32(16, 4, true)
    expect(() => parseWav(buffer)).toThrow(/fmt/)
  })
})