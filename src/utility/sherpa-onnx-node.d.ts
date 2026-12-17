/**
 * `sherpa-onnx-node` 的最小型別宣告。
 *
 * 為什麼要自己寫：`sherpa-onnx-node@2.0.4` 完全沒有 `.d.ts`，只有一份 `types.js`
 * 的 JSDoc typedef（node_modules 裡不會被 TS 讀取），所以 `import 'sherpa-onnx-node'`
 * 在 `tsconfig.node.json` 下是 error TS7016。這裡只宣告本專案真正用到的表面
 * （VAD＋串流 ASR），刻意不覆寫整個套件，避免我們誤用時型別檢查幫不上忙。
 *
 * 用法：在需要它的檔案開頭寫 `/// <reference path="./sherpa-onnx-node.d.ts" />`。
 * 宣告內容比對來源：
 *   - `node_modules/sherpa-onnx-node/types.js`（JSDoc typedef，欄位名稱）
 *   - `node_modules/sherpa-onnx-node/vad.js`、`streaming-asr.js`（實際方法簽名）
 *   - 原生 addon 的 symbol 名稱（`strings sherpa-onnx.node` 看到的 camelCase 鍵名）
 */

declare module 'sherpa-onnx-node' {
  /** VAD 從環形緩衝取出的單一段語音。`start` 是取樣位置，`samples` 是 [-1, 1]。 */
  export interface SpeechSegment {
    start: number
    samples: Float32Array
  }

  export interface SileroVadModelConfig {
    model?: string
    /** 判定為人聲的最低後驗機率（0～1）。 */
    threshold?: number
    /** 切句所需的最短靜音**秒數**。 */
    minSilenceDuration?: number
    /** 一段語音的最短長度**秒數**。 */
    minSpeechDuration?: number
    /** 一次吃多少取樣；Silero v5 在 16k 下只接受 512/256/128/64。 */
    windowSize?: number
    /** 單句最長**秒數**，超過就強制切開。 */
    maxSpeechDuration?: number
  }

  export interface VadConfig {
    sileroVad?: SileroVadModelConfig
    sampleRate?: number
    numThreads?: number
    provider?: string
    debug?: boolean | number
  }

  /** 語音端點偵測器。所有時間單位（min/max duration）都是**秒**，不是毫秒。 */
  export class Vad {
    constructor(config: VadConfig, bufferSizeInSeconds: number)
    /** 送入一段音訊；內部會自己按 windowSize 切窗，不需要呼叫端對齊。 */
    acceptWaveform(samples: Float32Array): void
    /** 內部緩衝是否已清空（沒有待領取的段）。 */
    isEmpty(): boolean
    /** 目前是否偵測到「正在說話」。 */
    isDetected(): boolean
    /** 領走最早的一段語音（會從內部佇列移除）。 */
    pop(): void
    /** 清空內部佇列，不-reset 模型狀態。 */
    clear(): void
    /** 取得佇列最前面的一段；佇列空時回傳的 samples 長度為 0。 */
    front(enableExternalBuffer?: boolean): SpeechSegment
    /** 重設模型狀態（含 LSTM hidden state）。 */
    reset(): void
    /** 把內部還留著的音訊吐成最後一段（串流結尾用）。 */
    flush(): void
  }

  export interface FeatureConfig {
    sampleRate?: number
    featureDim?: number
  }

  export interface TransducerModelConfig {
    encoder?: string
    decoder?: string
    joiner?: string
  }

  export interface OnlineModelConfig {
    transducer?: TransducerModelConfig
    tokens?: string
    numThreads?: number
    debug?: boolean | number
    provider?: string
    modelType?: string
    modelingUnit?: string
  }

  export interface OnlineRecognizerConfig {
    featConfig?: FeatureConfig
    modelConfig?: OnlineModelConfig
    /** 本專案只用 `greedy_search`（最低延遲）。 */
    decodingMethod?: string
    maxActivePaths?: number
    enableEndpoint?: boolean | number
    rule1MinTrailingSilence?: number
    rule2MinTrailingSilence?: number
    rule3MinUtteranceLength?: number
    hotwordsFile?: string
    hotwordsScore?: number
    blankPenalty?: number
  }

  /** `acceptWaveform` 的輸入：取樣率由呼叫端標明，sherpa 內部會換算。 */
  export interface Waveform {
    samples: Float32Array
    sampleRate: number
  }

  /** 串流辨識的部分結果。`text` 是本段已解出的文字，`isFinal` 標記段落收尾。 */
  export interface OnlineRecognizerResult {
    text: string
    tokens: string[]
    timestamps: number[]
    ys_probs: number[]
    segment: number
    num_trailing_blanks: number
    start_time: number
    is_final: boolean
    is_eof: boolean
  }

  export interface OnlineStreamHandle {
    handle: unknown
  }

  /** 單條串流；每輪對話要開新的一條。 */
  export class OnlineStream {
    readonly handle: OnlineStreamHandle
    acceptWaveform(waveform: Waveform): void
    /** 通知模型「這條串流沒有更多音訊了」，之後 getResult 會回傳 isFinal。 */
    inputFinished(): void
  }

  export class OnlineRecognizer {
    constructor(config: OnlineRecognizerConfig)
    createStream(): OnlineStream
    isReady(stream: OnlineStream): boolean
    decode(stream: OnlineStream): void
    isEndpoint(stream: OnlineStream): boolean
    /** 重設單條串流的解碼狀態（保留模型本體）。 */
    reset(stream: OnlineStream): void
    getResult(stream: OnlineStream): OnlineRecognizerResult
  }

  export const version: string
  export const gitSha1: string
  export const gitDate: string
  export const onnxruntimeVersion: string
}