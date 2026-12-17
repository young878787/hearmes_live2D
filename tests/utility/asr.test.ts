import type { OnlineRecognizerResult } from 'sherpa-onnx-node'

import { describe, expect, it } from 'vitest'

import { AsrSession, type OnlineRecognizerLike, type OnlineStreamLike } from '../../src/utility/asr'

/**
 * `AsrSession` 的狀態機比想像中複雜：`finish()` 會開一條新 stream，
 * 而「正在收尾」的護欄如果不拆掉，下一次 `push()` 會被整個吞掉。
 * 這個 bug 在「只講一句」的測試裡看不出來，只有實機連講兩句才會發現。
 */

class FakeStream implements OnlineStreamLike {
  readonly accepted: number[] = []
  /** 還沒解掉的幀數；`decode()` 會扣掉，模擬 sherpa 的逐幀解碼。 */
  pending = 0
  finished = 0

  acceptWaveform(waveform: { samples: Float32Array; sampleRate: number }): void {
    this.accepted.push(waveform.samples.length)
    this.pending += 1
  }

  inputFinished(): void {
    this.finished += 1
  }
}

/** 可腳本化的假 recognizer：`texts` 依序是每次 `getResult()` 要回的文字。 */
class FakeRecognizer implements OnlineRecognizerLike {
  readonly streams: FakeStream[] = []

  constructor(private readonly texts: string[] = []) {}

  createStream(): OnlineStreamLike {
    const stream = new FakeStream()
    this.streams.push(stream)
    return stream
  }

  isReady(stream: OnlineStreamLike): boolean {
    return (stream as FakeStream).pending > 0
  }

  decode(stream: OnlineStreamLike): void {
    const fake = stream as FakeStream
    fake.pending -= 1
  }

  getResult(): OnlineRecognizerResult {
    const text = this.texts.shift() ?? ''
    return resultOf(text)
  }
}

/** `AsrSession` 只讀 `text`，但型別要求完整結果，其餘欄位填佔位值。 */
function resultOf(text: string) {
  return {
    text,
    tokens: [],
    timestamps: [],
    ys_probs: [],
    segment: 0,
    num_trailing_blanks: 0,
    start_time: 0,
    is_final: false,
    is_eof: false
  }
}

describe('AsrSession', () => {
  it('finish() 之後還要能繼續收音訊（第二句不能消失）', () => {
    const recognizer = new FakeRecognizer(['第一句', '第二句'])
    const session = new AsrSession(recognizer)

    session.push(new Float32Array(1600))
    expect(session.finish()?.text).toBe('第一句')

    // 關鍵：finish() 之後 push 必須還能夠進 stream，否則第二句整個消失。
    session.push(new Float32Array(1600))
    expect(recognizer.streams).toHaveLength(2)
    expect(recognizer.streams[1]?.accepted).toEqual([1600])
    expect(session.decode()?.text).toBe('第二句')
  })

  it('連續 finish() 不會爆，第二次沒有文字就回 null', () => {
    const recognizer = new FakeRecognizer(['第一句', ''])
    const session = new AsrSession(recognizer)

    session.push(new Float32Array(1600))
    expect(session.finish()?.text).toBe('第一句')
    expect(session.finish()).toBeNull()
  })

  it('decode() 只在新文字出現時才回報', () => {
    const recognizer = new FakeRecognizer(['你好', '你好啊'])
    const session = new AsrSession(recognizer)

    session.push(new Float32Array(1600))
    expect(session.decode()?.text).toBe('你好')
    expect(session.decode()).toBeNull()
    session.push(new Float32Array(1600))
    expect(session.decode()?.text).toBe('你好啊')
  })

  it('discard() 會開新 stream 並清掉已回報的文字', () => {
    const recognizer = new FakeRecognizer(['殘留'])
    const session = new AsrSession(recognizer)

    session.push(new Float32Array(1600))
    session.discard()
    expect(recognizer.streams).toHaveLength(2)

    session.push(new Float32Array(1600))
    expect(recognizer.streams[1]?.accepted).toEqual([1600])
  })
})