/**
 * `src/renderer/audio/capture.ts` 的測試。
 *
 * 這份測試刻意不碰真實 WebAudio：`createAudioCapture()` 的所有宿主能力都從
 * `CaptureHost` 注入，所以塞一組假物件就能驗「圖有沒有接對、塊有沒有切對、
 * 停下來有沒有拆乾淨」，不需要麥克風、不需要 DOM。
 *
 * 唯一沒測到的是 `defaultHost()`（那是唯一的 `globalThis` 邊界）與
 * AudioWorklet 字串本身的語法——字串只有運行時會炸，所以這裡改驗關鍵字與塊長有沒有嵌進去。
 */

import { describe, expect, it } from 'vitest'
import {
  CHUNK_SAMPLES,
  ChunkAccumulator,
  SAMPLE_RATE,
  WORKLET_NAME,
  buildWorkletSource,
  captureConstraints,
  createAudioCapture,
  defaultHost,
  downmixToMono,
  type AudioContextLike,
  type AudioNodeLike,
  type CaptureHost,
  type GainNodeLike,
  type MediaStreamLike,
  type MediaStreamTrackLike
} from '../../src/renderer/audio/capture'

// ── 假宿主 ────────────────────────────────────────────────

class FakeTrack implements MediaStreamTrackLike {
  stopped = 0
  stop(): void {
    this.stopped += 1
  }
}

class FakeStream implements MediaStreamLike {
  constructor(readonly tracks: FakeTrack[] = [new FakeTrack()]) {}
  getAudioTracks(): MediaStreamTrackLike[] {
    return this.tracks
  }
}

class FakeNode implements AudioNodeLike {
  connected: AudioNodeLike[] = []
  disconnected = 0
  connect(target: AudioNodeLike): unknown {
    this.connected.push(target)
    return target
  }
  disconnect(): void {
    this.disconnected += 1
  }
}

class FakeGain extends FakeNode implements GainNodeLike {
  readonly gain = { value: 1 }
}

interface FakePort {
  onmessage: ((event: { data?: { type?: string; samples?: Float32Array } }) => void) | null
  posted: Array<{ message: unknown; transfer?: unknown[] }>
  postMessage(message: unknown, transfer?: unknown[]): void
}

class FakeWorkletNode extends FakeNode {
  readonly port: FakePort = {
    onmessage: null,
    posted: [],
    postMessage(message: unknown, transfer?: unknown[]): void {
      this.posted.push({ message, transfer })
    }
  }
}

class FakeContext implements AudioContextLike {
  readonly sampleRate: number
  readonly destination = new FakeNode()
  readonly source = new FakeNode()
  readonly worklet: FakeWorkletNode
  readonly gains: FakeGain[] = []
  readonly addedModules: string[] = []
  resumes = 0
  closed = 0

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate
    this.worklet = new FakeWorkletNode()
  }

  readonly audioWorklet = {
    addModule: async (url: string): Promise<void> => {
      this.addedModules.push(url)
    }
  }

  createMediaStreamSource(_stream: MediaStreamLike): AudioNodeLike {
    return this.source
  }

  createGain(): GainNodeLike {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }

  createAudioWorkletNode(_name: string, _options?: unknown): FakeWorkletNode {
    return this.worklet
  }

  async resume(): Promise<void> {
    this.resumes += 1
  }

  async close(): Promise<void> {
    this.closed += 1
  }
}

interface FakeHost extends CaptureHost {
  streams: FakeStream[]
  contexts: FakeContext[]
  urls: string[]
  revoked: string[]
  constraints: unknown[]
}

function createHost(): FakeHost {
  const host: FakeHost = {
    streams: [],
    contexts: [],
    urls: [],
    revoked: [],
    constraints: [],
    getUserMedia: async (constraints: unknown) => {
      host.constraints.push(constraints)
      const stream = new FakeStream()
      host.streams.push(stream)
      return stream
    },
    // 取樣率用「呼叫端要求的值」：真實瀏覽器可能拒絕而給別的值，FakeContext 照實回傳。
    createAudioContext: (options: { sampleRate: number }) => {
      const context = new FakeContext(options.sampleRate)
      host.contexts.push(context)
      return context
    },
    createWorkletUrl: () => {
      const url = `blob:worklet-${host.urls.length}`
      host.urls.push(url)
      return url
    },
    revokeWorkletUrl: (url: string) => {
      host.revoked.push(url)
    }
  }
  return host
}

