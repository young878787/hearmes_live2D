/**
 * 對話紀錄的純邏輯（不碰 DOM，可單元測試）：泡泡顯示「本輪」，紀錄面板顯示全部輪次。
 *
 * 紀錄寫的是**實際出現在畫面上的字**：有聲音的句子從開始播放起算（`startSentence`），
 * 被打斷時只留已經打出來的部分（`interrupt`），排隊中還沒播的句子不會進來。
 * 只放在記憶體、不存檔（使用者 2026-12-17 決定），最多 {@link MAX_TURNS} 輪。
 */

import type { VisualCard } from '@shared/types'

/** 記憶體裡最多保留幾輪；超過就丟最舊的。 */
export const MAX_TURNS = 50

export interface Turn {
  epoch: number
  /** 使用者的話；`null` 表示這輪沒有收到 `chat:user`。 */
  user: string | null
  /** 已經出現過的回覆，含正在打字那句的完整文字。 */
  reply: string
  cards: VisualCard[]
}

export class Transcript {
  private readonly list: Turn[] = []
  /** 正在打字那句在 `reply` 裡的起點；`null`＝沒有在打字。 */
  private typingFrom: number | null = null
  private typed = ''

  /** 新的一輪（`chat:user`）。 */
  beginTurn(epoch: number, user: string | null): void {
    this.typingFrom = null
    this.list.push({ epoch, user, reply: '', cards: [] })
    if (this.list.length > MAX_TURNS) this.list.splice(0, this.list.length - MAX_TURNS)
  }

  /** 整段直接顯示的文字（沒有語音的串流、翻譯或 TTS 失敗的句子）。 */
  appendText(epoch: number, text: string): void {
    this.typingFrom = null
    this.turnFor(epoch).reply += text
  }

  /** 有聲音的句子開始播放：整句先記下，泡泡只顯示 `setTyped` 給的部分。 */
  startSentence(epoch: number, text: string): void {
    const turn = this.turnFor(epoch)
    this.typingFrom = turn.reply.length
    this.typed = ''
    turn.reply += text
  }

  /** 打字機目前打出來的部分（同一句的前綴）。 */
  setTyped(shown: string): void {
    if (this.typingFrom !== null) this.typed = shown
  }

  addCard(card: VisualCard): void {
    this.current()?.cards.push(card)
  }

  /** 打斷或停止：正在打的那句只留已經顯示的部分。 */
  interrupt(): void {
    const turn = this.current()
    if (turn !== undefined && this.typingFrom !== null) {
      turn.reply = turn.reply.slice(0, this.typingFrom) + this.typed
    }
    this.typingFrom = null
  }

  /** 本輪；還沒有任何一輪時是 `undefined`。 */
  current(): Turn | undefined {
    return this.list.at(-1)
  }

  /** 泡泡上的回覆文字：正在打字的那句只到已打出的字。 */
  bubbleReply(): string {
    const turn = this.current()
    if (turn === undefined) return ''
    if (this.typingFrom === null) return turn.reply
    return turn.reply.slice(0, this.typingFrom) + this.typed
  }

  turns(): readonly Turn[] {
    return this.list
  }

  /** 事件的 epoch 和本輪不同（例如沒有 `chat:user` 的輪次）就開一輪沒有使用者文字的。 */
  private turnFor(epoch: number): Turn {
    const turn = this.current()
    if (turn !== undefined && turn.epoch === epoch) return turn
    this.beginTurn(epoch, null)
    return this.list[this.list.length - 1]
  }
}
