import { describe, expect, it } from 'vitest'

import { VAD_THRESHOLD, VAD_WINDOW_SAMPLES } from '../../src/utility/constants'
import {
  SherpaVadRunner,
  VadWindowAccumulator,
  buildVadConfig,
  describeError,
  pickVadConstructor
} from '../../src/utility/vad'

/**
 * `VadWindowAccumulator` 是 S4 裡少數能脫離原生 addon 測試的部分，
 * 但它恰好是最容易出錯的地方：Renderer 送來的塊長是 1600，
 * 而 Silero VAD 只吃 512 的倍數，1600 % 512 ≠ 0，所以跨塊的邊界一定要對準。
 */

/** 收集累加器吐出的每個窗，回傳窗的總數與內容。 */
function collect(windowSamples: number, chunks: number[][]) {
  const windows: number[][] = []
  const acc = new VadWindowAccumulator(windowSamples, (w) => windows.push(Array.from(w)))
  for (const chunk of chunks) acc.push(Float32Array.from(chunk))
  return { windows, acc }
}

describe('VadWindowAccumulator：跨塊邊界', () => {
  it('塊長正好是窗長倍數時，每塊立刻吐完', () => {
    const { windows } = collect(4, [[1, 2, 3, 4], [5, 6, 7, 8]])
    expect(windows).toEqual([[1, 2, 3, 4], [5, 6, 7, 8]])
  })

  it('塊長不是倍數時，跨塊把窗拼完整（1600 → 512 的真實比例縮小版）', () => {
    // 窗長 5、塊長 3：湊滿 5 才吐一個窗，湊不滿的留在緩衝裡。
    const { windows, acc } = collect(5, [[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11]])
    expect(windows).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10]
    ])
    // 剩下的 11 不該被當成一個「窗」吐出去。
    expect(acc.pending).toBe(1)
  })

  it('取樣不會重複也不會漏掉（順序保持原樣）', () => {
    // 4800 個取樣、窗長 512 → 吐 9 個完整窗（4608 個），剩 192 個還攢著。
    const { windows } = collect(512, [
      Array.from({ length: 1600 }, (_, i) => i),
      Array.from({ length: 1600 }, (_, i) => i + 1600),
      Array.from({ length: 1600 }, (_, i) => i + 3200)
    ])
    const flat = windows.flat()
    expect(flat.length).toBe(4608)
    expect(flat.slice(0, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(flat[flat.length - 1]).toBe(4607)
    // 每個窗都是完整 512，沒有被塊邊界切短。
    for (const w of windows) expect(w.length).toBe(512)
  })

  it('push 回傳這次吐出的窗數', () => {
    const acc = new VadWindowAccumulator(4, () => undefined)
    // [1,2] 還差 2 個 → 不吐。
    expect(acc.push(Float32Array.from([1, 2]))).toBe(0)
    // 補到 4 個吐 [1,2,3,4]，剩 [5,6]。
    expect(acc.push(Float32Array.from([3, 4, 5, 6]))).toBe(1)
    // 再補 2 個湊滿 → 吐 [5,6,7,8]。
    expect(acc.push(Float32Array.from([7, 8]))).toBe(1)
    expect(acc.pending).toBe(0)
  })

  it('空塊不會產生空窗', () => {
    const { windows } = collect(4, [[], [1, 2, 3, 4], []])
    expect(windows).toEqual([[1, 2, 3, 4]])
  })

  it('reset 丟掉攢了一半的窗（打斷時舊語音不該混進新一輪）', () => {
    const windows: number[][] = []
    const acc = new VadWindowAccumulator(4, (w) => windows.push(Array.from(w)))
    acc.push(Float32Array.from([1, 2]))
    acc.reset()
    expect(acc.pending).toBe(0)
    acc.push(Float32Array.from([3, 4, 5, 6]))
    // 如果 reset 沒清乾淨，這裡會變成 [1,2,3,4]。
    expect(windows).toEqual([[3, 4, 5, 6]])
  })

  it('交給回調的是內部緩衝的 view，回調期間內容正確', () => {
    const snapshots: number[][] = []
    const acc = new VadWindowAccumulator(4, (w) => snapshots.push(Array.from(w)))
    acc.push(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]))
    expect(snapshots).toEqual([[1, 2, 3, 4], [5, 6, 7, 8]])
  })

  it('窗長不是正整數時直接報錯，不靜默算出垃圾', () => {
    expect(() => new VadWindowAccumulator(0, () => undefined)).toThrow()
    expect(() => new VadWindowAccumulator(-1, () => undefined)).toThrow()
    expect(() => new VadWindowAccumulator(1.5, () => undefined)).toThrow()
  })
})

