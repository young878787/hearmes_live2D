/**
 * Renderer 進入點：把 Main 的事件接到 DOM，並掛上 Live2D 舞台。
 *
 * 互動（總體計畫 §2.3）：
 * - **alpha 命中測試**：游標在透明處 → `setPassthrough(true)`，滑鼠事件穿透到下方的視窗；
 * - **拖曳**：按住角色拖曳移動視窗（Main 移視窗，Renderer 只報相對量）；
 * - **滾輪縮放**：在角色上滾輪調整模型縮放；
 * - **摸頭**：按在包圍盒上方摸頭區 → 切 `happy` cue；
 * - **右鍵選單**：請 Main 彈出原生選單（模式切換、顯示／隱藏、結束）。
 *
 * S6b 會再接管泡泡打字速度與嘴型（RMS）。
 */

import { MODE_LABELS } from '@shared/constants'
import type { AppMode, CueId, RunState } from '@shared/types'
import { createLive2dStage } from '../live2d/stage'
import { MAX_SCALE, MIN_SCALE } from '../live2d/types'
import { installScreenCapture } from './screenshot'
import './styles.css'

const STATE_LABELS: Record<RunState, string> = {
  idle: '待命',
  running: '回應中',
  stopping: '停止中',
  error: '錯誤'
}

/** 滾輪一格調整的縮放量。 */
const SCALE_STEP = 0.1

/** 命中測試的節流（毫秒）：滑鼠移動比舞台取樣快，不需要每事件都問。 */
const HIT_TEST_INTERVAL_MS = 33

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`缺少 #${id}`)
  return node as T
}

const stageHost = element<HTMLDivElement>('stage')
const bubble = element<HTMLDivElement>('bubble')
const cards = element<HTMLDivElement>('cards')
const status = element<HTMLDivElement>('status')

const stage = createLive2dStage()

// `local_capture_screen`：Main 沒有截圖 API，由這邊用 getDisplayMedia 擷取一幀回傳。
installScreenCapture()

let mode: AppMode = 'full'
let runState: RunState = 'idle'
let scale = 1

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
  stageHost.dataset.mode = next
  // 靜音待機：不出聲（嘴巴歸零），但模型動畫照跑。
  stage.setEnabled(next !== 'muted')
  renderStatus()
})

window.hermes.on('app:state', (next) => {
  runState = next
  stageHost.dataset.state = next
  renderStatus()
})

window.hermes.on('app:cue', (cue: CueId) => {
  stageHost.dataset.cue = cue
  stage.setCue(cue)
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
  stageHost.dataset.mode = next
  stage.setEnabled(next !== 'muted')
  renderStatus()
})

// ── 舞台啟動 ─────────────────────────────────────────────

// 一開始先讓整塊視窗穿透，等命中測試偵測到游標在角色上再收回來。
void window.hermes.setPassthrough(true)

void (async () => {
  try {
    const assets = await window.hermes.getLive2dAssets()
    await stage.mount(stageHost, assets)
  } catch (error) {
    // 模型載入失敗：狀態列顯示錯誤，泡泡與卡片照常運作（不能整支掛掉）。
    status.textContent = `角色載入失敗：${error instanceof Error ? error.message : String(error)}`
    status.hidden = false
  }
})()

// ── 滑鼠互動 ─────────────────────────────────────────────

let lastHitTest = 0
let dragging = false
let lastPointer: { x: number; y: number } | null = null

/** 游標相對座標（CSS 像素，相對於舞台宿主）。 */
function localPoint(event: PointerEvent | WheelEvent): { x: number; y: number } {
  const rect = stageHost.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

stageHost.addEventListener('pointermove', (event) => {
  const point = localPoint(event)

  if (dragging && lastPointer) {
    void window.hermes.drag(point.x - lastPointer.x, point.y - lastPointer.y)
    lastPointer = point
    return
  }

  const now = performance.now()
  if (now - lastHitTest < HIT_TEST_INTERVAL_MS) return
  lastHitTest = now
  void window.hermes.setPassthrough(stage.hitTest(point.x, point.y) === 'none')
})

stageHost.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  const point = localPoint(event)
  const target = stage.hitTest(point.x, point.y)
  if (target === 'none') return

  if (target === 'head') {
    // 摸頭反應：切開心的 cue（表情＋動作由 motions.json 決定）。
    stage.setCue('happy')
    return
  }

  dragging = true
  lastPointer = point
  stageHost.setPointerCapture(event.pointerId)
})

function endDrag(event: PointerEvent): void {
  if (!dragging) return
  dragging = false
  lastPointer = null
  if (stageHost.hasPointerCapture(event.pointerId)) stageHost.releasePointerCapture(event.pointerId)
}

stageHost.addEventListener('pointerup', endDrag)
stageHost.addEventListener('pointercancel', endDrag)

stageHost.addEventListener(
  'wheel',
  (event) => {
    if (stage.hitTest(localPoint(event).x, localPoint(event).y) === 'none') return
    event.preventDefault()
    scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale + (event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP)))
    stage.setScale(scale)
  },
  { passive: false }
)

stageHost.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if (stage.hitTest(localPoint(event).x, localPoint(event).y) === 'none') return
  void window.hermes.showMenu()
})