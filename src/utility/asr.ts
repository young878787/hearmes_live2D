/// <reference path="./sherpa-onnx-node.d.ts" />
/**
 * 串流 ASR 轉接層（總體計畫 §2.1 第 3 階段）。
 *
 * 模型：`Luigi/x-asr-zh-tw-en-streaming-ft75m`（串流 Zipformer transducer，
 * encoder／decoder／joiner 三件套＋tokens.txt），由 sherpa-onnx 的
 * `OnlineRecognizer` 驅動。
 *
 * 與 `vad.ts` 同一個理由拆兩塊：`buildAsrConfig()` 是純函式可測；
 * `loadSherpaAsr()` 包在 try/catch 裡，缺 addon 或缺模型檔時降級而不是讓
 * utility process 掛掉。
 *
 * 斷句策略：**關閉 sherpa 自己的 endpoint**（`ASR_ENABLE_ENDPOINT = false`）。
 * 輪次結束交給 Smart Turn（第 4 階段），兩套斷句邏輯同時跑會互相打架。
 * 我們只在 VAD 交出一段完整語音時呼叫 `AsrSession.finish()` 收尾。
 */

import { join } from 'node:path'

import {
  ASR_DECODING_METHOD,
  ASR_ENABLE_ENDPOINT,
  ASR_FILES,
  ASR_FEATURE_DIM,
  SAMPLE_RATE
} from './constants'
import type { OnlineRecognizer, OnlineRecognizerConfig, OnlineRecognizerResult } from 'sherpa-onnx-node'
import { describeError } from './vad'

/** ASR 模型檔的絕對路徑（四個檔缺一不可）。 */
export interface AsrPaths {
  encoder: string
  decoder: string
  joiner: string
  tokens: string
}

/** 由 `models/asr/` 資料夾組出 `AsrPaths`。純函式。 */
export function asrPathsFromDir(dir: string): AsrPaths {
  return {
    encoder: join(dir, ASR_FILES.encoder),
    decoder: join(dir, ASR_FILES.decoder),
    joiner: join(dir, ASR_FILES.joiner),
    tokens: join(dir, ASR_FILES.tokens)
  }
}

/**
 * 建 sherpa `OnlineRecognizerConfig`。純函式，方便測試檢查參數。
 *
 * `modelType`／`modelingUnit` 不填：sherpa 會從模型檔本身推斷，
 * 填錯反而會蓋掉正確的推斷。
 */
export function buildAsrConfig(paths: AsrPaths): OnlineRecognizerConfig {
  return {
    featConfig: {
      sampleRate: SAMPLE_RATE,
      featureDim: ASR_FEATURE_DIM
    },
    modelConfig: {
      transducer: {
        encoder: paths.encoder,
        decoder: paths.decoder,
        joiner: paths.joiner
      },
      tokens: paths.tokens,
      numThreads: 1
    },
    decodingMethod: ASR_DECODING_METHOD,
    enableEndpoint: ASR_ENABLE_ENDPOINT
  }
}

/** `AsrSession` 需要的最小 stream 表面（讓測試可以注入假物件）。 */
export interface OnlineStreamLike {
  acceptWaveform(waveform: { samples: Float32Array; sampleRate: number }): void
  inputFinished(): void
}

/** `AsrSession` 需要的最小 recognizer 表面（讓測試可以注入假物件）。 */
export interface OnlineRecognizerLike {
  createStream(): OnlineStreamLike
  isReady(stream: OnlineStreamLike): boolean
  decode(stream: OnlineStreamLike): void
  getResult(stream: OnlineStreamLike): OnlineRecognizerResult
}

/** 一次解碼的結果與計時（R5 的 RTF 要用）。 */
export interface AsrDecodeResult {
  /** 目前這句的完整文字（不是增量）。 */
  text: string
  /** 累計解碼耗時（毫秒），從本次 `finish`／`discard` 起算。 */
  elapsedMs: number
  /** 是否為 sherpa 認可的句尾（本專案關閉 endpoint，通常是 false）。 */
  isFinal: boolean
}

/** 累計計時統計，`discard()` 會回傳並清零。 */
export interface AsrStats {
  elapsedMs: number
  samples: number
}

/** 時鐘注入點，讓測試可以完全決定性地驗證計時邏輯。 */
export type Clock = () => number

/**
 * 一句話的串流辨識會話。
 *
 * 使用方式：`push()` 一路餵，中間偶爾 `decode()` 拿部分結果；
 * VAD 交出完整段時 `finish()` 收尾並開新的一條 stream。
 *
 * 注意 `decode()` 只在 `isReady()` 為 true 時才有意義：sherpa 的 Zipformer 是
 * 按固定幀數累積特徵後才 ready，一直呼叫不會出錯但不會產出新文字。
 */