describe('buildVadConfig', () => {
  it('填的是秒不是毫秒（sherpa 的單位契約最容易搞錯）', () => {
    const config = buildVadConfig('/tmp/silero_vad.onnx')
    expect(config.sileroVad?.model).toBe('/tmp/silero_vad.onnx')
    expect(config.sileroVad?.threshold).toBe(VAD_THRESHOLD)
    expect(config.sileroVad?.windowSize).toBe(VAD_WINDOW_SAMPLES)
    // 這三個都是秒；如果是毫秒代表有人填錯了單位。
    expect(config.sileroVad!.minSilenceDuration!).toBeLessThan(10)
    expect(config.sileroVad!.minSpeechDuration!).toBeLessThan(10)
    expect(config.sileroVad!.maxSpeechDuration!).toBeLessThan(120)
  })

  it('overrides 可以蓋掉預設（例如測試想放寬門檻）', () => {
    const config = buildVadConfig('/tmp/m.onnx', {
      sileroVad: { model: '/tmp/m.onnx', threshold: 0.9, windowSize: 256 }
    })
    expect(config.sileroVad?.threshold).toBe(0.9)
    expect(config.sileroVad?.windowSize).toBe(256)
  })
})

describe('describeError', () => {
  it('Error 只取第一行，避免 stack 的換行把 log 弄亂', () => {
    expect(describeError(new Error('第一行\n    at foo'))).toBe('第一行')
  })

  it('非 Error 也轉成字串', () => {
    expect(describeError('炸了')).toBe('炸了')
    expect(describeError(42)).toBe('42')
  })
})

/**
 * `sherpa-onnx-node` 是 CJS，Node 的 named-export 分析只認出物件字面量的第一個鍵：
 * 實測命名空間是 `{ OnlineRecognizer, default, module.exports }`，`mod.Vad` 是 undefined。
 * 只讀 named export 會讓 VAD 無聲失效（實機跑過才會看到 `mod.Vad is not a constructor`）。
 */
describe('pickVadConstructor', () => {
  class FakeVad {}

  it('named export 有就用它', () => {
    expect(pickVadConstructor({ Vad: FakeVad })).toBe(FakeVad)
  })

  it('named export 沒有就退到 default（sherpa-onnx-node 的實際形狀）', () => {
    const namespace = { OnlineRecognizer: class {}, default: { Vad: FakeVad, OnlineRecognizer: class {} } }
    expect(pickVadConstructor(namespace)).toBe(FakeVad)
  })

  it('兩邊都沒有就回 null，讓呼叫端降級而不是 throw', () => {
    expect(pickVadConstructor({ OnlineRecognizer: class {} })).toBeNull()
    expect(pickVadConstructor({ default: {} })).toBeNull()
  })

  it('Vad 不是函式時也不算數', () => {
    expect(pickVadConstructor({ Vad: undefined, default: { Vad: 'Vad' } })).toBeNull()
  })

  it('非物件輸入回 null', () => {
    expect(pickVadConstructor(null)).toBeNull()
    expect(pickVadConstructor('sherpa')).toBeNull()
  })
})

/**
 * `SherpaVadRunner.drain()` 只有一行容易踩雷：sherpa 的 `front()` 預設值是
 * `enableExternalBuffer = true`，那需要建立 VAD 時掛 external buffer helper。
 * 我們沒掛，native 會直接拋「External buffers are not allowed」——而這個例外發生在
 * utility process 裡，會把整條語音引擎弄掛（實機驗證時就是這樣，只聽一句話就當機）。
 */
describe('SherpaVadRunner：drain 的 front 呼叫', () => {
  /** 只記錄呼叫參數的假 VAD；佇列放一段就空。 */
  function fakeVad(segments: Array<{ start: number; samples: Float32Array }>) {
    const calls: Array<boolean | undefined> = []
    let index = 0
    return {
      calls,
      vad: {
        acceptWaveform: () => undefined,
        isDetected: () => false,
        isEmpty: () => index >= segments.length,
        front: (enableExternalBuffer?: boolean) => {
          calls.push(enableExternalBuffer)
          return segments[index] ?? { start: 0, samples: new Float32Array(0) }
        },
        pop: () => {
          index += 1
        },
        clear: () => undefined,
        reset: () => undefined
      }
    }
  }

  it('front() 一定要傳 false（用預設值會被 native 拒絕並弄掛 process）', () => {
    const samples = new Float32Array(8)
    const { calls, vad } = fakeVad([{ start: 0, samples }])
    const runner = new SherpaVadRunner(vad as never)

    expect(runner.drain()).toHaveLength(1)
    expect(calls).toEqual([false])
  })

  it('領完後回傳空陣列，不會無限迴圈', () => {
    const { vad } = fakeVad([{ start: 0, samples: new Float32Array(4) }])
    const runner = new SherpaVadRunner(vad as never)

    expect(runner.drain()).toHaveLength(1)
    expect(runner.drain()).toHaveLength(0)
  })
})
