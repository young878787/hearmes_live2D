/**
 * alpha 命中測試（計畫 §1.5、§2 S2）。**純函式**：只吃位元組陣列與座標，不碰 DOM、Canvas、WebGL。
 *
 * Rushia 模型沒有 HitAreas，所以改用兩層判定：
 * 1. **可互動**：游標所在像素的 alpha 有畫到東西 → 這個位置要讓滑鼠事件進來（不要設 `setIgnoreMouseEvents`）。
 *    透明像素一律算沒命中，透明視窗才不會整塊吃掉滑鼠。
 * 2. **摸頭**：在模型包圍盒的上方 `HEAD_ZONE_RATIO` 範圍內且 alpha 有畫到 → 觸發摸頭。
 *
 * 座標約定：`alpha` 緩衝區、`box`、`point` 全部用同一個座標系（例如 canvas 的像素座標）。
 * 取樣時座標先 `Math.floor` 成整數像素；包圍盒用半開區間 `[x, x + width) × [y, y + height)`。
 */

/** 摸頭區佔模型包圍盒高度的比例（計畫 §1.5：上方 20%，可調）。 */
export const HEAD_ZONE_RATIO = 0.2

/** alpha 大於等於這個值才算「有畫到」；0 是完全透明，1 是用來擋掉抗鋸齒的半透明邊緣。 */
export const ALPHA_HIT_THRESHOLD = 1

/** 模型包圍盒（同一座標系）。 */
export interface HitBox {
  x: number
  y: number
  width: number
  height: number
}

/** 一個座標點（同一座標系）。 */
export interface PixelPoint {
  x: number
  y: number
}

/** 命中結果：`none`＝沒碰到（滑鼠要穿透）、`body`＝身體、`head`＝摸頭。 */
export type HitTarget = 'none' | 'body' | 'head'

export interface HitTestOptions {
  /** 覆寫 {@link HEAD_ZONE_RATIO}；不合法（非有限值、≤0、>1）時改用預設值。 */
  readonly headZoneRatio?: number
}

/**
 * 讀取單點 alpha。
 * @returns 該像素的 alpha（0～255）；座標超出緩衝區、緩衝區大小和寬高對不上、
 *          或寬高不合法時回傳 0（視為沒畫到）。
 */
export function sampleAlpha(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number
): number {
  if (!isUsableSize(width, height) || alpha.length !== width * height) return 0
  const px = Math.floor(x)
  const py = Math.floor(y)
  if (!Number.isFinite(px) || !Number.isFinite(py)) return 0
  if (px < 0 || px >= width || py < 0 || py >= height) return 0
  return alpha[py * width + px]
}

/** 座標是否落在包圍盒以內（半開區間，座標先取整）。寬或高 ≤0 時一律 false。 */
export function isInsideBox(box: HitBox, point: PixelPoint): boolean {
  if (!isUsableSize(box.width, box.height)) return false
  const px = Math.floor(point.x)
  const py = Math.floor(point.y)
  if (!Number.isFinite(px) || !Number.isFinite(py)) return false
  const left = Math.floor(box.x)
  const top = Math.floor(box.y)
  return px >= left && px < left + Math.floor(box.width) && py >= top && py < top + Math.floor(box.height)
}

/**
 * 座標是否落在包圍盒**上方**的摸頭區（高度比例 `ratio`）。
 * @param ratio - 摸頭區高度比例；不合法時改用 {@link HEAD_ZONE_RATIO}。
 */
export function isInHeadZone(
  box: HitBox,
  point: PixelPoint,
  ratio: number = HEAD_ZONE_RATIO
): boolean {
  if (!isInsideBox(box, point)) return false
  const zoneHeight = Math.floor(box.height) * normalizeRatio(ratio)
  return Math.floor(point.y) - Math.floor(box.y) < zoneHeight
}

/**
 * 完整的命中判定。
 * @returns 包圍盒外、或該像素透明 → `'none'`；包圍盒上方摸頭區 → `'head'`；其他包圍盒內 → `'body'`。
 */
export function hitTarget(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  box: HitBox,
  point: PixelPoint,
  options: HitTestOptions = {}
): HitTarget {
  if (!isInsideBox(box, point)) return 'none'
  if (sampleAlpha(alpha, width, height, point.x, point.y) < ALPHA_HIT_THRESHOLD) return 'none'
  return isInHeadZone(box, point, normalizeRatio(options.headZoneRatio)) ? 'head' : 'body'
}

/** 摸頭區比例的防呆：不合法就退回預設值。 */
function normalizeRatio(ratio: number | undefined): number {
  const value = ratio ?? HEAD_ZONE_RATIO
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : HEAD_ZONE_RATIO
}

function isUsableSize(width: number, height: number): boolean {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
}
