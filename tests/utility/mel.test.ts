import { describe, expect, it } from 'vitest'

import {
  FEATURE_LENGTH,
  HOP_LENGTH,
  N_FFT,
  N_FREQUENCY_BINS,
  N_MELS,
  NUM_FRAMES,
  REFLECT_PAD,
  WINDOW_SAMPLES,
  buildMelFilterbank,
  computeLogMelFeatures,
  fitWindow,
  hzToMelSlaney,
  melToHzSlaney,
  normalizeWindow,
  periodicHannWindow,
  powerSpectrogram,
  reflectPad1d
} from '../../src/utility/mel'

/**
 * ⚠️ 這些是**自我一致性檢查**，不是與參考實作的交叉驗證。
 *
 * 為什麼不能在這裡 cross-check：正確的前處理要和 pipecat
 * `_whisper_features.py`（numpy）逐位對答案，需要 numpy＋真實的 128000 點 FFT，
 * 而且最後還要把特徵喂進真的 Smart Turn 模型看機率對不對——那屬於
 * 計畫 §3.2 的 R 級真環境驗收，不在 vitest 的純邏輯測試範圍。
 *
 * 所以這裡驗的是「這份移植有沒有自己打架」：
 *   - 形狀、長度、確定性、數值範圍這類結構性不變量；
 *   - 手算得出答案的小案例（reflect padding、Hann 窗、Slaney 刻度）；
 *   - 頻域定位（給 1kHz 純音，能量要落在對的 mel 頻帶上）。
 * 真正的「與 numpy 一致」要等 R 級驗收，屆時把本檔的期望值換成模型實際輸出。
 */

/** 產生 8 秒的正弦波（16k）。 */
function sine(seconds: number, hertz: number, amplitude = 0.5): Float32Array {
  const n = Math.round(seconds * 16_000)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * hertz * i) / 16_000)
  }
  return out
}

describe('mel：常數契約', () => {
  it('模型輸入的形狀是 80×800', () => {
    expect(N_FFT).toBe(400)
    expect(HOP_LENGTH).toBe(160)
    expect(N_MELS).toBe(80)
    expect(N_FREQUENCY_BINS).toBe(201)
    expect(REFLECT_PAD).toBe(200)
    expect(WINDOW_SAMPLES).toBe(128_000)
    expect(NUM_FRAMES).toBe(800)
    expect(FEATURE_LENGTH).toBe(N_MELS * NUM_FRAMES)
  })

  it('8 秒窗補零後的幀數確實是 801（丟尾幀前）', () => {
    // (128000 + 200*2 − 400) / 160 + 1 = 801
    const padded = WINDOW_SAMPLES + REFLECT_PAD * 2
    expect(Math.floor((padded - N_FFT) / HOP_LENGTH) + 1).toBe(801)
  })
})

describe('mel：fitWindow 的補零方向', () => {
  it('短於窗長時在「前端」補零，讓語音貼齊窗尾', () => {
    const out = fitWindow([1, 2, 3], 5)
    expect(Array.from(out)).toEqual([0, 0, 1, 2, 3])
  })

  it('長於窗長時取「最後」N 個取樣', () => {
    const out = fitWindow([1, 2, 3, 4, 5, 6, 7], 5)
    expect(Array.from(out)).toEqual([3, 4, 5, 6, 7])
  })

  it('剛好等於窗長時原樣回傳', () => {
    const out = fitWindow([9, 8, 7], 3)
    expect(Array.from(out)).toEqual([9, 8, 7])
  })

  it('空輸入回傳全零窗', () => {
    const out = fitWindow([], 4)
    expect(out.length).toBe(4)
    expect(out.every((v) => v === 0)).toBe(true)
  })
})

