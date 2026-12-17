/**
 * Smart Turn v3 的前處理：16k 單聲道音訊 → Whisper 風格 log-mel 特徵。
 *
 * 為什麼自己寫：`onnxruntime-node` 只做推論，不帶前處理；模型吃的是固定的
 * `[1, 80, 800]` float32 張量，算錯不會報錯、只是機率亂跳，所以這份前處理
 * 必須跟參考實作一致。
 *
 * 正本（BSD-2-Clause）：
 *   pipecat `src/pipecat/audio/turn/smart_turn/_whisper_features.py`
 *   pipecat `src/pipecat/audio/turn/smart_turn/local_smart_turn_v3.py`
 * 本檔是它的逐式移植。任何「順手最佳化」都要先確認不會改變數值，
 * 否則模型輸出會無聲地偏掉。
 *
 * 效能取捨：400 點不是 2 的次方，zero-pad 到 512 會改變頻率取樣點、不等價，
 * 所以用「預計算 DFT 矩陣＋matvec」而不是 FFT。一次探測約 801×201×400 ≈ 6.4e7
 * 次乘加，在 utility process 約 0.2 秒量級；是否達標屬 R 級真環境驗收
 * （計畫 §3.2 R5／R6），不在單元測試範圍。真要提速，取代方案是混基
 * radix FFT（400 = 2⁴·5²）或 Bluestein，函式簽名不用動。
 */

import { SAMPLE_RATE, SMART_TURN_WINDOW_SEC } from './constants'

/** FFT 長度（pipecat `_N_FFT`）。 */
export const N_FFT = 400

/** 幀移（pipecat `_HOP_LENGTH`）。 */
export const HOP_LENGTH = 160

/** mel 頻帶數（pipecat `_N_MELS`）。 */
export const N_MELS = 80

/** rfft 的輸出 bin 數＝N_FFT/2＋1。 */
export const N_FREQUENCY_BINS = N_FFT / 2 + 1 // 201

/** reflect padding 的長度＝N_FFT/2（pipecat `_power_spectrogram` 的 `pad`）。 */
export const REFLECT_PAD = N_FFT / 2 // 200

/** 一次吃多少取樣：8 秒 × 16k ＝ 128000（pipecat `truncate_audio_to_last_n_seconds`）。 */
export const WINDOW_SAMPLES = SAMPLE_RATE * SMART_TURN_WINDOW_SEC // 128000

/**
 * 去掉尾幀後的幀數。
 * reflect padding 後長度 128400，滑動窗起點 0,160,…，共 (128400−400)/160＋1＝801 幀；
 * 參考實作丟掉最後一幀（`log_spec[:, :-1]`）→ 800。
 */
export const NUM_FRAMES = 800

/** 特徵張量的總長度（模型輸入 `[1, 80, 800]` 去掉 batch 維）。 */
export const FEATURE_LENGTH = N_MELS * NUM_FRAMES

/** mel 能量下限（pipecat `_MEL_FLOOR`）。 */
const MEL_FLOOR = 1e-10

/** 正規化的變異數 eps（pipecat `_NORM_VARIANCE_EPS`）。 */
const NORM_VARIANCE_EPS = 1e-7

/** 動態範圍裁剪：低於 `max − 8` 的值抬到 `max − 8`。 */
const LOG_RANGE = 8.0

// ── Slaney 音高刻度 ───────────────────────────────────────────────────

const MIN_LOG_HERTZ = 1000.0
const MIN_LOG_MEL = 15.0
/** `27 / ln(6.4)`：mel ≥ 15 之後的對數斜率倒數。 */
const LOG_STEP_UP = 27.0 / Math.log(6.4)
/** `ln(6.4) / 27`：反向轉換用。 */
const LOG_STEP_DOWN = Math.log(6.4) / 27.0

/** Hz → mel（Slaney）。低於 1000Hz 是線性區，之上是對數區。 */
export function hzToMelSlaney(hz: number): number {
  if (hz >= MIN_LOG_HERTZ) {
    return MIN_LOG_MEL + Math.log(hz / MIN_LOG_HERTZ) * LOG_STEP_UP
  }
  return (3.0 * hz) / 200.0
}

/** mel → Hz（Slaney）。`hzToMelSlaney` 的反函式。 */
export function melToHzSlaney(mel: number): number {
  if (mel >= MIN_LOG_MEL) {
    return MIN_LOG_HERTZ * Math.exp(LOG_STEP_DOWN * (mel - MIN_LOG_MEL))
  }
  return (200.0 * mel) / 3.0
}

