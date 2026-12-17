import { describe, expect, it } from 'vitest'
import type { SentencePayload } from '../../src/shared/ipc'
import { createPlaybackQueue } from '../../src/main/voice/queue'

/** 攢一句最小 payload；只關心 seq 與 epoch，其他欄點不影響結果。 */
function sentence(epoch: number, seq: number, overrides: Partial<SentencePayload> = {}): SentencePayload {
  return {
    epoch,
    seq,
    text: `第${seq}句`,
    wav: null,
    durationMs: 0,
    fallback: false,
    ...overrides
  }
}

/** 依抵達順序把句子推進佇列，收回全部放出來的句子。 */
function collect(queue: ReturnType<typeof createPlaybackQueue>, payloads: SentencePayload[]): SentencePayload[] {
  const out: SentencePayload[] = []
  for (const payload of payloads) out.push(...queue.push(payload))
  return out
}

describe('createPlaybackQueue：依 seq 排序', () => {
  it('順序抵達時逐句放出', () => {
    const queue = createPlaybackQueue()
    expect(collect(queue, [sentence(1, 0), sentence(1, 1), sentence(1, 2)])).toEqual([
      sentence(1, 0),
      sentence(1, 1),
      sentence(1, 2)
    ])
  })

  it('亂序抵達時扣住，等前面到齊才一次放出', () => {
    const queue = createPlaybackQueue()
    // 第 0 句先送出；接著第 2 句合成完，扣住等第 1 句。
    expect(queue.push(sentence(1, 0))).toEqual([sentence(1, 0)])
    expect(queue.push(sentence(1, 2))).toEqual([])
    expect(queue.pending).toBe(1)

    expect(queue.push(sentence(1, 3))).toEqual([])
    expect(queue.pending).toBe(2)

    // 第 1 句最後到：三句一次放出，順序是 1、2、3。
    const ready = queue.push(sentence(1, 1))
    expect(ready.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(queue.pending).toBe(0)
  })

  it('中間缺句時只放到齊的那一段', () => {
    const queue = createPlaybackQueue()
    expect(queue.push(sentence(1, 0))).toEqual([sentence(1, 0)])
    expect(queue.push(sentence(1, 2))).toEqual([])
    expect(queue.push(sentence(1, 3))).toEqual([])
    expect(queue.push(sentence(1, 1))).toEqual([sentence(1, 1), sentence(1, 2), sentence(1, 3)])
  })

  it('失敗的句子也算到齊（wav 為 null 照樣放出）', () => {
    const queue = createPlaybackQueue()
    queue.push(sentence(1, 0))
    // 第 2 句先到、扣住等第 1 句。
    expect(queue.push(sentence(1, 2))).toEqual([])
    expect(queue.pending).toBe(1)

    // 第 1 句翻譯失敗：仍然要放出去，Renderer 才不會漏掉一個 seq。
    const failed = sentence(1, 1, { wav: null, fallback: true, reason: 'translate timeout' })
    expect(queue.push(failed)).toEqual([failed, sentence(1, 2)])
  })

  it('seq 不從 0 起算時會一直等不到（所以管線保證每輪從 0 起算）', () => {
    const queue = createPlaybackQueue()
    expect(queue.push(sentence(1, 5))).toEqual([])
    expect(queue.pending).toBe(1)
  })
})

describe('createPlaybackQueue：epoch', () => {
  it('epoch 換了就把舊的全部丟掉，重新起算', () => {
    const queue = createPlaybackQueue()
    queue.push(sentence(1, 0))
    expect(queue.push(sentence(1, 2))).toEqual([])
    expect(queue.pending).toBe(1)

    // 新的一輪：舊 epoch 扣著的句子不能混進來。
    const ready = queue.push(sentence(2, 0))
    expect(ready).toEqual([sentence(2, 0)])
    expect(queue.pending).toBe(0)
  })

  it('舊 epoch 遲到的封包直接丟棄', () => {
    const queue = createPlaybackQueue()
    queue.push(sentence(2, 0))
    expect(queue.push(sentence(1, 0))).toEqual([])
    expect(queue.pending).toBe(0)
  })

  it('clear 之後重新起算', () => {
    const queue = createPlaybackQueue()
    queue.push(sentence(1, 3))
    queue.clear()
    expect(queue.pending).toBe(0)
    expect(queue.push(sentence(9, 0))).toEqual([sentence(9, 0)])
  })
})
