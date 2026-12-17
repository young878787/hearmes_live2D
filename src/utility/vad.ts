/// <reference path="./sherpa-onnx-node.d.ts" />
/**
 * Silero VAD 轉接層（總體計畫 §2.1 第 2 階段）。
 *
 * 拆成兩塊，因為只有一半能脫離原生 addon 測試：
 *   1. `VadWindowAccumulator`：純邏輯，把不定長音訊累積成 VAD 窗長（512）的整數倍。
 *      sherpa 的 `AcceptWaveform` 要求長度是窗長的倍數，而 Renderer 送來的塊長是
 *      1600（100ms），1600 % 512 ≠ 0，所以這層無可避免。可完全單元測試。
 *   2. `loadSherpaVad()`／`SherpaVadRunner`：真正吃 `sherpa-onnx-node` 的部分。
 *      缺 addon 或缺模型時回傳失敗原因，讓管線降級而不是讓 utility process 掛掉
 *      （`sherpa-onnx-node` 的 `addon.js` 載入失敗是直接 throw，不接會炸整個 process）。
 */

import {
  SAMPLE_RATE,
  VAD_BUFFER_SECONDS,
  VAD_MAX_SPEECH_SEC,
  VAD_MIN_SILENCE_SEC,
  VAD_MIN_SPEECH_SEC,
  VAD_THRESHOLD,
  VAD_WINDOW_SAMPLES
} from './constants'
import type { Vad, VadConfig } from 'sherpa-onnx-node'

/** VAD 交出的單一段語音（對應 sherpa 的 `SpeechSegment`）。 */
export interface VadSegment {
  /** 段起點，單位是「取樣」而不是毫秒（sherpa 的 `start` 是 int64 取樣位置）。 */
  start: number
  samples: Float32Array
}

/**
 * 把任意長度的音訊切成 VAD 窗長倍數後再交出去。
 *
 * 內部維持一個未滿的窗；`push` 回傳這次真正吐出的完整窗數（0 表示還攢著）。
 * 交給回調的 `Float32Array` 是**內部緩衝的 view**，只在回調期間有效：
 * sherpa 會自己複製走，所以不需要再拷一次（高頻路徑，每秒十幾次）。
 */
export class VadWindowAccumulator {
  private readonly buf: Float32Array
  private filled = 0

  constructor(
    private readonly windowSamples: number,
    private readonly onWindow: (window: Float32Array) => void
  ) {
    if (!Number.isInteger(windowSamples) || windowSamples <= 0) {
      throw new Error(`windowSamples 必須是正整數，收到 ${windowSamples}`)
    }
    this.buf = new Float32Array(windowSamples)
  }

  /** 回傳本次吐出的完整窗數。 */
  push(samples: Float32Array): number {
    let emitted = 0
    let i = 0
    while (i < samples.length) {
      const take = Math.min(this.windowSamples - this.filled, samples.length - i)
      for (let t = 0; t < take; t += 1) this.buf[this.filled + t] = samples[i + t]
      this.filled += take
      i += take
      if (this.filled === this.windowSamples) {
        this.onWindow(this.buf)
        this.filled = 0
        emitted += 1
      }
    }
    return emitted
  }

  /** 丟掉攢了一半的窗（打斷時用：舊語音不該混進新的一輪）。 */
  reset(): void {
    this.filled = 0
  }

  /** 目前攢了幾個取樣（給 log／測試用）。 */
  get pending(): number {
    return this.filled
  }
}

/** 建 sherpa `VadConfig`。純函式，方便測試檢查參數有沒有填錯。 */
export function buildVadConfig(modelPath: string, overrides: Partial<VadConfig> = {}): VadConfig {
  return {
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    sileroVad: {
      model: modelPath,
      threshold: VAD_THRESHOLD,
      // 注意：sherpa 這三個欄位單位都是**秒**，不是毫秒。
      minSilenceDuration: VAD_MIN_SILENCE_SEC,
      minSpeechDuration: VAD_MIN_SPEECH_SEC,
      maxSpeechDuration: VAD_MAX_SPEECH_SEC,
      windowSize: VAD_WINDOW_SAMPLES
    },
    ...overrides
  }
}

/** `loadSherpaVad` 的結果：要麼給實例，要麼給「為什麼沒有」。 */
export type VadLoadResult = { ok: true; vad: Vad } | { ok: false; reason: string }

/** `new Vad(config, bufferSizeInSeconds)` 的建構子型別。 */
type VadConstructor = new (config: VadConfig, bufferSizeInSeconds: number) => Vad