// ── mel 濾波組 ────────────────────────────────────────────────────────

/**
 * Slaney 面積歸一化的三角 mel 濾波組，**列主序** `[bin][mel]`，長度
 * `N_FREQUENCY_BINS * N_MELS`。
 *
 * 注意這與 librosa 的做法不同：librosa 在 **mel 空間**畫三角，
 * 參考實作（沿用 HF transformers）在 **Hz 空間**畫三角、再用 Hz 間距做斜率。
 * 兩者形狀不一樣，不能互換。
 */
export function buildMelFilterbank(
  numFrequencyBins: number = N_FREQUENCY_BINS,
  numMelFilters: number = N_MELS,
  minFrequency: number = 0.0,
  maxFrequency: number = SAMPLE_RATE / 2,
  samplingRate: number = SAMPLE_RATE
): Float64Array {
  const melMin = hzToMelSlaney(minFrequency)
  const melMax = hzToMelSlaney(maxFrequency)

  // melFreqs：numMelFilters＋2 個等距 mel 點（兩端各多一個用來夾三角）。
  const melFreqs = new Float64Array(numMelFilters + 2)
  const melSpan = melMax - melMin
  for (let i = 0; i < melFreqs.length; i += 1) {
    melFreqs[i] = melMin + (melSpan * i) / (melFreqs.length - 1)
  }

  // filterFreqs：把上面轉回 Hz，即三角的頂點位置。
  const filterFreqs = new Float64Array(melFreqs.length)
  for (let i = 0; i < melFreqs.length; i += 1) {
    filterFreqs[i] = melToHzSlaney(melFreqs[i])
  }

  // fftFreqs：0 ～ sr/2 的等距 bin 中心。
  const fftFreqs = new Float64Array(numFrequencyBins)
  const hzSpan = samplingRate / 2
  for (let i = 0; i < numFrequencyBins; i += 1) {
    fftFreqs[i] = (hzSpan * i) / (numFrequencyBins - 1)
  }

  // filterDiff[j] = filterFreqs[j+1] − filterFreqs[j]，共 numMelFilters＋1 個。
  const filterDiff = new Float64Array(numMelFilters + 1)
  for (let j = 0; j <= numMelFilters; j += 1) {
    filterDiff[j] = filterFreqs[j + 1] - filterFreqs[j]
  }

  // Slaney 面積歸一化：enorm[j] = 2 / (filterFreqs[j+2] − filterFreqs[j])。
  const enorm = new Float64Array(numMelFilters)
  for (let j = 0; j < numMelFilters; j += 1) {
    enorm[j] = 2.0 / (filterFreqs[j + 2] - filterFreqs[j])
  }

  const out = new Float64Array(numFrequencyBins * numMelFilters)
  for (let i = 0; i < numFrequencyBins; i += 1) {
    const f = fftFreqs[i]
    for (let j = 0; j < numMelFilters; j += 1) {
      // 左斜邊：從 filterFreqs[j] 上升，到 filterFreqs[j+1] 時等於 1。
      const down = (f - filterFreqs[j]) / filterDiff[j]
      // 右斜邊：從 filterFreqs[j+2] 下降，到 filterFreqs[j+1] 時等於 1。
      const up = (filterFreqs[j + 2] - f) / filterDiff[j + 1]
      const v = Math.min(down, up)
      out[i * numMelFilters + j] = (v > 0 ? v : 0) * enorm[j]
    }
  }
  return out
}

// ── 窗函數與 padding ──────────────────────────────────────────────────

/**
 * 週期性 Hann 窗（對應 `np.hanning(n + 1)[:-1]`，也就是 `torch.hann_window(n)`）。
 * 與「對稱 Hann」`np.hanning(n)` 差一格，不能混用。
 */
export function periodicHannWindow(windowLength: number): Float64Array {
  const w = new Float64Array(windowLength)
  for (let n = 0; n < windowLength; n += 1) {
    w[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / windowLength)
  }
  return w
}

/**
 * 一維 reflect padding（對應 `np.pad(x, pad, mode='reflect')`：鏡像但**不重複**邊界值）。
 * `[1,2,3,4]` 左右各補 2 → `[3,2,1,2,3,4,3,2]`。
 *
 * 只支援 `pad < x.length`（本用途固定 200 ≪ 128000，成立）。
 */