export class AsrSession {
  private stream: OnlineStreamLike
  /** 上次回報給呼叫端的文字，用來只在新文字出現時才回報。 */
  private lastReported = ''
  private elapsedMs = 0
  private samples = 0
  /** `finish()` 期間為 true，避免收尾途中又被 `push()` 塞進來。 */
  private finalizing = false

  constructor(
    private readonly recognizer: OnlineRecognizerLike,
    private readonly now: Clock = () => Date.now()
  ) {
    this.stream = recognizer.createStream()
  }

  /** 餵一段音訊（16k mono float32）。 */
  push(samples: Float32Array): void {
    if (this.finalizing) return
    this.stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE })
    this.samples += samples.length
  }

  /**
   * 把 ready 的幀解掉；有新文字就回傳結果，否則回傳 `null`。
   * 回傳 `null` 不代表沒做事：可能只是還沒累積到一幀。
   */
  decode(): AsrDecodeResult | null {
    if (this.finalizing) return null
    if (!this.recognizer.isReady(this.stream)) return null
    this.drainReady()
    const result = this.recognizer.getResult(this.stream)
    if (result.text === this.lastReported) return null
    this.lastReported = result.text
    return { text: result.text, elapsedMs: this.elapsedMs, isFinal: result.is_final }
  }

  /**
   * 收尾：通知模型沒有更多音訊、解完剩下的幀、取回最終文字，然後開新的一條 stream。
   * 回傳 `null` 表示這句沒有任何文字（例如純噪音被 VAD 誤判）。
   * 計時器**不**在這裡清零，呼叫端用 `takeStats()` 領走。
   */
  finish(): AsrDecodeResult | null {
    if (this.finalizing) return null
    this.finalizing = true
    this.stream.inputFinished()
    this.drainReady()
    const result = this.recognizer.getResult(this.stream)
    this.stream = this.recognizer.createStream()
    this.lastReported = ''
    // 收尾結束要把護欄拆掉：`finalizing` 是「正在收尾」的護欄，不是「收過一次尾」。
    // 漏掉這行的話，第一個 VAD 段結算之後 `push()` 全部被吞掉、`decode()` 永遠回 null，
    // 也就是**講第二句開始就再也聽不到任何字**（實機驗證時就是這樣，第一句正常、之後全空）。
    this.finalizing = false
    const text = result.text
    if (text.length === 0) return null
    return { text, elapsedMs: this.elapsedMs, isFinal: true }
  }

  /** 領走並清零累計計時（R5 的 RTF 要用）。 */
  takeStats(): AsrStats {
    const stats = { elapsedMs: this.elapsedMs, samples: this.samples }
    this.elapsedMs = 0
    this.samples = 0
    return stats
  }

  /**
   * 丟棄目前這句、開新 stream（打斷時用）。
   * 回傳累計的解碼耗時與取樣數，讓呼叫端算完 RTF 後歸零。
   */
  discard(): AsrStats {
    const stats = this.takeStats()
    this.stream = this.recognizer.createStream()
    this.lastReported = ''
    this.finalizing = false
    return stats
  }

  private drainReady(): void {
    while (this.recognizer.isReady(this.stream)) {
      const t0 = this.now()
      this.recognizer.decode(this.stream)
      this.elapsedMs += this.now() - t0
    }
  }
}

export type AsrLoadResult =
  | { ok: true; recognizer: OnlineRecognizer }
  | { ok: false; reason: string }

/**
 * 嘗試載入 sherpa-onnx 的串流 ASR。失敗回傳原因而不是 throw，理由同 `loadSherpaVad`。
 */
export async function loadSherpaAsr(paths: AsrPaths): Promise<AsrLoadResult> {
  type SherpaModule = {
    OnlineRecognizer: new (config: OnlineRecognizerConfig) => OnlineRecognizer
  }
  let mod: SherpaModule
  try {
    mod = (await import('sherpa-onnx-node')) as unknown as SherpaModule
  } catch (err) {
    return { ok: false, reason: `載入 sherpa-onnx-node 失敗：${describeError(err)}` }
  }
  try {
    return { ok: true, recognizer: new mod.OnlineRecognizer(buildAsrConfig(paths)) }
  } catch (err) {
    return { ok: false, reason: `建立串流 ASR 失敗（${paths.encoder}）：${describeError(err)}` }
  }
}