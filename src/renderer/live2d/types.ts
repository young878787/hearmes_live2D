/**
 * Live2D 舞台的對外介面（計畫 §2 S2）。
 * 簽名是和 `src/renderer/src/main.ts` 的接線契約，要改先和使用者確認。
 * 這個檔案只有型別，不 import Pixi，Renderer 之外的程序也能類型檢查。
 */

import type { CueId } from '@shared/types'
import type { HitTarget } from './hit-test'

/** 一個掛載中的 Live2D 舞台。建立見 [`createLive2dStage()`](./stage.ts)。 */
export interface Live2dStage {
  /**
   * 建立 Pixi Application、把模型載入並掛進 `host`。
   * @param host - 承接 canvas 的宿主元素（透明視窗裡通常是 `#stage`）。
   * @param options.cubismCoreUrl - Cubism Core 腳本 URL；**必須**在 engine 被載入之前就存在，
   *                               `mount()` 會先注入這個腳本再動態 import engine。
   * @param options.modelUrl - `.model3.json` 的 URL。Renderer 不打網路，只能是 `asset://` 或同源位址。
   */
  mount(host: HTMLElement, options: { cubismCoreUrl: string; modelUrl: string }): Promise<void>

  /** 切表情＋動作，對應表見 [`motions.json`](./motions.json)；未知 cue 回退 `idle`。 */
  setCue(cue: CueId): void

  /**
   * 設定嘴型，驅動 `ParamMouthOpenY`／`ParamMouthForm`。
   * @param open - 嘴巴張開程度，0（閉）～1（全開）。
   * @param form - 嘴角形狀，0（微笑）～1（嘟嘴／不悅）。
   */
  setMouth(open: number, form: number): void

  /** 模型縮放倍率（滾輪縮放用），相對於「整個塞進畫面」的初始取景；不合法的值夾到 {@link MIN_SCALE}～{@link MAX_SCALE}。 */
  setScale(scale: number): void

  /** 靜音待機模式：停用時忽略 `setMouth` 的輸入，嘴巴維持閉合；模型動畫照跑。 */
  setEnabled(enabled: boolean): void

  /**
   * alpha 命中測試：游標在角色上 → `'body'`（可互動）、在頭部上方摸頭區 → `'head'`、
   * 透明或包圍盒外 → `'none'`（滑鼠要穿透）。座標是宿主元素的 CSS 像素。
   * 取樣每 {@link HIT_SNAPSHOT_INTERVAL_MS} ms 更新一次；取樣失敗時退回純包圍盒幾何。
   */
  hitTest(x: number, y: number): HitTarget

  /** 釋放模型與 GL 資源並移除 canvas；之後這支物件的所有方法都是空操作。 */
  dispose(): void
}

/** 模型縮放下限（滾輪縮放用）。 */
export const MIN_SCALE = 0.5

/** 模型縮放上限（滾輪縮放用）。 */
export const MAX_SCALE = 2

/** alpha 取樣的間隔（毫秒）：命中測試不需要 60fps，降低取樣成本。 */
export const HIT_SNAPSHOT_INTERVAL_MS = 100
