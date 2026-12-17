import { describe, expect, it } from 'vitest'

import {
  MAX_PCM_SAMPLES_PER_CHUNK,
  isInboundMessage,
  isOutboundMessage,
  readPcmChunk,
  samplesToMs
} from '../../src/shared/utility-protocol'

/**
 * 協議是跨 process 的邊界，所以這裡的重點是「壞資料進來會怎樣」：
 * 驗證函式必須回傳 false／null 讓呼叫端丟掉，而不是 throw
 * （utility process 掛掉會讓整個收音停擺，代價比丟一封訊息大）。
 */

describe('protocol：readPcmChunk', () => {
  it('Float32Array 原樣通過（不複制，高頻路徑省一次配置）', () => {
    const input = Float32Array.from([0.1, -0.2, 0.3])
    expect(readPcmChunk(input)).toBe(input)
  })

  it('普通 number[] 會轉成 Float32Array', () => {
    const out = readPcmChunk([0.5, -0.5, 0])
    expect(out).toBeInstanceOf(Float32Array)
    expect(Array.from(out!)).toEqual([0.5, -0.5, 0])
  })

  it('超出 [-1, 1] 的取樣被限縮', () => {
    const out = readPcmChunk([2, -3, 0.5])
    expect(Array.from(out!)).toEqual([1, -1, 0.5])
  })

  it('NaN／Infinity 歸零，不丟整塊', () => {
    const out = readPcmChunk([Number.NaN, Number.POSITIVE_INFINITY, 0.25])
    expect(Array.from(out!)).toEqual([0, 0, 0.25])
  })

  it('空陣列、超過上限、型別不對都回傳 null', () => {
    expect(readPcmChunk([])).toBeNull()
    expect(readPcmChunk(new Float32Array(0))).toBeNull()
    expect(readPcmChunk(new Float32Array(MAX_PCM_SAMPLES_PER_CHUNK + 1))).toBeNull()
    expect(readPcmChunk('abc')).toBeNull()
    expect(readPcmChunk(null)).toBeNull()
    expect(readPcmChunk(undefined)).toBeNull()
    expect(readPcmChunk({ 0: 0.1, length: 1 })).toBeNull()
  })

  it('剛好等於上限的塊可以通過', () => {
    const atLimit = new Float32Array(MAX_PCM_SAMPLES_PER_CHUNK)
    expect(readPcmChunk(atLimit)).toBe(atLimit)
  })
})

describe('protocol：inbound 驗證', () => {
  it('四種合法訊息都通過', () => {
    expect(isInboundMessage({ type: 'start' })).toBe(true)
    expect(isInboundMessage({ type: 'start', modelsRoot: '/tmp/models' })).toBe(true)
    expect(isInboundMessage({ type: 'pcm', samples: new Float32Array(16) })).toBe(true)
    expect(isInboundMessage({ type: 'barge-in' })).toBe(true)
    expect(isInboundMessage({ type: 'stop' })).toBe(true)
  })

  it('缺 type、型別不對、多出來的怪東西都擋掉', () => {
    expect(isInboundMessage({})).toBe(false)
    expect(isInboundMessage({ type: 'nope' })).toBe(false)
    expect(isInboundMessage(null)).toBe(false)
    expect(isInboundMessage('pcm')).toBe(false)
    expect(isInboundMessage([])).toBe(false)
    expect(isInboundMessage({ type: 'start', modelsRoot: 42 })).toBe(false)
  })
})

describe('protocol：outbound 驗證', () => {
  it('ready 需要完整的 readiness 結構', () => {
    const good = {
      type: 'ready',
      readiness: { vad: true, asr: false, turn: true, sherpaVersion: '2.0.4', modelsRoot: '/m' }
    }
    expect(isOutboundMessage(good)).toBe(true)
    expect(isOutboundMessage({ type: 'ready', readiness: { vad: true } })).toBe(false)
    expect(isOutboundMessage({ type: 'ready' })).toBe(false)
  })

  it('turn:complete 的 reason 必須是白名單裡的字串', () => {
    expect(isOutboundMessage({ type: 'turn:complete', reason: 'model', probability: 0.9 })).toBe(true)
    expect(isOutboundMessage({ type: 'turn:complete', reason: 'cancelled', probability: null })).toBe(true)
    expect(isOutboundMessage({ type: 'turn:complete', reason: 'whatever', probability: null })).toBe(false)
    expect(isOutboundMessage({ type: 'turn:complete', reason: 'model', probability: 'high' })).toBe(false)
  })

  it('error 的 stage 必須是已知階段', () => {
    expect(isOutboundMessage({ type: 'error', stage: 'vad', message: 'x', fatal: false })).toBe(true)
    expect(isOutboundMessage({ type: 'error', stage: 'gpu', message: 'x', fatal: false })).toBe(false)
  })

  it('asr／turn／metrics 的欄位型別要對', () => {
    expect(isOutboundMessage({ type: 'asr:partial', text: '你好', segment: 0 })).toBe(true)
    expect(isOutboundMessage({ type: 'asr:partial', text: 1, segment: 0 })).toBe(false)
    expect(isOutboundMessage({ type: 'turn:probe', probability: 0.2, speechMs: 500 })).toBe(true)
    expect(isOutboundMessage({ type: 'metrics', asrRtf: 0.3, turnMs: 120, speechMs: 900 })).toBe(true)
    expect(isOutboundMessage({ type: 'metrics', asrRtf: 0.3, turnMs: 120 })).toBe(false)
    expect(isOutboundMessage({ type: 'speech:end', atMs: 10 })).toBe(false)
  })

  it('speech:sustained 要同時有 atMs 與 speechMs（Barge-in 觸發線）', () => {
    expect(isOutboundMessage({ type: 'speech:sustained', atMs: 1200, speechMs: 200 })).toBe(true)
    expect(isOutboundMessage({ type: 'speech:sustained', atMs: 1200 })).toBe(false)
    expect(isOutboundMessage({ type: 'speech:sustained', atMs: 'now', speechMs: 200 })).toBe(false)
  })

  it('驗證過的訊息可以直接結構複制過 MessagePort（欄位都是可序列化的）', () => {
    // structured clone 會保留 Float32Array，所以這條只是確認沒有函式／Symbol 混進去。
    const message = { type: 'speech:end', atMs: 1234, durationMs: 56.25 }
    expect(isOutboundMessage(message)).toBe(true)
    expect(JSON.parse(JSON.stringify(message))).toEqual(message)
  })
})

describe('protocol：samplesToMs', () => {
  it('16k 下 1600 個取樣是 100ms', () => {
    expect(samplesToMs(1600)).toBe(100)
  })

  it('可以指定其他取樣率', () => {
    expect(samplesToMs(4800, 48_000)).toBe(100)
  })
})