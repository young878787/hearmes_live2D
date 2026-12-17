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
 * S6b 再接管的部分（計畫 §1.4、§1.7）：
 * - **語音播放**：`chat:sentence` 的 wav 進播放佇列（絕不疊聲）、`chat:filler` 只出聲、
 *   `chat:clear` 打斷就停聲清空；
 * - **嘴型**：播放中的 RMS 驅動 `stage.setMouth()`；
 * - **泡泡同步**：有音訊的句子從「開始播放」那一刻起打字，速度＝中文字數 ÷ 音訊長度；
 *   沒有音訊（翻譯／TTS 失敗退回）就整句顯示。
 */

import { MODE_LABELS } from '@shared/constants'
import type { PlaybackStartReport } from '@shared/ipc'
import type { AppMode, CueId, RunState } from '@shared/types'
import { BubbleTyper, createSpeechPlayer, type PlaybackStartInfo } from '../audio/playback'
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

// ── 語音播放＋嘴型＋泡泡同步（S6b）────────────────────────────────────

/**
 * 目前這輪的打斷編號。`chat:clear` 會帶來新的 epoch；過場音的 payload 沒有 epoch，
 * 用這個值補上（紅線 6：打斷後的舊 epoch 一律丟棄，播放佇列自己會丟）。
 */
let epoch = 0

/**
 * 泡泡打字機：從「這句開始播放」起算，速度＝中文字數 ÷ 音訊長度（計畫 §1.4）。
 * 不是收到 wav 就送，否則排隊的句子會提早打完、和語音對不上（H6）。
 */
const typer = new BubbleTyper({ onRender: showBubble })

/**
 * 回報「實際上聲」（§1.7 的 (e) 時間戳）。
 * preload 還沒掛上這個方法時就跳過：不能因為缺回報而讓整條播放中斷。
 */
function reportPlaybackStart(info: PlaybackStartInfo): void {
  const api = window.hermes as unknown as {
    reportPlaybackStart?: (report: PlaybackStartReport) => Promise<void>
  }
  if (!api.reportPlaybackStart) return
  void api.reportPlaybackStart.call(window.hermes, {
    epoch: info.epoch,
    seq: info.seq,
    startedAtMs: info.startedAtMs,
    queueMs: info.queueMs
  })
}

const player = createSpeechPlayer({
  onPlayStart(info) {
    // 過場音（text 為 null）只出聲：不顯示泡泡，也不算 §1.7 的首音（過場音另外記錄）。
    if (info.text !== null) {
      reportPlaybackStart(info)
      // 僅語音模式：照樣出聲，但完全不出泡泡。
      if (mode !== 'voice') typer.start(info.text, info.durationMs)
    }
  },
  // 嘴型：播放中的 RMS（已平滑、已夾限 0～1）直接餵給模型參數。
  onMouth: (shape) => stage.setMouth(shape.open, shape.form),
  onError: (error) => {
    // 單句失敗不中斷其他句：狀態列顯示原因，泡泡與後續語音照常。
    status.textContent = `語音播放失敗：${error.message}`
    status.hidden = false
  }
})

/** 模式切換。僅語音模式要連泡泡一起關掉（計畫 §1.4）。 */
function applyMode(next: AppMode): void {
  mode = next
  stageHost.dataset.mode = next
  // 靜音待機：不出聲（嘴巴歸零），但模型動畫照跑。
  stage.setEnabled(next !== 'muted')
  if (next === 'voice') {
    typer.stop()
    showBubble('')
  }
  renderStatus()
}

window.hermes.on('app:mode', applyMode)

window.hermes.on('app:state', (next) => {
  runState = next
  stageHost.dataset.state = next
  renderStatus()
})

window.hermes.on('app:cue', (cue: CueId) => {
  stageHost.dataset.cue = cue
  stage.setCue(cue)
})

window.hermes.on('chat:delta', (payload) => {
  // 沒有語音管線（僅角色模式、或沒設 TRANSLATE_*）時 Main 直接串中文過來：收到就顯示。
  if (mode === 'voice') return
  typer.stop()
  showBubble(payload.text)
})

window.hermes.on('chat:sentence', (payload) => {
  if (payload.wav === null) {
    // 翻譯／TTS 失敗、逾時、或模式不需要語音：不出聲，泡泡整句顯示（§1.4 失敗退回）。
    // 僅語音模式連泡泡也不顯示。
    if (mode !== 'voice') {
      typer.stop()
      showBubble(payload.text)
    }
    return
  }
  // 有 wav：泡泡等這句真的開始播放才打字（速度＝字數 ÷ 音訊長度）。
  player.enqueue({
    epoch: payload.epoch,
    seq: payload.seq,
    text: payload.text,
    wav: payload.wav,
    durationMs: payload.durationMs,
    // queueMs 的起點：Main 送出來到這裡的耗時也算進解碼＋排隊（§1.7 的 (e)）。
    receivedAtMs: Date.now()
  })
})

window.hermes.on('chat:filler', (payload) => {
  // 過場音：只出聲、不出泡泡，走同一條佇列所以不會和正式回覆疊在一起。
  player.enqueue({
    epoch,
    seq: -1,
    text: null,
    wav: payload.wav,
    durationMs: payload.durationMs,
    receivedAtMs: Date.now()
  })
})

window.hermes.on('chat:clear', (payload) => {
  // 打斷（Barge-in）：停打字、清空泡泡、停聲、清佇列、嘴巴歸零，舊 epoch 之後一律丟棄。
  epoch = payload.epoch
  typer.stop()
  showBubble('')
  player.clear(payload.epoch)
})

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

void window.hermes.getMode().then(applyMode)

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