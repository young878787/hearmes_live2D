import { describe, expect, it } from 'vitest'
import {
  ALPHA_HIT_THRESHOLD,
  HEAD_ZONE_RATIO,
  hitTarget,
  isInsideBox,
  isInHeadZone,
  sampleAlpha,
  type HitBox
} from '../../src/renderer/live2d/hit-test'

/** 10×10 的包圍盒，方便算邊界：x 0～9、y 0～9。 */
const BOX: HitBox = { x: 0, y: 0, width: 10, height: 10 }

/** 全不透明的 4×4 alpha 緩衝區。 */
const OPAQUE = new Uint8ClampedArray(16).fill(255)

/** 全透明的 4×4 alpha 緩衝區。 */
const TRANSPARENT = new Uint8ClampedArray(16)

describe('sampleAlpha', () => {
  it('讀到緩衝區內的值', () => {
    expect(sampleAlpha(OPAQUE, 4, 4, 0, 0)).toBe(255)
    expect(sampleAlpha(OPAQUE, 4, 4, 3, 3)).toBe(255)
    expect(sampleAlpha(TRANSPARENT, 4, 4, 2, 1)).toBe(0)
  })

  it('座標先取整再取樣', () => {
    const alpha = new Uint8ClampedArray(16)
    alpha[1 * 4 + 2] = 200
    expect(sampleAlpha(alpha, 4, 4, 2.9, 1.1)).toBe(200)
  })

  it('超出緩衝區、負座標、寬高或長度不合法都回傳 0', () => {
    expect(sampleAlpha(OPAQUE, 4, 4, 4, 0)).toBe(0)
    expect(sampleAlpha(OPAQUE, 4, 4, 0, 4)).toBe(0)
    expect(sampleAlpha(OPAQUE, 4, 4, -1, 0)).toBe(0)
    expect(sampleAlpha(OPAQUE, 4, 4, 0, -0.5)).toBe(0)
    expect(sampleAlpha(OPAQUE, 4, 4, Number.NaN, 0)).toBe(0)
    // 寬高和緩衝區長度對不上（例如讀回來的資料大小錯）。
    expect(sampleAlpha(OPAQUE, 5, 5, 0, 0)).toBe(0)
    expect(sampleAlpha(OPAQUE, 0, 4, 0, 0)).toBe(0)
  })
})

describe('isInsideBox', () => {
  it('包圍盒以內（半開區間）', () => {
    expect(isInsideBox(BOX, { x: 0, y: 0 })).toBe(true)
    expect(isInsideBox(BOX, { x: 9.9, y: 9.9 })).toBe(true)
  })

  it('右邊與下邊算外面，左邊與上邊以內', () => {
    expect(isInsideBox(BOX, { x: 10, y: 5 })).toBe(false)
    expect(isInsideBox(BOX, { x: 5, y: 10 })).toBe(false)
    expect(isInsideBox(BOX, { x: -0.1, y: 5 })).toBe(false)
  })

  it('包圍盒平移後照樣判定', () => {
    const moved: HitBox = { x: 100, y: 50, width: 10, height: 10 }
    expect(isInsideBox(moved, { x: 100, y: 50 })).toBe(true)
    expect(isInsideBox(moved, { x: 109, y: 59 })).toBe(true)
    expect(isInsideBox(moved, { x: 110, y: 50 })).toBe(false)
  })

  it('寬或高為 0（或負數）時一律 false', () => {
    expect(isInsideBox({ x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0 })).toBe(false)
    expect(isInsideBox({ x: 0, y: 0, width: 10, height: 0 }, { x: 0, y: 0 })).toBe(false)
    expect(isInsideBox({ x: 0, y: 0, width: -5, height: 10 }, { x: 0, y: 0 })).toBe(false)
  })
})

