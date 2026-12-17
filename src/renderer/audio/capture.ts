/**
 * Renderer 端收音：`getUserMedia` → AudioWorklet → 16k 單聲道 PCM → MessagePort。
 *
 * 為什麼在 Renderer：只有 Renderer 能叫 `getUserMedia`（Main 沒有 DOM），
 * 而音訊要盡快離開 Renderer 交給 utility process 做推論（紅線：ONNX 只能在 utility）。
 * Renderer 這裡**只做搬運**：折單聲道、按塊切、丟過端口，不解碼、不推論、不打網絡。
 *
 * 為什麼用 AudioWorklet 而不是 ScriptProcessorNode：後者在主線程跑，
 * 會和 Live2D 的 PixiJS 渲染搶時間（北極星：≥55fps）。Worklet 在獨立的
 * 音頻執行緒，主線程只收已經切好的 Float32Array。
 *
 * 為什麼不直接吃 48k：`AudioContext({ sampleRate: 16000 })` 讓瀏覽器做重採樣，
 * 比我們手寫抽取濾波乾淨；VAD／ASR／Smart Turn 的模型全部吃 16k。
 *
 * 型別說明：本檔刻意**不用 DOM 型別**（`AudioContext`、`MediaStream` 等），
 * 而是自己描述最小表面＋注入 `CaptureHost`。兩個理由：
 *   1. `tsconfig.node.json` 沒有 DOM lib，用真實 DOM 型別就得加
 *      `/// <reference lib="dom" />`，那會把 DOM 全域洩進 main／preload 的型別環境，
 *      弱化「Renderer 不得 import main」這類邊界檢查。
 *   2. `tests/audio/` 在 vitest 的 node 環境跑，注入假 host 才能測純邏輯。
 *
 * ⚠️ 本檔不得 import `src/utility/**`（ARCHITECTURE：依賴方向只有 renderer → shared）。
 * 所以送出的訊息形狀是 `src/utility/protocol.ts` 的**結構子集**，兩份定義要同步；
 * 正收斂做法是把協議搬去 `src/shared/`，已列在交付報告的待辦。
 */

/**
 * 全管線取樣率。
 *
 * ⚠️ 這是在本檔**重複定義**的：正本在 `src/utility/constants.ts` 的 `SAMPLE_RATE`，
 * 但 Renderer 不得 import `src/utility/**`（ARCHITECTURE 依賴方向），
 * 而 `src/shared/constants.ts` 本次任務唯讀、沒有這個常數。
 * 收斂做法見交付報告：把取樣率與 PCM 塊長搬去 `src/shared/`。
 */
export const SAMPLE_RATE = 16_000

/** 一次送出的取樣數（100ms @16k）。必須與 utility 端的 PCM_CHUNK_SAMPLES 一致。 */
export const CHUNK_SAMPLES = 1_600

/** Worklet 的注冊名稱；Main thread 端用同一個名字建節點。 */
export const WORKLET_NAME = 'hermes-pcm'

// ── 最小 DOM 表面 ─────────────────────────────────────────────────────

/** 最小 AudioNode：只需要 connect／disconnect。 */
export interface AudioNodeLike {
  connect(target: AudioNodeLike): unknown
  disconnect(): void
}

export interface AudioParamLike {
  value: number
}

export interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike
}

export interface AudioWorkletLike {
  addModule(url: string): Promise<void>
}

/** Worklet 節點的輸出端口（主線程這邊只收不發）。 */
export interface MessagePortLike {
  onmessage: ((event: { data?: { type?: string; samples?: Float32Array } }) => void) | null
  postMessage(message: unknown, transfer?: unknown[]): void
}

export interface AudioWorkletNodeLike extends AudioNodeLike {
  readonly port: MessagePortLike
}

/**
 * 真實 `AudioContext` 的表面：有 WebAudio 的所有東西，但**沒有**
 * `createAudioWorkletNode`（DOM 裡那是獨立構造函數）。
 * `defaultHost()` 會包一層把它補上。
 */
export interface RawAudioContextLike {
  readonly sampleRate: number
  readonly audioWorklet: AudioWorkletLike
  readonly destination: AudioNodeLike
  createMediaStreamSource(stream: MediaStreamLike): AudioNodeLike
  createGain(): GainNodeLike
  resume(): Promise<void>
  close(): Promise<void>
}