export function reflectPad1d(x: Float64Array | Float32Array, pad: number): Float64Array {
  const n = x.length
  if (pad >= n) throw new Error(`reflect padding ${pad} 不得大於或等於長度 ${n}`)
  const out = new Float64Array(n + pad * 2)
  for (let i = 0; i < n; i += 1) out[pad + i] = x[i]
  for (let i = 0; i < pad; i += 1) {
    // 左側：位置 −1、−2、… 對應 x[1]、x[2]、…
    out[pad - 1 - i] = x[i + 1]
    // 右側：位置 n、n+1、… 對應 x[n−2]、x[n−3]、…
    out[pad + n + i] = x[n - 2 - i]
  }
  return out
}

// ── 預計算的 DFT 矩陣 ─────────────────────────────────────────────────

let dftCache: { cos: Float64Array; sin: Float64Array } | null = null

/**
 * 取得 rfft(N_FFT) 的實部／虛部矩陣（列主序 `[bin][t]`），第一次呼叫時建立並快取。
 *
 * `X[k] = Σ_t x[t] · e^(−2πi·kt/N)`，所以實部用 cos、虛部用 −sin；
 * 因為最後只要 `|X|²`，虛部的符號不影響結果，直接存 sin 即可。
 */
function getDftTables(): { cos: Float64Array; sin: Float64Array } {
  if (dftCache) return dftCache
  const cos = new Float64Array(N_FREQUENCY_BINS * N_FFT)
  const sin = new Float64Array(N_FREQUENCY_BINS * N_FFT)
  for (let k = 0; k < N_FREQUENCY_BINS; k += 1) {
    for (let t = 0; t < N_FFT; t += 1) {
      const angle = (2 * Math.PI * k * t) / N_FFT
      cos[k * N_FFT + t] = Math.cos(angle)
      sin[k * N_FFT + t] = Math.sin(angle)
    }
  }
  dftCache = { cos, sin }
  return dftCache
}

let hannCache: Float64Array | null = null
function getHann(): Float64Array {
  if (!hannCache) hannCache = periodicHannWindow(N_FFT)
  return hannCache
}

let melCache: Float64Array | null = null
function getMelFilters(): Float64Array {
  if (!melCache) melCache = buildMelFilterbank()
  return melCache
}

/** 僅在測試裡用：清掉快取，避免測試之間互相影響。 */
export function resetMelCaches(): void {
  dftCache = null
  hannCache = null
  melCache = null
}

// ── 主流程 ────────────────────────────────────────────────────────────

/**
 * 把任意長度的音訊收成固定的 8 秒窗：
 *   - 長於 128000 → 取**最後** 128000 個取樣（保留剛說的話）。
 *   - 短於 128000 → 在**前端補零**，讓語音貼齊窗尾。
 *
 * 對齊 pipecat `truncate_audio_to_last_n_seconds`。為什麼左補而不是右補：
 * Smart Turn 要判斷的是「剛剛這句講完了沒」，語音必須貼在窗尾才對應得到。
 */
export function fitWindow(audio: ArrayLike<number>, windowSamples: number = WINDOW_SAMPLES): Float32Array {
  const out = new Float32Array(windowSamples)
  const n = audio.length
  if (n === 0) return out
  if (n >= windowSamples) {
    // 取最後 windowSamples 個取樣。
    const start = n - windowSamples
    for (let i = 0; i < windowSamples; i += 1) out[i] = audio[start + i]
    return out
  }
  // 前端補零：讓語音貼齊窗尾。
  const offset = windowSamples - n
  for (let i = 0; i < n; i += 1) out[offset + i] = audio[i]
  return out
}

/**
 * 全窗 zero-mean／unit-variance 正規化（pipecat `do_normalize=True`）。
 *
 * 注意：補零**已經算進去**（先 `fitWindow` 再正規化），所以靜音佔比高的窗會被拉大。
 * 這是參考實作的行為，不要「修」它。
 *
 * 數值差異聲明：numpy 在 float32 上做 mean／var（且用 pairwise summation），
 * 本實用 float64 算再舍回 float32，誤差在 1e-7 量級、遠小於模型本身的容差；
 * 要逐位一致得複刻 numpy 的加法樹，不值得。
 */
export function normalizeWindow(window: Float32Array): Float32Array {
  const n = window.length
  if (n === 0) return window
  let sum = 0
  for (let i = 0; i < n; i += 1) sum += window[i]
  const mean = sum / n
  let varSum = 0
  for (let i = 0; i < n; i += 1) {
    const d = window[i] - mean
    varSum += d * d
  }
  // numpy 的 var 是總體變異數（ddof=0），不是樣本變異數。
  const inv = 1 / Math.sqrt(varSum / n + NORM_VARIANCE_EPS)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i += 1) out[i] = Math.fround((window[i] - mean) * inv)
  return out
}

