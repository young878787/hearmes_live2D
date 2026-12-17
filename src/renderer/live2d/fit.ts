/**
 * 模型初始取景：把模型原始尺寸等比縮到剛好整個塞進畫面（contain）。
 *
 * 模型 `scale = 1` 是原始像素大小（Rushia 是好幾千 px），直接放進 480×480 的視窗只看得到裙襬；
 * 改 `MIN_SCALE` 治標不治本（換模型就不對）。所以 `mount()` 先算這個基準，
 * 使用者的滾輪縮放（`setScale`）再乘在基準上。純函式，不 import Pixi。
 */
export function fitScale(viewWidth: number, viewHeight: number, modelWidth: number, modelHeight: number): number {
  if (!(viewWidth > 0 && viewHeight > 0 && modelWidth > 0 && modelHeight > 0)) return 1
  return Math.min(viewWidth / modelWidth, viewHeight / modelHeight)
}
