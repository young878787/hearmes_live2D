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
 * 輸入框與停止按鈕在 [`panel.ts`](./panel.ts)，確認氣泡在 [`approval.ts`](./approval.ts)，
 * 泡泡與對話紀錄在 [`chat-view.ts`](./chat-view.ts)（資料在 [`transcript.ts`](./transcript.ts)）。
 *
 * S4／S5 再接管的部分：
 * - **收音**：`getUserMedia` → AudioWorklet 切塊 → IPC → Main → utility process（VAD＋ASR＋Smart Turn）；
 * - **邊講邊出字**：`app:asr` 的整輪文字顯示在輸入框，講完（`final`）也留著看。
 *
 * S6b 再接管的部分（計畫 §1.4、§1.7）：
 * - **語音播放**：`chat:sentence` 的 wav 進播放佇列（絕不疊聲）、`chat:filler` 只出聲、
 *   `chat:clear` 打斷就停聲清空（泡泡留下已經打出的字）；
 * - **嘴型**：播放中的 RMS 驅動 `stage.setMouth()`；
 * - **泡泡同步**：有音訊的句子從「開始播放」那一刻起打字，速度＝中文字數 ÷ 音訊長度，
 *   一句句累加在本輪泡泡裡；沒有音訊（翻譯／TTS 失敗退回）就整句顯示，但要排在前一句播完之後。
 */

import { MODE_LABELS } from '@shared/constants'
import type { McpStatus, PlaybackStartReport, SentencePayload } from '@shared/ipc'
import type { AppMode, CueId, RunState } from '@shared/types'
import { readPcmChunk } from '@shared/utility-protocol'
import { createAudioCapture } from '../audio/capture'
import { BubbleTyper, createSpeechPlayer, type PlaybackStartInfo } from '../audio/playback'
import { createLive2dStage } from '../live2d/stage'
import { MAX_SCALE, MIN_SCALE } from '../live2d/types'
import { installApprovalBubbles } from './approval'
import { installChatView } from './chat-view'
import { installInputPanel } from './panel'
import { installScreenCapture } from './screenshot'
import { Transcript } from './transcript'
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
const status = element<HTMLDivElement>('status')

const stage = createLive2dStage()

// `local_capture_screen`：Main 沒有截圖 API，由這邊用 getDisplayMedia 擷取一幀回傳。
installScreenCapture()

let mode: AppMode = 'full'
let runState: RunState = 'idle'
let scale = 1

let mcp: McpStatus['status'] = 'up'

const panel = installInputPanel({ onError: showError })
installApprovalBubbles()

function renderStatus(): void {
  const base = `${MODE_LABELS[mode]}｜${STATE_LABELS[runState]}`
  status.textContent = mcp === 'up' ? base : `${base}｜MCP 未連線`
  status.hidden = false
}

function showError(message: string): void {
  status.textContent = message
  status.hidden = false
}

/** 只在記憶體、不存檔（使用者 2026-12-17 決定）。 */
const transcript = new Transcript()
const chat = installChatView(transcript)

/**
 * 有聲音的句子排進播放器後，到播放器變閒為止都算「還有語音沒播完」。
 * 這段期間到的無聲句子（翻譯／TTS 失敗）先暫存，否則會插隊顯示在還沒播的句子前面。
 * 過場音不算：它沒有泡泡，不必讓無聲句子等它。
 */
let speechPending = false
const deferred: SentencePayload[] = []

/** 把 seq 小於 `beforeSeq` 的暫存句子依序顯示（不給就全部）。 */
function flushDeferred(beforeSeq = Infinity): void {
  deferred.sort((a, b) => a.seq - b.seq)
  while (deferred.length > 0 && deferred[0].seq < beforeSeq) {
    const item = deferred.shift()
    if (item !== undefined) transcript.appendText(item.epoch, item.text)
  }
  chat.render()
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
const typer = new BubbleTyper({
  onRender(shown) {
    transcript.setTyped(shown)
    chat.renderText()
  }
})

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
    updateStopButton()
    // 過場音（text 為 null）只出聲：不顯示泡泡，也不算 §1.7 的首音（過場音另外記錄）。
    if (info.text !== null) {
      reportPlaybackStart(info)
      flushDeferred(info.seq)
      transcript.startSentence(info.epoch, info.text)
      chat.render()
      // 僅語音模式也照樣打字：泡泡藏起來，但紀錄要知道打到哪裡。
      typer.start(info.text, info.durationMs)
    }
  },
  onIdle() {
    speechPending = false
    flushDeferred()
    if (idlePending) applyCue('idle')
    updateStopButton()
  },
  // 嘴型：播放中的 RMS（已平滑、已夾限 0～1）直接餵給模型參數。
  onMouth: (shape) => stage.setMouth(shape.open, shape.form),
  onError: (error, { epoch, seq }) => {
    void window.hermes.reportPlaybackFailure({ epoch, seq, kind: 'error', message: error.message })
    // 單句失敗不中斷其他句：狀態列顯示原因，泡泡與後續語音照常。
    showError(`語音播放失敗：${error.message}`)
  },
  onStall: ({ epoch, seq }) => {
    void window.hermes.reportPlaybackFailure({ epoch, seq, kind: 'stall', message: '' })
  }
})