/**
 * 從 `sherpa-onnx-node` 的模組命名空間取出 `Vad` 建構子。純函式，方便離線測試。
 *
 * 這個套件是 CJS，而 Node 的 named-export 分析只認出物件字面量的**第一個鍵**
 * （實測命名空間只有 `OnlineRecognizer`、`default`、`module.exports`），
 * 所以 `mod.Vad` 是 undefined、完整的 `module.exports` 在 `mod.default`。
 * 兩個位置都查：上游改匯出順序或換打包方式時就不會無聲壞掉。
 */
export function pickVadConstructor(mod: unknown): VadConstructor | null {
  if (mod === null || typeof mod !== 'object') return null
  const namespace = mod as Record<string, unknown>
  for (const source of [namespace, namespace['default']]) {
    if (source === null || typeof source !== 'object') continue
    const candidate = (source as Record<string, unknown>)['Vad']
    if (typeof candidate === 'function') return candidate as VadConstructor
  }
  return null
}

/**
 * 嘗試載入 sherpa-onnx 的 VAD。
 *
 * 用 dynamic `import()` 包在 try/catch 裡，因為：
 *   - `sherpa-onnx-node` 是 CJS，`addon.js` 在載入階段就 require 原生 `.node`；
 *     Electron 的 ABI 與系統 Node 不同，未 rebuild 時這一步會直接 throw。
 *   - 模型檔不存在時 sherpa 也會在建構時 throw。
 * 兩種情況都要能降級成「沒有 VAD」，讓 utility process 活著、把錯誤報給 Main。
 */
export async function loadSherpaVad(modelPath: string): Promise<VadLoadResult> {
  let mod: unknown
  try {
    mod = await import('sherpa-onnx-node')
  } catch (err) {
    return { ok: false, reason: `載入 sherpa-onnx-node 失敗：${describeError(err)}` }
  }
  const VadCtor = pickVadConstructor(mod)
  if (VadCtor === null) {
    return { ok: false, reason: 'sherpa-onnx-node 找不到 Vad 建構子（named export 與 default 都沒有）' }
  }
  try {
    return { ok: true, vad: new VadCtor(buildVadConfig(modelPath), VAD_BUFFER_SECONDS) }
  } catch (err) {
    return { ok: false, reason: `建立 VAD 失敗（模型 ${modelPath}）：${describeError(err)}` }
  }
}

/**
 * 包一層：把「餵音訊」與「收完整段」合成單一次呼叫，並順帶回報「現在是不是在說話」。
 * `accept` 回傳的是這次新完成的段（通常 0 或 1 段）。
 */
export class SherpaVadRunner {
  private readonly accumulator: VadWindowAccumulator
  private detected = false

  constructor(private readonly vad: Vad) {
    this.accumulator = new VadWindowAccumulator(VAD_WINDOW_SAMPLES, (w) => {
      this.vad.acceptWaveform(w)
      this.detected = this.vad.isDetected()
    })
  }

  /** 餵一段音訊；回傳這次完成的段。 */
  accept(samples: Float32Array): VadSegment[] {
    this.accumulator.push(samples)
    return this.drain()
  }

  /** 把 sherpa 內部佇列裡所有完成的段領出來。 */
  drain(): VadSegment[] {
    const out: VadSegment[] = []
    while (!this.vad.isEmpty()) {
      // `false`：sherpa 的預設值是 `true`，那表示回傳**指進 VAD 內部緩衝的 view**，
      // 需要建立時有掛 external buffer helper；我們沒掛，native 直接拋
      // 「External buffers are not allowed」把整個 utility process 弄掛（實機驗證時就是這樣）。
      // 而且下面馬上 `pop()`，view 也會立刻失效，所以本來就必須用 false 讓它複製出來。
      const front = this.vad.front(false)
      // 佇列空時 front() 仍可能回傳物件，用 samples.length 判空比只信 isEmpty 穩。
      if (!front || front.samples.length === 0) break
      out.push({ start: front.start, samples: front.samples })
      this.vad.pop()
    }
    return out
  }

  /** 目前是否偵測到人聲（給 UI 的「聆聽中」狀態用）。 */
  isDetected(): boolean {
    return this.detected
  }

  /** 打斷：清佇列＋重設模型狀態＋丟掉半截窗。 */
  reset(): void {
    this.accumulator.reset()
    this.vad.clear()
    this.vad.reset()
    this.detected = false
  }
}

/** 把任意 error 轉成單行字串（避免 stack 裡的換行把 log 弄亂）。 */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] ?? String(err)
  return String(err)
}