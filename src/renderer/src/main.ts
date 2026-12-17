/**
 * Renderer 進入點：把 Main 的事件接到 DOM。
 * S2 會在這裡掛 Live2D 舞台並接手 alpha 命中測試，S6b 會接管泡泡打字速度與嘴型。
 */

import { MODE_LABELS } from '@shared/constants'
import type { AppMode, CueId, RunState } from '@shared/types'
import './styles.css'

const STATE_LABELS: Record<RunState, string> = {
  idle: '待命',
  running: '回應中',
  stopping: '停止中',
  error: '錯誤'
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`缺少 #${id}`)
  return node as T
}

const stage = element<HTMLDivElement>('stage')
const bubble = element<HTMLDivElement>('bubble')
const cards = element<HTMLDivElement>('cards')
const status = element<HTMLDivElement>('status')

let mode: AppMode = 'full'
let runState: RunState = 'idle'

function renderStatus(): void {
  status.textContent = `${MODE_LABELS[mode]}｜${STATE_LABELS[runState]}`
  status.hidden = false
}

function showBubble(text: string): void {
  bubble.textContent = text
  bubble.hidden = text.length === 0
}

window.hermes.on('app:mode', (next) => {
  mode = next
  stage.dataset.mode = next
  renderStatus()
})

window.hermes.on('app:state', (next) => {
  runState = next
  stage.dataset.state = next
  renderStatus()
})

window.hermes.on('app:cue', (cue: CueId) => {
  stage.dataset.cue = cue
})

window.hermes.on('chat:delta', (payload) => showBubble(payload.text))
window.hermes.on('chat:clear', () => showBubble(''))

window.hermes.on('app:error', (payload) => {
  status.textContent = `錯誤：${payload.message}`
  status.hidden = false
})

window.hermes.on('chat:card', (card) => {
  const node = document.createElement('pre')
  node.className = 'card'
  node.dataset.kind = card.kind
  node.textContent = card.body
  cards.append(node)
})

void window.hermes.getMode().then((next) => {
  mode = next
  stage.dataset.mode = next
  renderStatus()
})