/** `powerSpectrogram` 的輸出：功率譜與幀數（供下游對齊欄位索引）。 */
export interface PowerSpectrogram {
  /** 列主序 `[bin][frame]`，長度 `N_FREQUENCY_BINS * totalFrames`。 */
  magnitudes: Float64Array
  totalFrames: number
}

/**
 * 中央 reflect padding 後的功率譜，**列主序** `[bin][frame]`。
 * 回傳 Float64Array 是為了跟參考實作一致（numpy 內部升到 float64）。
 */
export function powerSpectrogram(window: Float32Array): PowerSpectrogram {
  const padded = reflectPad1d(window, REFLECT_PAD)
  const { cos, sin } = getDftTables()
  const hann = getHann()

  const totalFrames = Math.floor((padded.length - N_FFT) / HOP_LENGTH) + 1
  const out = new Float64Array(N_FREQUENCY_BINS * totalFrames)

  const frame = new Float64Array(N_FFT)
  for (let f = 0; f < totalFrames; f += 1) {
    const start = f * HOP_LENGTH
    for (let t = 0; t < N_FFT; t += 1) frame[t] = padded[start + t] * hann[t]

    for (let k = 0; k < N_FREQUENCY_BINS; k += 1) {
      const base = k * N_FFT
      let re = 0
      let im = 0
      for (let t = 0; t < N_FFT; t += 1) {
        const v = frame[t]
        re += v * cos[base + t]
        im += v * sin[base + t]
      }
      out[k * totalFrames + f] = re * re + im * im
    }
  }
  return { magnitudes: out, totalFrames }
}

export interface LogMelOptions {
  /** 是否做全窗正規化（預設為 true，對應 pipecat `do_normalize=True`）。 */
  doNormalize?: boolean
  /** 窗長（取樣數），預設為 8 秒×16k。測試會縮小。 */
  windowSamples?: number
}

/**
 * 音訊 → Smart Turn 的 log-mel 特徵，長度 `N_MELS * NUM_FRAMES`（80×800），列主序 `[mel][frame]`。
 *
 * 步驟（每一步都對齊 pipecat，順序不能換）：
 *   1. `fitWindow`：收成 8 秒窗（過長取尾、過短左補零）。
 *   2. 全窗 zero-mean／unit-variance 正規化。
 *   3. reflect pad 200 → 週期性 Hann 400、hop 160 → rfft → |X|²（801 幀）。
 *   4. mel 濾波組投影 → `max(mel, 1e-10)` → **log10**（不是 ln）。
 *   5. 丟掉最後一幀 → 800 幀。
 *   6. `max(x, x.max() − 8)` → `(x + 4) / 4`。
 *
 * 回傳的是 Float32Array（模型輸入型別），已經可以直接塞進 onnxruntime 的 Tensor。
 */
export function computeLogMelFeatures(audio: ArrayLike<number>, options: LogMelOptions = {}): Float32Array {
  const { doNormalize = true, windowSamples = WINDOW_SAMPLES } = options
  const fitted = fitWindow(audio, windowSamples)
  const normalized = doNormalize ? normalizeWindow(fitted) : fitted

  const { magnitudes, totalFrames } = powerSpectrogram(normalized)
  const frames = totalFrames - 1 // 丟尾幀；8 秒窗會得到 800。

  const melFilters = getMelFilters()
  const logSpec = new Float64Array(N_MELS * frames)

  // 投影＋取 log10，同時記下最大值給第 6 步用。
  let max = -Infinity
  for (let m = 0; m < N_MELS; m += 1) {
    for (let f = 0; f < frames; f += 1) {
      let acc = 0
      for (let b = 0; b < N_FREQUENCY_BINS; b += 1) {
        acc += melFilters[b * N_MELS + m] * magnitudes[b * totalFrames + f]
      }
      if (acc < MEL_FLOOR) acc = MEL_FLOOR
      const log = Math.log10(acc)
      logSpec[m * frames + f] = log
      if (log > max) max = log
    }
  }

  const floor = max - LOG_RANGE
  const out = new Float32Array(N_MELS * frames)
  for (let i = 0; i < out.length; i += 1) {
    const v = logSpec[i] < floor ? floor : logSpec[i]
    out[i] = (v + 4.0) / 4.0
  }
  return out
}