/** 模擬 worklet 吐出一塊音訊。 */
function emitPcm(context: FakeContext, samples: Float32Array): void {
  const handler = context.worklet.port.onmessage
  if (handler === null) throw new Error('worklet 的 onmessage 還沒接上')
  handler({ data: { type: 'pcm', samples } })
}

// ── 純函式 ────────────────────────────────────────────────

describe('downmixToMono', () => {
  it('空陣列回空 Float32Array', () => {
    expect(downmixToMono([])).toEqual(new Float32Array(0))
  })

  it('單聲道是複本，不是同一個參考', () => {
    const input = Float32Array.from([0.5, -0.25])
    const out = downmixToMono([input])
    expect(Array.from(out)).toEqual([0.5, -0.25])
    expect(out).not.toBe(input)
  })

  it('多聲道取平均', () => {
    const left = Float32Array.from([1, -1])
    const right = Float32Array.from([0.5, 0.5])
    expect(Array.from(downmixToMono([left, right]))).toEqual([0.75, -0.25])
  })

  it('聲道長度不一時以第一聲道為準', () => {
    const a = Float32Array.from([1, 1, 1])
    const b = Float32Array.from([0])
    expect(Array.from(downmixToMono([a, b]))).toEqual([0.5, 0.5, 0.5])
  })
})

describe('ChunkAccumulator', () => {
  it('攢到塊長才吐出一塊', () => {
    const acc = new ChunkAccumulator(4)
    expect(acc.push(new Float32Array([1, 2]))).toEqual([])
    const out = acc.push(new Float32Array([3, 4]))
    expect(out).toHaveLength(1)
    expect(Array.from(out[0])).toEqual([1, 2, 3, 4])
  })

  it('一次推入很多取樣會吐多塊，剩下的留著', () => {
    const acc = new ChunkAccumulator(2)
    const out = acc.push(new Float32Array([1, 2, 3, 4, 5]))
    expect(out.map((item) => Array.from(item))).toEqual([[1, 2], [3, 4]])
    expect(Array.from(acc.push(new Float32Array([6]))[0] ?? [])).toEqual([5, 6])
  })

  it('空輸入不產生任何塊', () => {
    expect(new ChunkAccumulator(2).push(new Float32Array(0))).toEqual([])
  })

  it('reset() 丟掉攢了一半的', () => {
    const acc = new ChunkAccumulator(4)
    acc.push(new Float32Array([1, 2]))
    acc.reset()
    expect(acc.push(new Float32Array([3, 4]))).toEqual([])
  })

  it('預設塊長是 100ms（1600 取樣 @16k）', () => {
    const acc = new ChunkAccumulator()
    expect(acc.chunkSamples).toBe(CHUNK_SAMPLES)
    expect(CHUNK_SAMPLES).toBe(SAMPLE_RATE / 10)
  })

  it('塊長不是正整數就 throw', () => {
    expect(() => new ChunkAccumulator(0)).toThrow()
    expect(() => new ChunkAccumulator(-1)).toThrow()
    expect(() => new ChunkAccumulator(1.5)).toThrow()
  })
})

describe('captureConstraints', () => {
  it('預設把 AEC3、降噪、自動增益全開', () => {
    expect(captureConstraints()).toEqual({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      },
      video: false
    })
  })

  it('可以覆蓋單項', () => {
    const constraints = captureConstraints({ echoCancellation: false, channelCount: 2 })
    expect(constraints).toMatchObject({ audio: { echoCancellation: false, channelCount: 2 } })
  })
})

describe('buildWorkletSource', () => {
  it('註冊的 processor 名稱與 WORKLET_NAME 一致', () => {
    expect(buildWorkletSource()).toContain(`registerProcessor('${WORKLET_NAME}'`)
  })

  it('塊長有嵌進去（預設 1600）', () => {
    expect(buildWorkletSource()).toContain('this.chunkSamples = opts.chunkSamples || 1600')
    expect(buildWorkletSource(512)).toContain('this.chunkSamples = opts.chunkSamples || 512')
  })

  it('送出的訊息帶 type pcm 與 transfer buffer', () => {
    const source = buildWorkletSource()
    expect(source).toContain("type: 'pcm'")
    expect(source).toContain('[chunk.buffer]')
  })

  it('折單聲道：多聲道取平均', () => {
    expect(buildWorkletSource()).toContain('mono[i] += c[i] * scale')
  })
})

describe('defaultHost', () => {
  it('在 Node 環境（沒有 WebAudio）會給清楚的錯誤', () => {
    expect(() => defaultHost()).toThrow(/navigator.mediaDevices|AudioContext/)
  })
})