export interface AudioContextLike extends RawAudioContextLike {
  createAudioWorkletNode(name: string, options?: unknown): AudioWorkletNodeLike
}

export interface MediaStreamTrackLike {
  stop(): void
}

export interface MediaStreamLike {
  getAudioTracks(): MediaStreamTrackLike[]
}

/**
 * 收音所需的全部宿主能力。全部注入，本檔不直接碰 `globalThis`
 * （除了 `defaultHost()`，那是唯一的邊界）。
 */
export interface CaptureHost {
  getUserMedia(constraints: unknown): Promise<MediaStreamLike>
  createAudioContext(options: { sampleRate: number }): AudioContextLike
  /** 把 worklet 原始碼變成可載的 URL（production 用 Blob URL）。 */
  createWorkletUrl(source: string): string
  revokeWorkletUrl(url: string): void
}

/**
 * 預設宿主：從 `globalThis` 取真實 WebAudio；缺東西就給清楚的錯誤。
 *
 * 回傳的 `AudioContextLike` 是包一層的物件，因為真實 DOM 的
 * `AudioWorkletNode` 是獨立構造函數（`new AudioWorkletNode(ctx, name, opts)`），
 * 不是 `AudioContext` 的方法；包一層才能塞進我們的窄介面。
 */
export function defaultHost(): CaptureHost {
  const g = globalThis as unknown as Record<string, unknown>
  const nav = g['navigator'] as
    | { mediaDevices?: { getUserMedia(constraints: unknown): Promise<MediaStreamLike> } }
    | undefined
  const Ctx = g['AudioContext'] as
    | (new (options: { sampleRate: number }) => RawAudioContextLike)
    | undefined
  const U = g['URL'] as { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void } | undefined
  const B = g['Blob'] as (new (parts: unknown[], init?: { type?: string }) => unknown) | undefined
  const WorkletNode = g['AudioWorkletNode'] as
    | (new (context: unknown, name: string, options?: unknown) => AudioWorkletNodeLike)
    | undefined

  if (!nav?.mediaDevices) throw new Error('缺少 navigator.mediaDevices（需要在有 DOM 的環境執行）')
  if (!Ctx) throw new Error('缺少 AudioContext（需要 WebAudio）')
  if (!WorkletNode) throw new Error('缺少 AudioWorkletNode（需要現代瀏覽器環境）')
  if (!U || !B) throw new Error('缺少 Blob／URL.createObjectURL（無法載 AudioWorklet）')

  return {
    getUserMedia: (constraints) => nav.mediaDevices!.getUserMedia(constraints),
    createAudioContext: (ctxOptions) => {
      const ctx = new Ctx(ctxOptions)
      return Object.assign(ctx, {
        createAudioWorkletNode: (name: string, nodeOptions?: unknown) =>
          new WorkletNode(ctx, name, nodeOptions)
      })
    },
    createWorkletUrl: (source) => U.createObjectURL(new B([source], { type: 'text/javascript' })),
    revokeWorkletUrl: (url) => U.revokeObjectURL(url)
  }
}

// ── 純邏輯（可單元測試）──────────────────────────────────────────────

/**
 * 多聲道折成單聲道（取平均）。
 *
 * 為什麼平均而不是只取第一聲道：筆電、屏幕揚聲器、USB 麥克風經常回傳多聲道，
 * 只取第一聲道會漏掉其他聲源的語音，而且各機型的聲道順序不統一。
 */
export function downmixToMono(channels: ArrayLike<Float32Array> | Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0)
  const first = channels[0]
  const out = new Float32Array(first.length)
  if (channels.length === 1) {
    out.set(first)
    return out
  }
  const scale = 1 / channels.length
  for (let ch = 0; ch < channels.length; ch += 1) {
    const c = channels[ch]
    const n = Math.min(c.length, out.length)
    for (let i = 0; i < n; i += 1) out[i] += c[i] * scale
  }
  return out
}

