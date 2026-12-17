/**
 * 播放佇列（計畫 §1.4「依 (epoch_id, seq) 排序的播放佇列」）。
 *
 * 為什麼需要：句子是**平行**處理的（§1.4「管線並行」），第 n+1 句的合成很可能比第 n 句先完成。
 * 直接送到 Renderer 會先播後面的句子、順序亂掉。這裡把「抵達順序」重排成「seq 順序」：
 * 只有前面每一句都到齊了，才放出連續的一段。
 *
 * 「到齊」包含失敗的句子：翻譯或 TTS 失敗時管線仍然會送一筆 `wav: null` 的 payload，
 * 所以每個 seq 一定會有結果，佇列不會因為某句失敗而永久卡住。
 *
 * **每一輪的 seq 都從 0 起算**（`src/main/voice/pipeline.ts` 保證），所以換 epoch 時
 * 起算點直接歸零，不需要等第一句抵達才決定起點。
 *
 * 純邏輯：不碰 IO、不 import electron，可以離線單元測試。
 */

import type { SentencePayload } from '@shared/ipc'

export interface PlaybackQueue {
  /**
   * 加入一句，回傳**這次可以送到 Renderer**的句子（依 seq 由小到大）。
   * 前面的句子還沒到齊時回傳空陣列。
   */
  push(payload: SentencePayload): SentencePayload[]
  /** 清空（打斷、開新的一輪時用）。 */
  clear(): void
  /** 還在等前面句子到齊的數量（log 與測試用）。 */
  readonly pending: number
}

export function createPlaybackQueue(): PlaybackQueue {
  /** 已抵達但因為前面缺句而先扣著的句子，key 是 seq。 */
  const waiting = new Map<number, SentencePayload>()
  /** 目前這輪的 epoch；`null` 表示空的佇列。 */
  let epoch: number | null = null
  /** 下一個要放出的 seq。每一輪都從 0 起算（管線保證），所以換輪就歸零。 */
  let nextSeq = 0

  return {
    push(payload: SentencePayload): SentencePayload[] {
      // epoch 只增不減：比目前還小的一定是打斷後遲到的舊封包（§2.2），直接丟。
      if (epoch !== null && payload.epoch < epoch) return []
      if (payload.epoch !== epoch) {
        waiting.clear()
        epoch = payload.epoch
        nextSeq = 0
      }

      waiting.set(payload.seq, payload)

      const ready: SentencePayload[] = []
      for (;;) {
        const item = waiting.get(nextSeq)
        if (item === undefined) break
        waiting.delete(nextSeq)
        ready.push(item)
        nextSeq += 1
      }
      return ready
    },

    clear(): void {
      waiting.clear()
      epoch = null
      nextSeq = 0
    },

    get pending(): number {
      return waiting.size
    }
  }
}
