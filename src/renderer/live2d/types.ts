/**
 * Live2D 舞台的對外介面（計畫 §2 S2）。
 * 簽名是和 `src/renderer/src/main.ts` 的接線契約，要改先和使用者確認。
 * 這個檔案只有型別，不 import Pixi，Renderer 之外的程序也能類型檢查。
 */

import type { CueId } from '@shared/types'

/** 一個掛載中的 Live2D 舞台。建立見 [`createLive2dStage()`](./stage.ts)。 */
export interface Live2dStage {
  /**
   * 建立 Pixi Application、把模型載入並掛進 `host`。
   * @param host - 承接 canvas 的宿主元素（透明視窗裡通常是 `#stage`）。
   * @param options.modelUrl - `.model3.json` 的同源 URL（Renderer 不打網路，見 CSP）。
   */
  mount(host: HTMLElement, options: { modelUrl: string }): Promise<void>

  /** 切表情＋動作，對應表見 [`motions.json`](./motions.json)；未知 cue 回退 `idle`。 */
  setCue(cue: CueId): void

  /**
   * 設定嘴型，驅動 `ParamMouthOpenY`／`ParamMouthForm`。
   * @param open - 嘴巴張開程度，0（閉）～1（全開）。
   * @param form - 嘴角形狀，0（微笑）～1（嘟嘴／不悅）。
   */
  setMouth(open: number, form: number): void

  /** 靜音待機模式：停用時忽略 `setMouth` 的輸入，嘴巴維持閉合；模型動畫照跑。 */
  setEnabled(enabled: boolean): void

  /** 釋放模型與 GL 資源並移除 canvas；之後這支物件的所有方法都是空操作。 */
  dispose(): void
}