/**
 * 把不定長音訊攢成固定塊長的 Float32Array。
 *
 * 與 `src/utility/vad.ts` 的 `VadWindowAccumulator` 是同一個概念，但塊長不同
 * （這邊 1600＝100ms，那邊 512＝VAD 窗長），且這層在 Renderer、那層在 utility，
 * 不共用程式碼是因為兩個 process 不能互相 import。
 */
export class ChunkAccumulator {
  private pending: Float32Array = new Float32Array(0)

  constructor(readonly chunkSamples: number = CHUNK_SAMPLES) {
    if (!Number.isInteger(chunkSamples) || chunkSamples <= 0) {
      throw new Error(`chunkSamples 必須是正整數，收到 ${chunkSamples}`)
    }
  }

  /**
   * 推入取樣，回傳這次可以送出的塊。
   * 回傳的塊是**新配置的**副本（要過 structured clone 送到另一個 process）。
   */
  push(samples: Float32Array): Float32Array[] {
    if (samples.length === 0) return []
    const merged = new Float32Array(this.pending.length + samples.length)
    merged.set(this.pending, 0)
    merged.set(samples, this.pending.length)
    this.pending = merged

    const out: Float32Array[] = []
    while (this.pending.length >= this.chunkSamples) {
      out.push(this.pending.slice(0, this.chunkSamples))
      this.pending = this.pending.slice(this.chunkSamples)
    }
    return out
  }

  /** 丟掉攢了一半的（停止收音時用）。 */
  reset(): void {
    this.pending = new Float32Array(0)
  }
}

/** `getUserMedia` 的條件。AEC3／降噪／自動增益全開（總體計劃 §2.1 第 1 點）。 */
export interface CaptureConstraintsOptions {
  echoCancellation?: boolean
  noiseSuppression?: boolean
  autoGainControl?: boolean
  /** 想要的聲道數；實際給幾個由瀏覽器決定，所以 worklet 那邊還要折一次。 */
  channelCount?: number
}

/** 建 gUM 條件。純函數，方便測試檢查有沒有把 AEC 關掉。 */
export function captureConstraints(options: CaptureConstraintsOptions = {}): unknown {
  return {
    audio: {
      echoCancellation: options.echoCancellation ?? true,
      noiseSuppression: options.noiseSuppression ?? true,
      autoGainControl: options.autoGainControl ?? true,
      channelCount: options.channelCount ?? 1
    },
    video: false
  }
}

/**
 * AudioWorklet 的原始碼。
 *
 * 以字串形式內嵌，因為本次任務只能新增 `capture.ts` 一個檔，不能另開
 * `*.worklet.ts` 讓 bundler 單獨處理。內容是純 JS、不 import 任何東西，
 * 所以字串內嵌沒有維護上的代價。
 *
 * 注意：這段字串**不會被 tsc 檢查**，只有運行時語法錯誤會被發現。
 * `tests/audio/` 會驗它的關鍵字與塊長有沒有被正確嵌進去。
 */
export function buildWorkletSource(chunkSamples: number = CHUNK_SAMPLES): string {
  return `
class HermesPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunkSamples = opts.chunkSamples || ${chunkSamples};
    this.pending = new Float32Array(0);
  }

  append(mono) {
    const merged = new Float32Array(this.pending.length + mono.length);
    merged.set(this.pending, 0);
    merged.set(mono, this.pending.length);
    this.pending = merged;
    while (this.pending.length >= this.chunkSamples) {
      const chunk = this.pending.slice(0, this.chunkSamples);
      // transfer buffer：避免多一次複制（每秒十幾次，累積起來可觀）。
      this.port.postMessage({ type: 'pcm', samples: chunk }, [chunk.buffer]);
      this.pending = this.pending.slice(this.chunkSamples);
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    let mono;
    if (input.length === 1) {
      mono = input[0];
    } else {
      mono = new Float32Array(input[0].length);
      const scale = 1 / input.length;
      for (let ch = 0; ch < input.length; ch += 1) {
        const c = input[ch];
        const n = Math.min(c.length, mono.length);
        for (let i = 0; i < n; i += 1) mono[i] += c[i] * scale;
      }
    }
    this.append(mono);
    return true;
  }
}

registerProcessor('${WORKLET_NAME}', HermesPcmProcessor);
`
}