describe('isInHeadZone', () => {
  it('預設是上方 20%：y 0～1 算摸頭區', () => {
    expect(HEAD_ZONE_RATIO).toBe(0.2)
    expect(isInHeadZone(BOX, { x: 5, y: 0 })).toBe(true)
    expect(isInHeadZone(BOX, { x: 5, y: 1.9 })).toBe(true)
    expect(isInHeadZone(BOX, { x: 5, y: 2 })).toBe(false)
    expect(isInHeadZone(BOX, { x: 5, y: 9 })).toBe(false)
  })

  it('比例可調：0.5 時上半部都算摸頭區', () => {
    expect(isInHeadZone(BOX, { x: 5, y: 4 }, 0.5)).toBe(true)
    expect(isInHeadZone(BOX, { x: 5, y: 5 }, 0.5)).toBe(false)
    expect(isInHeadZone(BOX, { x: 5, y: 1 }, 1)).toBe(true)
  })

  it('包圍盒外一律不算摸頭區', () => {
    expect(isInHeadZone(BOX, { x: 5, y: -1 })).toBe(false)
    expect(isInHeadZone(BOX, { x: 50, y: 0 })).toBe(false)
  })

  it('不合法的比例退回預設 20%', () => {
    for (const ratio of [0, -1, 1.5, Number.NaN]) {
      expect(isInHeadZone(BOX, { x: 5, y: 1 }, ratio), `ratio=${ratio}`).toBe(true)
      expect(isInHeadZone(BOX, { x: 5, y: 2 }, ratio), `ratio=${ratio}`).toBe(false)
    }
  })
})

describe('hitTarget', () => {
  it('包圍盒內且 alpha 有畫到 → body', () => {
    expect(hitTarget(OPAQUE, 4, 4, { x: 0, y: 2, width: 4, height: 2 }, { x: 1, y: 3 })).toBe('body')
  })

  it('包圍盒外 → none', () => {
    expect(hitTarget(OPAQUE, 4, 4, BOX, { x: 20, y: 20 })).toBe('none')
    expect(hitTarget(OPAQUE, 4, 4, BOX, { x: -1, y: 2 })).toBe('none')
  })

  it('包圍盒內但該像素透明 → none（滑鼠要穿透）', () => {
    expect(hitTarget(TRANSPARENT, 4, 4, BOX, { x: 2, y: 2 })).toBe('none')
  })

  it('只有半透明的抗鋸齒邊緣不算命中', () => {
    const edge = new Uint8ClampedArray(16)
    edge[2 * 4 + 2] = ALPHA_HIT_THRESHOLD - 1
    expect(hitTarget(edge, 4, 4, BOX, { x: 2, y: 2 })).toBe('none')
    edge[2 * 4 + 2] = ALPHA_HIT_THRESHOLD
    expect(hitTarget(edge, 4, 4, BOX, { x: 2, y: 2 })).toBe('body')
  })

  it('包圍盒上方 20% 且 alpha 有畫到 → head', () => {
    // 包圍盒 y 0～9，摸頭區是 y 0～1；y 2 以下算身體。
    const box: HitBox = { x: 0, y: 0, width: 4, height: 10 }
    const alpha = new Uint8ClampedArray(4 * 10).fill(255)
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 0 })).toBe('head')
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 1.5 })).toBe('head')
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 2 })).toBe('body')
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 9 })).toBe('body')
  })

  it('摸頭區內但是透明 → none，不會誤觸發摸頭', () => {
    expect(hitTarget(TRANSPARENT, 4, 4, BOX, { x: 1, y: 0 })).toBe('none')
  })

  it('headZoneRatio 可以覆寫預設比例', () => {
    const alpha = new Uint8ClampedArray(4 * 10).fill(255)
    const box: HitBox = { x: 0, y: 0, width: 4, height: 10 }
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 4 }, { headZoneRatio: 0.5 })).toBe('head')
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 5 }, { headZoneRatio: 0.5 })).toBe('body')
  })

  it('不合法的 headZoneRatio 退回預設 20%', () => {
    const alpha = new Uint8ClampedArray(4 * 10).fill(255)
    const box: HitBox = { x: 0, y: 0, width: 4, height: 10 }
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 1 }, { headZoneRatio: 0 })).toBe('head')
    expect(hitTarget(alpha, 4, 10, box, { x: 2, y: 2 }, { headZoneRatio: 0 })).toBe('body')
  })

  it('alpha 緩衝區大小和寬高對不上 → none', () => {
    expect(hitTarget(OPAQUE, 8, 8, BOX, { x: 2, y: 2 })).toBe('none')
  })
})