describe('mel：reflect padding 與 Hann 窗（手算案例）', () => {
  it('reflect 鏡像但不重複邊界值（對應 np.pad mode="reflect"）', () => {
    // numpy: np.pad([1,2,3,4], 2, mode='reflect') → [3,2,1,2,3,4,3,2]
    expect(Array.from(reflectPad1d(Float32Array.from([1, 2, 3, 4]), 2))).toEqual([
      3, 2, 1, 2, 3, 4, 3, 2
    ])
  })

  it('補零長度大於等於原長度時直接報錯，不靜默算出垃圾', () => {
    expect(() => reflectPad1d(Float32Array.from([1, 2]), 2)).toThrow()
  })

  it('週期性 Hann 窗等於 np.hanning(n+1)[:-1]，且首尾不重複', () => {
    // np.hanning(5) = [0, 0.5, 1, 0.5, 0]，去掉最後一個 → [0, 0.5, 1, 0.5]
    // （cos(π/2) 在浮點下不是精確的 0，所以用 toBeCloseTo。）
    const w = periodicHannWindow(4)
    expect(w[0]).toBe(0)
    expect(w[1]).toBeCloseTo(0.5, 12)
    expect(w[2]).toBeCloseTo(1, 12)
    expect(w[3]).toBeCloseTo(0.5, 12)
    // 週期窗的關鍵區別：第一個點是 0（不把端點算兩次）。
    expect(periodicHannWindow(400)[0]).toBe(0)
  })
})

describe('mel：Slaney 音高刻度', () => {
  it('已知錨點：0Hz→0mel、200Hz→3mel、1000Hz→15mel', () => {
    expect(hzToMelSlaney(0)).toBe(0)
    expect(hzToMelSlaney(200)).toBeCloseTo(3, 10)
    expect(hzToMelSlaney(1000)).toBeCloseTo(15, 10)
  })

  it('1000Hz 以上是對數區，斜率為 27/ln(6.4)', () => {
    const expected = 15 + Math.log(8000 / 1000) * (27 / Math.log(6.4))
    expect(hzToMelSlaney(8000)).toBeCloseTo(expected, 10)
    expect(expected).toBeCloseTo(45.2459, 3)
  })

  it('hz→mel→hz 往返一致', () => {
    for (const hz of [0, 50, 440, 999, 1000, 1001, 4000, 8000]) {
      expect(melToHzSlaney(hzToMelSlaney(hz))).toBeCloseTo(hz, 6)
    }
  })
})