// ── createAudioCapture ────────────────────────────────────

describe('createAudioCapture', () => {
  it('沒呼叫 start() 之前什麼都不做', () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    expect(capture.running).toBe(false)
    expect(host.contexts).toHaveLength(0)
    expect(host.streams).toHaveLength(0)
  })

  it('start() 開麥、建 16k 音頻環境、載 worklet', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await capture.start()

    expect(host.constraints).toHaveLength(1)
    expect(host.contexts[0].sampleRate).toBe(SAMPLE_RATE)
    expect(host.contexts[0].addedModules).toEqual([host.urls[0]])
    expect(host.contexts[0].resumes).toBe(1)
    expect(capture.running).toBe(true)
  })

  it('圖是 source → worklet → 增益 0 → destination（確保音頻被處理但不出聲）', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await capture.start()
    const context = host.contexts[0]

    expect(context.source.connected).toEqual([context.worklet])
    expect(context.worklet.connected).toEqual([context.gains[0]])
    expect(context.gains[0].connected).toEqual([context.destination])
    expect(context.gains[0].gain.value).toBe(0)
  })

  it('worklet 的 pcm 塊經累加器切成固定塊長後送到 port', async () => {
    const host = createHost()
    const posted: unknown[] = []
    const capture = createAudioCapture({ port: { postMessage: (m) => posted.push(m) }, host })
    await capture.start()

    emitPcm(host.contexts[0], new Float32Array(CHUNK_SAMPLES))
    expect(posted).toHaveLength(1)
    const message = posted[0] as { type: string; samples: Float32Array }
    expect(message.type).toBe('pcm')
    expect(message.samples).toHaveLength(CHUNK_SAMPLES)
  })

  it('不到一塊長的輸入先攢著，不送出去', async () => {
    const host = createHost()
    const posted: unknown[] = []
    const capture = createAudioCapture({ port: { postMessage: (m) => posted.push(m) }, host })
    await capture.start()

    emitPcm(host.contexts[0], new Float32Array(100))
    expect(posted).toEqual([])
    emitPcm(host.contexts[0], new Float32Array(CHUNK_SAMPLES - 100))
    expect(posted).toHaveLength(1)
  })

  it('不是 pcm 型別的訊息被忽略', async () => {
    const host = createHost()
    const posted: unknown[] = []
    const capture = createAudioCapture({ port: { postMessage: (m) => posted.push(m) }, host })
    await capture.start()

    const handler = host.contexts[0].worklet.port.onmessage
    handler?.({ data: { type: 'other', samples: new Float32Array(10) } })
    handler?.({})
    expect(posted).toEqual([])
  })

  it('重複 start() 是 no-op', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await capture.start()
    await capture.start()
    expect(host.streams).toHaveLength(1)
    expect(host.contexts).toHaveLength(1)
  })

  it('stop() 停軌、拆圖、關音頻環境、回收 URL', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await capture.start()
    const context = host.contexts[0]
    const track = host.streams[0].tracks[0]

    capture.stop()

    expect(track.stopped).toBe(1)
    expect(context.closed).toBe(1)
    expect(host.revoked).toEqual([host.urls[0]])
    expect(context.worklet.disconnected).toBe(1)
    expect(context.source.disconnected).toBe(1)
    expect(context.gains[0].disconnected).toBe(1)
    expect(capture.running).toBe(false)
  })

  it('沒在跑時 stop() 是 no-op', () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    expect(() => capture.stop()).not.toThrow()
    expect(host.contexts).toHaveLength(0)
  })

  it('stop() 之後再 start() 可以重新開麥', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await capture.start()
    capture.stop()
    await capture.start()
    expect(host.streams).toHaveLength(2)
    expect(capture.running).toBe(true)
  })

  it('getUserMedia 被拒時 start() 往外拋，不留半開的狀態', async () => {
    const host = createHost()
    host.getUserMedia = async () => {
      throw new Error('Permission denied')
    }
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host })
    await expect(capture.start()).rejects.toThrow('Permission denied')
    expect(capture.running).toBe(false)
  })

  it('sampleRate 可以指定，實際值以 AudioContext 為準', async () => {
    const host = createHost()
    const capture = createAudioCapture({ port: { postMessage: () => {} }, host, sampleRate: 48_000 })
    expect(capture.sampleRate).toBe(48_000)
    await capture.start()
    expect(capture.sampleRate).toBe(48_000)
    expect(host.contexts[0].sampleRate).toBe(48_000)
  })
})