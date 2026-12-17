/**
 * Barge-in 的 `epoch` 狀態機（計畫 §2.2、S7）。
 *
 * 規則：每當使用者開口（VAD 偵測到持續人聲超過 `BARGE_IN_SPEECH_MS`）或送出新訊息，`epoch` 就 +1；
 * 任何帶舊 `epoch` 的封包（Hermes delta、翻譯結果、TTS wav）一律丟棄，不補播、不進播放佇列。
 *
 * 這個檔案是**純狀態機**：不碰網路、不碰播放、不 import electron。
 * 實際的副作用（清空播放、abort 請求、`POST /stop`、切 `listening`）由 `src/main/` 的接線層
 * 依據 `interrupt()` 的回呼執行，這樣狀態轉移可以離線單元測試。
 */

export interface EpochGateOptions {
  /** epoch 進位時呼叫（清空播放、abort 請求、通知遠端停止）。 */
  onInterrupt?: (nextEpoch: number) => void
}

export class EpochGate {
  private current = 0
  private readonly onInterrupt?: (nextEpoch: number) => void

  constructor(options: EpochGateOptions = {}) {
    this.onInterrupt = options.onInterrupt
  }

  /** 目前 epoch，初始為 0。 */
  get epoch(): number {
    return this.current
  }

  /**
   * 開新的一輪（使用者送出文字，或 Smart Turn 判定講完）。
   * 回傳新的 epoch；第一次呼叫也會進位，讓「第一輪」與「打斷後的輪次」用同一條規則。
   */
  beginTurn(): number {
    this.current += 1
    return this.current
  }

  /**
   * 打斷：AI 講話中使用者開口。語意與 `beginTurn()` 相同，但會觸發 `onInterrupt`。
   */
  interrupt(): number {
    this.current += 1
    this.onInterrupt?.(this.current)
    return this.current
  }

  /** 封包是不是屬於目前 epoch。舊的一律丟棄。 */
  isCurrent(epoch: number): boolean {
    return epoch === this.current
  }

  /** 依 epoch 過濾事件，只留目前輪次的；舊封包遲到時回傳 null。 */
  filter<T>(epoch: number, value: T): T | null {
    return this.isCurrent(epoch) ? value : null
  }
}