/** Main 送了 `idle`，但語音還沒播完：等播完再套，免得把情緒表情蓋掉。 */
let idlePending = false

function applyCue(cue: CueId): void {
  idlePending = false
  stageHost.dataset.cue = cue
  stage.setCue(cue)
}

/** 回應中或語音還在播，都要能按停止。 */
function updateStopButton(): void {
  panel.setBusy(runState === 'running' || runState === 'stopping' || player.busy)
}

/** 模式切換。僅語音模式要連泡泡一起關掉（計畫 §1.4）。 */
function applyMode(next: AppMode): void {
  const wasMuted = mode === 'muted'
  mode = next
  if (next === 'muted') applyCue('sleepy')
  else if (wasMuted) applyCue('idle')
  stageHost.dataset.mode = next
  // 靜音待機：不出聲（嘴巴歸零），但模型動畫照跑。
  stage.setEnabled(next !== 'muted')
  chat.setBubbleHidden(next === 'voice')
  renderStatus()
}

window.hermes.on('app:mode', applyMode)

window.hermes.on('app:state', (next) => {
  runState = next
  stageHost.dataset.state = next
  renderStatus()
  updateStopButton()
})

window.hermes.on('app:cue', (cue: CueId) => {
  // 靜音待機保持睡著。
  if (cue === 'idle' && mode === 'muted') return
  if (cue === 'idle' && player.busy) {
    idlePending = true
    return
  }
  applyCue(cue)
})

window.hermes.on('app:mcp', (payload) => {
  mcp = payload.status
  renderStatus()
})

window.hermes.on('chat:user', (payload) => {
  transcript.beginTurn(payload.epoch, payload.text)
  chat.render()
})

window.hermes.on('chat:delta', (payload) => {
  // 沒有語音管線（僅角色模式、或沒設 TRANSLATE_*）時 Main 直接串中文過來：收到就顯示。
  transcript.appendText(payload.epoch, payload.text)
  chat.render()
})

window.hermes.on('chat:sentence', (payload) => {
  if (payload.wav === null) {
    // 翻譯／TTS 失敗、逾時、或模式不需要語音：不出聲，泡泡整句顯示（§1.4 失敗退回）。
    deferred.push(payload)
    if (!speechPending) flushDeferred()
    return
  }
  speechPending = true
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
  // 打斷、停止或開新一輪：停打字、停聲、清佇列、嘴巴歸零，舊 epoch 之後一律丟棄。
  // 泡泡與紀錄留下已經打出來的字，排隊中還沒播的句子不記。
  epoch = payload.epoch
  typer.stop()
  transcript.interrupt()
  speechPending = false
  deferred.length = 0
  player.clear(payload.epoch)
  chat.render()
})

window.hermes.on('app:error', (payload) => {
  showError(`錯誤：${payload.message}`)
})

window.hermes.on('app:asr', (payload) => {
  // 邊講邊出字（R5）：整輪目前已知的文字顯示在輸入框，講完（final）也留著看。
  panel.showTranscript(payload.text, payload.final)
})

window.hermes.on('chat:card', (card) => {
  transcript.addCard(card)
  chat.render()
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
    showError(`角色載入失敗：${error instanceof Error ? error.message : String(error)}`)
  }
})()

// ── 收音（S4）──────────────────────────────────────────────

/**
 * Worklet 切好的 pcm 塊出口：經 preload 送給 Main，再由 Main 中繼到 utility process。
 *
 * 為什麼不直接把 MessagePort 交給 utility：MessagePort 過不了 `contextBridge`，
 * 所以走 IPC（音訊與控制同一條路徑，Main 看得見整條線）。`capture.ts` 只要求
 * `postMessage`，這裡給一個純函式物件就能接上，不用改收音那層的介面。
 */
const ipcPort = {
  postMessage(message: unknown): void {
    const data = message as { type?: unknown; samples?: unknown } | null
    if (data === null || data.type !== 'pcm') return
    const samples = readPcmChunk(data.samples)
    if (samples === null) return
    window.hermes.pushPcm(samples)
  }
}

const capture = createAudioCapture({ port: ipcPort })

void (async () => {
  try {
    // 先起 utility process（模型載入非同步、不等待），再開麥；順序顛倒會丟掉前幾百毫秒。
    await window.hermes.listen()
    await capture.start()
  } catch (error) {
    // 權限被拒、沒有麥克風、worklet 載不進去：其他功能照常，只有收音不能用。
    showError(`收音失敗：${error instanceof Error ? error.message : String(error)}`)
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
    applyCue('happy')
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