/**
 * 對話泡泡與紀錄面板的繪製（資料在 [`transcript.ts`](./transcript.ts)）。
 *
 * - 泡泡：本輪的「你：…」＋回覆＋卡片，跟著語音往下長，超過高度可捲動。
 * - 紀錄：按「紀錄」或 Esc 展開／收起，展開時蓋住角色區、泡泡先藏起來。
 *
 * 視窗預設滑鼠穿透：游標移到泡泡或紀錄上要收回穿透，才捲得動、點得到。
 */

import type { VisualCard } from '@shared/types'
import type { Transcript, Turn } from './transcript'

export interface ChatView {
  /** 回覆文字變了（打字機每一格都會呼叫，只更新文字）。 */
  renderText(): void
  /** 輪次、句子或卡片變了：泡泡與（展開中的）紀錄都重畫。 */
  render(): void
  /** 僅語音模式不顯示泡泡；紀錄照樣可以看。 */
  setBubbleHidden(hidden: boolean): void
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`缺少 #${id}`)
  return node as T
}

function cardNode(card: VisualCard): HTMLElement {
  const node = document.createElement('pre')
  node.className = 'card'
  node.dataset.kind = card.kind
  node.textContent = card.title === undefined ? card.body : `${card.title}\n${card.body}`
  return node
}

function line(className: string, text: string): HTMLElement {
  const node = document.createElement('div')
  node.className = className
  node.textContent = text
  return node
}

/** 捲軸已在底部附近：新內容進來時跟著捲到底；使用者往上翻時不打擾。 */
function nearBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 24
}

export function installChatView(transcript: Transcript): ChatView {
  const bubble = element<HTMLDivElement>('bubble')
  const log = element<HTMLDivElement>('log')
  const toggle = element<HTMLButtonElement>('log-toggle')

  const user = line('user', '')
  const reply = line('reply', '')
  const cards = document.createElement('div')
  cards.className = 'bubble-cards'
  bubble.append(user, reply, cards)

  let bubbleHidden = false
  let logOpen = false
  /** 泡泡上已經畫出的卡片數；只有變多時才重畫卡片。 */
  let drawnCards = 0

  const hold = (): void => {
    void window.hermes.setPassthrough(false)
  }
  bubble.addEventListener('pointermove', hold)
  log.addEventListener('pointermove', hold)

  function showBubble(): void {
    bubble.hidden = bubbleHidden || logOpen || transcript.current() === undefined
  }

  function renderText(): void {
    const follow = nearBottom(bubble)
    reply.textContent = transcript.bubbleReply()
    if (follow) bubble.scrollTop = bubble.scrollHeight
  }

  function renderBubble(): void {
    const turn = transcript.current()
    user.textContent = turn?.user === null || turn === undefined ? '' : `你：${turn.user}`
    user.hidden = user.textContent.length === 0
    const list = turn?.cards ?? []
    if (list.length < drawnCards) {
      cards.replaceChildren()
      drawnCards = 0
    }
    for (const card of list.slice(drawnCards)) cards.append(cardNode(card))
    drawnCards = list.length
    showBubble()
    renderText()
  }

  function turnNode(turn: Turn): HTMLElement {
    const node = document.createElement('div')
    node.className = 'turn'
    if (turn.user !== null) node.append(line('user', `你：${turn.user}`))
    if (turn.reply.length > 0) node.append(line('reply', turn.reply))
    for (const card of turn.cards) node.append(cardNode(card))
    return node
  }

  function renderLog(): void {
    const follow = nearBottom(log)
    const turns = transcript.turns()
    log.replaceChildren(...(turns.length === 0 ? [line('empty', '還沒有對話')] : turns.map(turnNode)))
    if (follow) log.scrollTop = log.scrollHeight
  }

  function setLogOpen(open: boolean): void {
    logOpen = open
    log.hidden = !open
    toggle.textContent = open ? '收起' : '紀錄'
    if (open) {
      renderLog()
      log.scrollTop = log.scrollHeight
    } else {
      // 紀錄收起後游標下面可能是透明區，先交還穿透，移到角色上會再收回。
      void window.hermes.setPassthrough(true)
    }
    showBubble()
  }

  toggle.addEventListener('click', () => setLogOpen(!logOpen))
  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape' && logOpen) setLogOpen(false)
  })
  setLogOpen(false)

  return {
    renderText,
    render() {
      renderBubble()
      if (logOpen) renderLog()
    },
    setBubbleHidden(hidden) {
      bubbleHidden = hidden
      showBubble()
    }
  }
}
