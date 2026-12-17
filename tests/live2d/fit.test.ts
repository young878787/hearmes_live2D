import { describe, expect, it } from 'vitest'

import { fitScale } from '../../src/renderer/live2d/fit'

describe('fitScale', () => {
  it('大模型等比縮到整個塞進畫面（取較緊的那一邊）', () => {
    // 直式模型：高度是限制邊。
    expect(fitScale(480, 480, 2400, 4800)).toBeCloseTo(0.1)
    // 橫式模型：寬度是限制邊。
    expect(fitScale(480, 480, 4800, 2400)).toBeCloseTo(0.1)
  })

  it('比畫面小的模型會放大到貼齊', () => {
    expect(fitScale(480, 480, 240, 120)).toBeCloseTo(2)
  })

  it('尺寸不合法（0、負數、NaN）時退回 1，不讓模型消失', () => {
    expect(fitScale(480, 480, 0, 100)).toBe(1)
    expect(fitScale(0, 480, 100, 100)).toBe(1)
    expect(fitScale(480, 480, -1, 100)).toBe(1)
    expect(fitScale(480, 480, Number.NaN, 100)).toBe(1)
  })
})
