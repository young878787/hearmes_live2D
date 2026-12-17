import { describe, expect, it } from 'vitest'
import { MAX_TURNS, Transcript } from '../../src/renderer/src/transcript'

describe('Transcript', () => {
  it('有聲音的句子逐句累加，泡泡只到已打出的字', () => {
    const log = new Transcript()
    log.beginTurn(1, '明天天氣如何？')

    log.startSentence(1, '台北明天多雲。')
    log.setTyped('台北明天多雲。')
    log.startSentence(1, '記得帶傘喔。')
    log.setTyped('記得')

    expect(log.bubbleReply()).toBe('台北明天多雲。記得')
    expect(log.current()).toMatchObject({ user: '明天天氣如何？', reply: '台北明天多雲。記得帶傘喔。' })
  })

  it('打斷時正在打的那句只留已顯示的部分', () => {
    const log = new Transcript()
    log.beginTurn(1, '講故事')
    log.startSentence(1, '從前從前，')
    log.setTyped('從前')

    log.interrupt()

    expect(log.current()?.reply).toBe('從前')
    expect(log.bubbleReply()).toBe('從前')
  })

  it('直接顯示的文字讓上一句視為打完', () => {
    const log = new Transcript()
    log.beginTurn(1, null)
    log.startSentence(1, '第一句。')
    log.setTyped('第')

    log.appendText(1, '第二句。')

    expect(log.bubbleReply()).toBe('第一句。第二句。')
  })

  it('新的一輪換泡泡，上一輪留在紀錄裡', () => {
    const log = new Transcript()
    log.beginTurn(1, '你好')
    log.appendText(1, '你好呀。')

    log.beginTurn(2, '再見')

    expect(log.bubbleReply()).toBe('')
    expect(log.turns().map((turn) => [turn.user, turn.reply])).toEqual([
      ['你好', '你好呀。'],
      ['再見', '']
    ])
  })

  it('沒有 chat:user 的 epoch 自動開一輪', () => {
    const log = new Transcript()
    log.beginTurn(1, '你好')

    log.appendText(2, '新的')

    expect(log.current()).toMatchObject({ epoch: 2, user: null, reply: '新的' })
  })

  it('卡片歸本輪', () => {
    const log = new Transcript()
    log.beginTurn(1, 'a')
    log.beginTurn(2, 'b')

    log.addCard({ id: 'c1', kind: 'code', body: 'print(1)' })

    expect(log.turns().map((turn) => turn.cards.length)).toEqual([0, 1])
  })

  it(`最多保留 ${MAX_TURNS} 輪，丟最舊的`, () => {
    const log = new Transcript()
    for (let epoch = 1; epoch <= MAX_TURNS + 3; epoch += 1) log.beginTurn(epoch, `第 ${epoch} 輪`)

    expect(log.turns()).toHaveLength(MAX_TURNS)
    expect(log.turns()[0].epoch).toBe(4)
  })
})