describe('mel：濾波組', () => {
  it('形狀是 201×80、全部非負', () => {
    const filters = buildMelFilterbank()
    expect(filters.length).toBe(N_FREQUENCY_BINS * N_MELS)
    for (let i = 0; i < filters.length; i += 1) {
      expect(filters[i]).toBeGreaterThanOrEqual(0)
    }
  })

  it('每個三角的峰值都落在它自己的頻率區間內', () => {
    const filters = buildMelFilterbank()
    // 用匯出的 hz/mel 函數獨立重算頂點位置，不複用 buildMelFilterbank 的內部變數。
    const melMin = hzToMelSlaney(0)
    const melMax = hzToMelSlaney(8000)
    const melFreqs = Array.from({ length: N_MELS + 2 }, (_, i) => melMin + ((melMax - melMin) * i) / (N_MELS + 1))
    const filterFreqs = melFreqs.map(melToHzSlaney)

    for (let j = 0; j < N_MELS; j += 1) {
      let best = -1
      let bestValue = -1
      for (let i = 0; i < N_FREQUENCY_BINS; i += 1) {
        const v = filters[i * N_MELS + j]
        if (v > bestValue) {
          bestValue = v
          best = i
        }
      }
      const peakHz = (8000 * best) / (N_FREQUENCY_BINS - 1)
      expect(bestValue).toBeGreaterThan(0)
      // 峰值頻率必須落在三角的底邊之內（容許一個 bin 的量化誤差）。
      expect(peakHz).toBeGreaterThanOrEqual(filterFreqs[j] - 40)
      expect(peakHz).toBeLessThanOrEqual(filterFreqs[j + 2] + 40)
    }
  })

  it('與測試內獨立重算的矩陣逐位相同（抓列主序／轉置錯誤）', () => {
    // 這裡刻意**不複用** buildMelFilterbank 的任何內部變數，只用匯出的
    // hzToMelSlaney／melToHzSlaney 重算一遍。兩邊一致才代表矩陣的排列
    // （`[bin][mel]` 列主序）沒寫反——那是最容易出現、也最難肉眼看出來的錯誤。
    const actual = buildMelFilterbank()
    const expected = recomputeFilterbank()
    expect(actual.length).toBe(expected.length)
    for (let i = 0; i < expected.length; i += 1) {
      expect(actual[i]).toBeCloseTo(expected[i], 12)
    }
  })

  it('Slaney 面積歸一化：峰值不超過 enorm，且接近 enorm', () => {
    const filters = buildMelFilterbank()
    const filterFreqs = filterEdgeFrequencies()

    for (let j = 0; j < N_MELS; j += 1) {
      let peak = 0
      for (let i = 0; i < N_FREQUENCY_BINS; i += 1) {
        peak = Math.max(peak, filters[i * N_MELS + j])
      }
      const enorm = 2 / (filterFreqs[j + 2] - filterFreqs[j])
      // 三角頂點就是最大值，採樣點不會超過它。
      expect(peak).toBeLessThanOrEqual(enorm * 1.0001)
      // 頂點很少剛好落在 40Hz 的 bin 上，最壞會偏半個 bin。
      // 低頻帶最窄（約 37Hz），所以最壞採樣值約為 enorm × (1 − 20/37.24) ≈ 0.46×enorm。
      const worstRatio = 1 - 20 / 37.24
      expect(peak).toBeGreaterThan(enorm * (worstRatio - 0.05))
    }
  })
})

/** 用匯出的 Slaney 轉換函式重算 82 個三角頂點（Hz）。 */
function filterEdgeFrequencies(): number[] {
  const melMin = hzToMelSlaney(0)
  const melMax = hzToMelSlaney(8000)
  return Array.from({ length: N_MELS + 2 }, (_, i) => melToHzSlaney(melMin + ((melMax - melMin) * i) / (N_MELS + 1)))
}

/** 測試內的獨立實作：只依賴 Slaney 轉換函式與基本算術。 */
function recomputeFilterbank(): Float64Array {
  const filterFreqs = filterEdgeFrequencies()
  const out = new Float64Array(N_FREQUENCY_BINS * N_MELS)
  for (let i = 0; i < N_FREQUENCY_BINS; i += 1) {
    const f = (8000 * i) / (N_FREQUENCY_BINS - 1)
    for (let j = 0; j < N_MELS; j += 1) {
      const left = filterFreqs[j + 1] - filterFreqs[j]
      const right = filterFreqs[j + 2] - filterFreqs[j + 1]
      const rising = (f - filterFreqs[j]) / left
      const falling = (filterFreqs[j + 2] - f) / right
      const triangle = Math.max(0, Math.min(rising, falling))
      out[i * N_MELS + j] = (triangle * 2) / (filterFreqs[j + 2] - filterFreqs[j])
    }
  }
  return out
}

describe('mel：正規化與功率譜', () => {
  it('正規化後近似零均值、單位變異數', () => {
    const raw = sine(1, 440)
    const norm = normalizeWindow(raw)
    let mean = 0
    for (let i = 0; i < norm.length; i += 1) mean += norm[i]
    mean /= norm.length
    let variance = 0
    for (let i = 0; i < norm.length; i += 1) variance += (norm[i] - mean) ** 2
    variance /= norm.length
    expect(Math.abs(mean)).toBeLessThan(1e-5)
    expect(variance).toBeCloseTo(1, 3)
  })

  it('全零輸入正規化後還是全零（不會除以零爆掉）', () => {
    const norm = normalizeWindow(new Float32Array(1000))
    expect(norm.every((v) => v === 0)).toBe(true)
  })

  it('功率譜的幀數是 801、頻率 bin 是 201', () => {
    const { magnitudes, totalFrames } = powerSpectrogram(new Float32Array(WINDOW_SAMPLES))
    expect(totalFrames).toBe(801)
    expect(magnitudes.length).toBe(N_FREQUENCY_BINS * totalFrames)
    expect(magnitudes.every((v) => Number.isFinite(v))).toBe(true)
  })
})