// ── 組合起來的可控對象 ────────────────────────────────────────────────

export interface AudioCapture {
  /** 實際的取樣率（瀏覽器可能拒絕 16k 而給別的值）。 */
  readonly sampleRate: number
  /** 開麥並開始送塊。重複呼叫是 no-op。 */
  start(): Promise<void>
  /** 關麥、拆圖、關 AudioContext。重複呼叫是 no-op。 */
  stop(): void
  /** 是否正在收音。 */
  readonly running: boolean
}

export interface CreateCaptureOptions {
  /** 目的端口：utility process 的那一端（由 Main 透過 preload 傳進來）。 */
  port: { postMessage(message: unknown, transfer?: unknown[]): void }
  host?: CaptureHost
  chunkSamples?: number
  constraints?: CaptureConstraintsOptions
  /** 取樣率要求；瀏覽器不接受時會退回預設值，所以不要假設一定是 16000。 */
  sampleRate?: number
  /** 除錯用；預設為 noop。 */
  onError?: (error: Error) => void
}

/**
 * 建收音對象。不會馬上開麥，要呼叫 `start()`。
 *
 * 失敗處理：`start()` 會 throw（權限被拒、無麥克風、worklet 載不進去），
 * 由呼叫端（S6 的 main.ts）接起來顯示狀態；這裡不吞錯誤、也不自己彈警報。
 */
export function createAudioCapture(options: CreateCaptureOptions): AudioCapture {
  const host = options.host ?? defaultHost()
  const chunkSamples = options.chunkSamples ?? CHUNK_SAMPLES
  const targetRate = options.sampleRate ?? SAMPLE_RATE
  const accumulator = new ChunkAccumulator(chunkSamples)

  let context: AudioContextLike | null = null
  let stream: MediaStreamLike | null = null
  let source: AudioNodeLike | null = null
  let worklet: AudioNodeLike | null = null
  let sink: GainNodeLike | null = null
  let workletUrl: string | null = null
  let isRunning = false
  let actualSampleRate = targetRate

  const teardown = (): void => {
    try {
      worklet?.disconnect()
      source?.disconnect()
      sink?.disconnect()
    } catch {
      // 拆圖失敗不該擋住後續的 close()。
    }
    worklet = null
    source = null
    sink = null
    if (stream) {
      for (const track of stream.getAudioTracks()) track.stop()
      stream = null
    }
    accumulator.reset()
    if (context) {
      const ctx = context
      context = null
      void ctx.close().catch(() => {
        // 關不掉就算了；進程退出時會一起回收。
      })
    }
    if (workletUrl) {
      host.revokeWorkletUrl(workletUrl)
      workletUrl = null
    }
    isRunning = false
  }

  return {
    get sampleRate(): number {
      return actualSampleRate
    },
    get running(): boolean {
      return isRunning
    },
    async start(): Promise<void> {
      if (isRunning) return

      stream = await host.getUserMedia(captureConstraints(options.constraints))
      context = host.createAudioContext({ sampleRate: targetRate })
      actualSampleRate = context.sampleRate

      workletUrl = host.createWorkletUrl(buildWorkletSource(chunkSamples))
      await context.audioWorklet.addModule(workletUrl)

      const node = context.createAudioWorkletNode(WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { chunkSamples }
      })
      worklet = node
      source = context.createMediaStreamSource(stream)

      // Worklet 只接在 source 後面時，Chrome 可能因為「沒有輸出」而不拉這個圖。
      // 接一個增益 0 的節點到 destination，確保音頻持續被處理但不會出聲。
      sink = context.createGain()
      sink.gain.value = 0
      source.connect(node)
      node.connect(sink)
      sink.connect(context.destination)

      node.port.onmessage = (event: { data?: { type?: string; samples?: Float32Array } }) => {
        const data = event.data
        if (!data || data.type !== 'pcm' || !data.samples) return
        for (const chunk of accumulator.push(data.samples)) {
          options.port.postMessage({ type: 'pcm', samples: chunk }, [chunk.buffer])
        }
      }

      await context.resume()
      isRunning = true
    },
    stop(): void {
      if (!isRunning) return
      teardown()
    }
  }
}