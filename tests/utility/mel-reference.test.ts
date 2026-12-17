/**
 * log-mel 前處理對官方實作的交叉驗證（計畫 S5：誤差 ≤ 1e-3）。
 *
 * 參考值由 `tests/fixtures/gen-mel-reference.py` 用 HF `WhisperFeatureExtractor` 產生
 * （Smart Turn 官方 `inference.py` 的前處理），這裡只讀 JSON，不需要 Python。
 */

import { describe, expect, it } from 'vitest'
import { N_MELS, NUM_FRAMES, computeLogMelFeatures } from '../../src/utility/mel'
import reference from '../fixtures/mel-reference.json'

const SAMPLE_RATE = 16000
const TOLERANCE = 1e-3

/** 與 `gen-mel-reference.py` 的 `signal()` 同一條公式。 */
function signal(seconds: number): Float32Array {
  const out = new Float32Array(Math.trunc(seconds * SAMPLE_RATE))
  let state = 1
  for (let i = 0; i < out.length; i += 1) {
    state = (state * 48271) % 2147483647
    const t = i / SAMPLE_RATE
    const noise = state / 2147483647 - 0.5
    const chirp = Math.sin(2 * Math.PI * (200 * t + 150 * t * t))
    out[i] = 0.5 * chirp + 0.2 * Math.sin(2 * Math.PI * 1370 * t) + 0.1 * noise
  }
  return out
}

describe('log-mel：對照 WhisperFeatureExtractor', () => {
  it.each(reference.cases)('$name（$seconds 秒）誤差 ≤ 1e-3', ({ seconds, values }) => {
    const actual = computeLogMelFeatures(signal(seconds))

    let worst = 0
    for (let mel = 0; mel < N_MELS; mel += 1) {
      reference.frames.forEach((frame, column) => {
        const diff = Math.abs(actual[mel * NUM_FRAMES + frame] - values[mel][column])
        if (diff > worst) worst = diff
      })
    }

    expect(worst).toBeLessThanOrEqual(TOLERANCE)
  })
})