describe('mel：完整特徵（自我一致性）', () => {
  it('輸出長度固定為 80×800，且全部是有限數', () => {
    const features = computeLogMelFeatures(sine(8, 220))
    expect(features).toBeInstanceOf(Float32Array)
    expect(features.length).toBe(FEATURE_LENGTH)
    expect(features.every((v) => Number.isFinite(v))).toBe(true)
  })

  it('同一輸入重複呼叫會得到逐位相同的結果（確定性）', () => {
    const audio = sine(8, 300)
    const a = computeLogMelFeatures(audio)
    const b = computeLogMelFeatures(audio)
    expect(Array.from(a)).toEqual(Array.from(b))
  })

  it('全靜音輸入的結果恰好是 -1.5（可手算的定值）', () => {
    // 推導：全零 → 正規化後仍全零 → 功率譜全零 → mel 全零
    //   → max(mel, 1e-10) = 1e-10 → log10 = −10
    //   → 全域最大值 −10，裁剪底 −18，所以每個值都是 (−10 + 4)/4 = −1.5
    const features = computeLogMelFeatures(new Float32Array(WINDOW_SAMPLES))
    expect(features.length).toBe(FEATURE_LENGTH)
    for (let i = 0; i < features.length; i += 1) {
      expect(features[i]).toBeCloseTo(-1.5, 6)
    }
  })

  it('1kHz 純音的能量落在 1000Hz 對應的 mel 頻帶附近，而不是低頻帶', () => {
    const features = computeLogMelFeatures(sine(8, 1000))
    // 把每個 mel 頻帶跨幀加總，找能量最高的頻帶。
    const perBand = new Float64Array(N_MELS)
    for (let m = 0; m < N_MELS; m += 1) {
      for (let f = 0; f < NUM_FRAMES; f += 1) perBand[m] += features[m * NUM_FRAMES + f]
    }
    let argmax = 0
    for (let m = 1; m < N_MELS; m += 1) {
      if (perBand[m] > perBand[argmax]) argmax = m
    }

    // 1000Hz 對應的 mel 位置：mel(1000) = 15；mel 軸總長 mel(8000) ≈ 45.25，
    // 切成 81 等距 → 15 / (45.25/81) ≈ 26.9，所以峰值應該落在 27 附近。
    expect(argmax).toBeGreaterThanOrEqual(22)
    expect(argmax).toBeLessThanOrEqual(32)
    // 最低頻帶（貼著 0Hz）不該是能量最高的地方。
    expect(perBand[0]).toBeLessThan(perBand[argmax])
  })

  it('短於 8 秒的輸入會被補零到同樣的輸出長度（前端補零）', () => {
    const short = computeLogMelFeatures(sine(0.5, 440))
    expect(short.length).toBe(FEATURE_LENGTH)
    expect(short.every((v) => Number.isFinite(v))).toBe(true)
  })

  it('長於 8 秒的輸入只取最後 8 秒（改開頭不影響結尾的判定）', () => {
    const tail = sine(8, 440)
    const padded = new Float32Array(tail.length + 16_000)
    padded.set(tail, 16_000)
    const a = computeLogMelFeatures(tail)
    const b = computeLogMelFeatures(padded)
    expect(Array.from(a)).toEqual(Array.from(b))
  })
})