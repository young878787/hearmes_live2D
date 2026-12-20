/**
 * 語音管線（計畫 §1.4、§1.7）：
 *
 * ```text
 * Hermes message.delta（中文口語軌）
 *   → 雙軌切分（卡片進 Renderer）
 *   → 中文斷句器 → 句子 seq=n
 *   → 前處理 → 翻譯（中→日＋標籤）→ 標籤校正
 *   → irodori-tts 合成 → 播放佇列（依 seq 排序）
 *   → chat:sentence 送 Renderer（泡泡打字＋嘴型由它負責）
 * ```
 *
 * 失敗退回（§1.4）：翻譯或 TTS 失敗、逾時時這句**不出聲**，但送一筆 `wav: null` 的
 * `chat:sentence`，泡泡照樣顯示，然後跳下一句。佇列因此不會被失敗的句子卡住。
 * TTS 只要逾時一次，這一輪後面的句子就都不再合成：逐句等下去，泡泡會一句比一句晚。
 *
 * 這個檔案只做「管線」：所有副作用都從注入的 `sink`（Hub）與 client 出去，
 * 不直接 import electron，所以可以離線單元測試。
 */

import { FIRST_AUDIO_BUDGET_MS, FILLER_COOLDOWN_MS, FILLER_IDLE_MS, PREWARM_IDLE_MS } from '@shared/constants'
import type { PlaybackFailureReport, PlaybackStartReport, RendererEventMap, RendererEventName, SentencePayload } from '@shared/ipc'
import type { Logger } from '@shared/log'
import type { AppMode, LatencyStamps, RunState, VisualCard } from '@shared/types'
import { EpochGate } from '../epoch'
import { emotionToCue } from '../hermes/emotion'
import { splitDualTrack } from '../hermes/dual-track'
import { HermesError, type RunsClient } from '../hermes/client'
import {
  applyCarry,
  carryFrom,
  completeTool,
  startTool,
  type Carry,
  type InputSource,
  type TurnProgress
} from '../hermes/continuation'
import type { RunTerminalEvent, RunsEvent } from '../hermes/events'
import type { SessionManager } from '../hermes/session'
import { TtsError, type TtsClient } from '../tts/client'
import type { Translator } from './translator'
import { preprocessZh } from './preprocess'
import { createSegmenter, type Segment, type Segmenter } from './segment'
import type { FillerLibrary } from './filler'
import { createPlaybackQueue, type PlaybackQueue } from './queue'

/** Hub 需要實作的兩件事；這樣 voice 目錄不必 import electron。 */
export interface SpeechSink {
  send<K extends RendererEventName>(event: K, payload: RendererEventMap[K]): void
  setRunState(state: RunState): void
}

export interface SpeechPipelineOptions {
  hermes: RunsClient
  /** 對話 session：每輪都帶同一個 id，Hermes 才記得上一句（ADR 0011）。 */
  session: SessionManager
  /** `null` ＝ 沒設 `TRANSLATE_*`：語音軌停用，中文直接進泡泡。 */
  translate: Translator | null
  /** `null` ＝ TTS 不可用（等同語音軌停用）。 */
  tts: TtsClient | null
  /** 目前的顯示模式；決定要不要跑語音管線、要不要播過場音。 */
  mode: () => AppMode
  sink: SpeechSink
  log: Logger
  /** 打斷原因（`logs/voice/`）。 */
  voiceLog: Logger
  /** 播放失敗與卡住（`logs/playback/`）。 */
  playbackLog: Logger
  /** 過場音；不給就沒有過場音。 */
  fillers?: FillerLibrary
  /** 注入時鐘（測試用）。 */
  now?: () => number
}

export interface SpeechPipeline {
  /**
   * 送出一輪文字，並把事件串流接到 Renderer。回傳時該輪已結束（或失敗）。
   * 語音輸入會併上「還沒出聲就被接話」的前段（`hermes/continuation.ts`）。
   */
  sendText(text: string, source?: InputSource): Promise<void>
  /** 使用者按停止：立刻停聲；run 還在跑就進 `stopping`、請遠端停，等 `run.cancelled` 收尾。 */
  stop(): Promise<void>
  /** Barge-in（§2.2）：epoch+1、清播放、abort TTS、請遠端停、切 `listening`。 */
  interrupt(): void
  /** Renderer 回報開始播放（§1.7 的 `playedMs`）。 */
  reportPlayback(report: PlaybackStartReport): void
  /** Renderer 回報播放失敗或卡住。 */
  reportPlaybackFailure(report: PlaybackFailureReport): void
  /** 回答 Hermes 的 `approval.request`；回傳 false 表示這筆已經處理過或不存在。 */
  resolveApproval(id: string, approved: boolean): boolean
  /** 關掉計時器與在途請求。 */
  dispose(): void
}

/** 一輪進行中的狀態。 */
interface ActiveRun {
  epoch: number
  /** 這輪開始的 wall clock；§1.7 的所有時間戳都是相對這個值的偏移。 */
  startedAt: number
  segmenter: Segmenter
  /** 下一句的 seq。 */
  seq: number
  /** 雙軌切分還沒處理完的尾巴。 */
  pending: string
  /** 已翻譯的前文（翻譯時帶進 user 訊息）。 */
  history: Array<{ zh: string; ja: string }>
  /** §1.7 時間戳，key 是 seq。 */
  stamps: Map<number, LatencyStamps>
  /** Hermes 首字抵達的偏移（毫秒）；還沒收到時是 null。 */
  firstDeltaMs: number | null
  /** 過場音計時器。 */
  fillerTimer: ReturnType<typeof setTimeout> | null
  /** 這輪是否已經斷出句子（有文字要講了就不再有過場音）。 */
  spoke: boolean
  controller: AbortController
  /** 合成中（含排隊）的句子，key 是 seq；前面有一句逾時就中止後面的。 */
  synths: Map<number, AbortController>
  /** 這輪有一句 TTS 逾時：後面的句子不再合成，直接顯示泡泡。 */
  ttsTimedOut: boolean
  /** 處理中與處理完的句子；全部結束才回到 `idle`。 */
  tasks: Array<Promise<void>>
  /** 使用者按了停止：這輪之後不再出聲、不再送文字。 */
  stopped: boolean
  /** Hermes 事件串流已經結束。 */
  done: boolean
  /** 這輪的 run id；`POST /v1/runs` 回應前是 `null`。 */
  runId: string | null
  /** 已經請遠端停過（只請一次）。 */
  stopRequested: boolean
  /** 講到哪、聽到哪；被切斷時用來決定下一輪要帶什麼。 */
  progress: TurnProgress
}

/** 待回答的 Hermes 核准要求。 */
interface PendingApproval {
  runId: string
  requestId: string
  executionGeneration: number | null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把事件定成確切型別。`RunsEvent` 裡有一個 `OtherRunsEvent`（`type: string`）當未知事件的
 * 逃生門，switch 因此無法定型；`case` 已經比過 `type`，這個函式只是說服型別系統，
 * 執行期什麼都不做。
 */
function known<T extends RunsEvent['type']>(event: RunsEvent): Extract<RunsEvent, { type: T }> {
  return event as Extract<RunsEvent, { type: T }>
}

/** 只有 `full`（語音＋角色）與 `voice`（僅語音）需要出聲。 */
function wantsVoice(mode: AppMode): boolean {
  return mode === 'full' || mode === 'voice'
}

export function createSpeechPipeline(options: SpeechPipelineOptions): SpeechPipeline {
  const { hermes, session, translate, tts, mode, sink, log, voiceLog, playbackLog } = options
  const now = options.now ?? (() => Date.now())

  const gate = new EpochGate()
  const queue: PlaybackQueue = createPlaybackQueue()
  const fillers = options.fillers
  const approvals = new Map<string, PendingApproval>()

  /** 最近一輪；`stop()`／`reportPlayback()` 要在 run 結束後還查得到時間戳。 */
  let current: ActiveRun | null = null
  /** 上次用到 TTS 的時間；閒置太久就重新預熱（§1.7 手段 4）。啟動時的預熱在 `index.ts`。 */
  let lastTtsAt = now()
  /** 過場音冷卻到什麼時候；跨輪共用，播過一條後要安靜 FILLER_COOLDOWN_MS 才能再播。 */
  let fillerReadyAt = 0
  /** 上一輪被切斷時留給下一輪的東西；只用一次。 */
  let carry: Carry | null = null

  function voiceEnabled(): boolean {
    return translate !== null && tts !== null && wantsVoice(mode())
  }

  // ── 過場音 ───────────────────────────────────────────────

  function clearFillerTimer(active: ActiveRun): void {
    if (active.fillerTimer !== null) {
      clearTimeout(active.fillerTimer)
      active.fillerTimer = null
    }
  }

  /** 至少安靜 FILLER_IDLE_MS；還在冷卻就等到冷卻結束。 */
  function armFillerTimer(active: ActiveRun): void {
    if (fillers === undefined || active.spoke) return
    clearFillerTimer(active)
    active.fillerTimer = setTimeout(() => {
      void playFiller(active)
    }, Math.max(FILLER_IDLE_MS, fillerReadyAt - now()))
    // 不要為了過場音吊住 event loop。
    active.fillerTimer.unref?.()
  }

  async function playFiller(active: ActiveRun): Promise<void> {
    if (!gate.isCurrent(active.epoch) || active.spoke) return
    // 只有要出聲的模式才播；而且過場音要等檔案讀完（第一次用到時才讀）。
    if (!wantsVoice(mode()) || !voiceEnabled()) return
    try {
      await fillers?.load()
      if (!gate.isCurrent(active.epoch) || active.spoke) return
      const track = fillers?.pick()
      if (track === null || track === undefined) return
      log.info('播放過場音', { epoch: active.epoch, name: track.name })
      sink.send('chat:filler', { wav: track.wav, durationMs: track.durationMs })
      fillerReadyAt = now() + track.durationMs + FILLER_COOLDOWN_MS
    } catch (error) {
      log.warn('過場音失敗', { message: errorMessage(error) })
    }
    // 這條播完還是沒有文字：等冷卻結束才考慮下一條，避免長工具時一直重複。
    armFillerTimer(active)
  }

  // ── §1.7 時間戳 ──────────────────────────────────────────

  /** 只有第一句會廣播給 Renderer（R7 量的是首音）；其餘只記 log。 */
  function publishStamps(stamps: LatencyStamps): void {
    if (stamps.seq !== 0) return
    sink.send('app:latency', stamps)
  }

  function reportPlayback(report: PlaybackStartReport): void {
    const active = current
    if (active === null || report.epoch !== active.epoch) return
    const line = active.progress.lines.find((item) => item.seq === report.seq)
    if (line !== undefined) line.startedAtMs ??= report.startedAtMs
    const stamps = active.stamps.get(report.seq)
    // 同一句只認第一次回報；重送忽略。
    if (stamps === undefined || stamps.playedMs !== undefined) return

    stamps.playedMs = report.startedAtMs - active.startedAt
    const over = stamps.playedMs > FIRST_AUDIO_BUDGET_MS
    log.info('第一句開始播放', {
      epoch: active.epoch,
      seq: report.seq,
      firstDeltaMs: stamps.firstDeltaMs,
      firstSentenceMs: stamps.firstSentenceMs,
      translatedMs: stamps.translatedMs,
      synthesizedMs: stamps.synthesizedMs,
      playedMs: stamps.playedMs,
      queueMs: report.queueMs,
      budgetMs: FIRST_AUDIO_BUDGET_MS
    })
    // 超過門檻不放寬（§1.7）：只記錄，由使用者決定要改哪裡。
    if (over) log.warn('首音延遲超過門檻', { playedMs: stamps.playedMs, budgetMs: FIRST_AUDIO_BUDGET_MS })
    sink.send('app:latency', stamps)
  }

  function reportPlaybackFailure({ epoch, seq, kind, message }: PlaybackFailureReport): void {
    playbackLog.warn(kind === 'stall' ? '播放卡住，跳下一句' : '播放失敗，跳下一句', { epoch, seq, message })
    if (kind !== 'error' || current === null || epoch !== current.epoch) return
    // 這句不會有聲音：不能等它播完，也不能算聽到。
    const { progress } = current
    progress.lines = progress.lines.filter((line) => line.seq !== seq)
  }

  // ── 句子處理 ─────────────────────────────────────────────

  function emitSentence(active: ActiveRun, seq: number, payload: Omit<SentencePayload, 'epoch' | 'seq'>): void {
    if (!gate.isCurrent(active.epoch) || active.stopped) return
    for (const ready of queue.push({ epoch: active.epoch, seq, ...payload })) {
      sink.send('chat:sentence', ready)
      const { lines } = active.progress
      if (ready.wav !== null) {
        lines.push({ seq: ready.seq, text: ready.text, durationMs: ready.durationMs, startedAtMs: null })
      } else if (lines.length === 0) {
        // 前面沒有排隊中的語音，Renderer 收到就顯示。
        active.progress.shown = true
      }
    }
  }

  /** 這輪已經有 TTS 逾時：這句不合成，直接顯示泡泡。 */
  function emitMuted(active: ActiveRun, seq: number, text: string): void {
    emitSentence(active, seq, { text, wav: null, durationMs: 0, fallback: true, reason: '這一輪 TTS 已逾時，不再合成' })
  }

  /** 有一句 TTS 逾時：這輪後面的句子不再合成，合成中與排隊中的也中止。已經合成好的照播。 */
  function muteAfterTimeout(active: ActiveRun, seq: number): void {
    if (!active.ttsTimedOut) log.warn('TTS 逾時，這一輪後面的句子只顯示泡泡', { epoch: active.epoch, seq })
    active.ttsTimedOut = true
    // Map 的順序就是排隊順序。排在這句之後的也要中止，就算 seq 較小：翻譯完成的順序可能是亂的，
    // 留著它們會讓泡泡再多等好幾輪逾時。
    let queuedLater = false
    for (const [other, synth] of active.synths) {
      if (other === seq) queuedLater = true
      else if (queuedLater || other > seq) synth.abort()
    }
  }

  /** 一句從斷句到送出語音的完整流程；任何失敗都退回「只顯示泡泡」。 */
  async function processSegment(active: ActiveRun, segment: Segment): Promise<void> {
    const seq = active.seq
    active.seq += 1
    const stamps: LatencyStamps = { epoch: active.epoch, seq }
    active.stamps.set(seq, stamps)
    if (active.firstDeltaMs !== null && seq === 0) stamps.firstDeltaMs = active.firstDeltaMs
    stamps.firstSentenceMs = now() - active.startedAt
    publishStamps(stamps)

    // 只剩標點或空白的句子：不送翻譯，泡泡照樣顯示。
    const pre = preprocessZh(segment.text)
    if (pre.skippable || translate === null || tts === null) {
      emitSentence(active, seq, { text: segment.text, wav: null, durationMs: 0, fallback: false })
      return
    }
    if (active.ttsTimedOut) {
      emitMuted(active, seq, segment.text)
      return
    }

    try {
      const result = await translate.translate(
        pre.text,
        { emotion: pre.emotion, previous: active.history },
        active.controller.signal
      )
      if (!gate.isCurrent(active.epoch) || active.stopped) return
      stamps.translatedMs = now() - active.startedAt
      active.history.push({ zh: pre.text, ja: result.ja })

      const cue = emotionToCue(result.emotion)
      if (cue !== null) sink.send('app:cue', cue)
      publishStamps(stamps)

      // 翻譯的期間可能有別句逾時。
      if (active.ttsTimedOut) {
        emitMuted(active, seq, segment.text)
        return
      }
      const synth = new AbortController()
      active.synths.set(seq, synth)
      try {
        const speech = await tts.synthesize({
          text: result.ja,
          epoch: active.epoch,
          seq,
          signal: AbortSignal.any([active.controller.signal, synth.signal])
        })
        if (!gate.isCurrent(active.epoch)) return
        lastTtsAt = now()
        stamps.synthesizedMs = now() - active.startedAt
        publishStamps(stamps)
        emitSentence(active, seq, {
          text: segment.text,
          wav: speech.wav,
          durationMs: speech.durationMs,
          fallback: false
        })
      } catch (error) {
        // 被前面逾時的那句中止的，不是自己失敗。
        if (synth.signal.aborted) {
          emitMuted(active, seq, segment.text)
          return
        }
        if (error instanceof TtsError && error.kind === 'timeout') muteAfterTimeout(active, seq)
        // TTS 失敗：這句不出聲，泡泡照樣顯示（§1.4 失敗退回）。
        log.warn('TTS 失敗，這句只顯示泡泡', {
          epoch: active.epoch,
          seq,
          message: error instanceof HermesError ? error.message : errorMessage(error)
        })
        emitSentence(active, seq, {
          text: segment.text,
          wav: null,
          durationMs: 0,
          fallback: true,
          reason: errorMessage(error)
        })
      } finally {
        active.synths.delete(seq)
      }
    } catch (error) {
      if (!gate.isCurrent(active.epoch)) return
      log.warn('翻譯失敗，這句只顯示泡泡', { epoch: active.epoch, seq, message: errorMessage(error) })
      emitSentence(active, seq, {
        text: segment.text,
        wav: null,
        durationMs: 0,
        fallback: true,
        reason: errorMessage(error)
      })
    }
  }

  function queueSegment(active: ActiveRun, segment: Segment): void {
    // 斷出句子就停過場音：正式語音再一兩秒就到，這時再排過場音只會擋在它前面。
    active.spoke = true
    clearFillerTimer(active)
    active.tasks.push(processSegment(active, segment))
  }

  function sendCards(active: ActiveRun, cards: VisualCard[]): void {
    for (const card of cards) sink.send('chat:card', card)
    if (cards.length > 0) active.progress.shown = true
  }

  // ── Hermes 事件 ──────────────────────────────────────────

  function handleSpoken(active: ActiveRun, text: string): void {
    if (text.length === 0 || active.stopped) return
    // 沒有語音管線（沒設 TRANSLATE_*、或模式是僅角色／靜音）：中文直接進泡泡。
    if (!voiceEnabled()) {
      sink.send('chat:delta', { epoch: active.epoch, seq: 0, text })
      if (text.trim().length > 0) active.progress.shown = true
      return
    }
    for (const segment of active.segmenter.push(text)) queueSegment(active, segment)
  }

  async function handleEvent(active: ActiveRun, raw: RunsEvent): Promise<void> {
    switch (raw.type) {
      case 'message.delta': {
        const event = known<'message.delta'>(raw)
        if (active.firstDeltaMs === null) active.firstDeltaMs = now() - active.startedAt
        const split = splitDualTrack(active.pending + event.text)
        active.pending = split.pending
        sendCards(active, split.cards)
        handleSpoken(active, split.spoken)
        return
      }
      case 'message.interim': {
        const event = known<'message.interim'>(raw)
        // alreadyStreamed 表示同一份文字也用 message.delta 送過了，不要顯示兩次。
        if (event.alreadyStreamed) return
        const split = splitDualTrack(active.pending + event.text)
        active.pending = split.pending
        sendCards(active, split.cards)
        handleSpoken(active, split.spoken)
        return
      }
      case 'tool.started': {
        const event = known<'tool.started'>(raw)
        log.info('工具開始', { epoch: active.epoch, tool: event.tool })
        startTool(active.progress.tools, event)
        // 工具可能跑很久：還沒湊成一句的字先講出來。
        for (const segment of active.segmenter.flush()) {
          queueSegment(active, { ...segment, text: `${segment.text}\n` })
        }
        sink.send('app:cue', 'focus')
        return
      }
      case 'tool.completed': {
        const event = known<'tool.completed'>(raw)
        log.info('工具結束', { epoch: active.epoch, tool: event.tool, error: event.error })
        completeTool(active.progress.tools, event)
        return
      }
      case 'approval.request': {
        const event = known<'approval.request'>(raw)
        if (event.requestId === null) {
          log.warn('Hermes 核准要求沒有 request_id／prompt_id，忽略', { epoch: active.epoch })
          return
        }
        approvals.set(event.requestId, {
          runId: active.runId ?? '',
          requestId: event.requestId,
          executionGeneration: event.executionGeneration
        })
        sink.send('app:approval', {
          id: event.requestId,
          source: 'hermes',
          title: event.title,
          detail: event.detail
        })
        return
      }
      case 'run.completed': {
        // 終止事件共用 `RunTerminalEvent`（`type` 是四個字面的聯集），Extract 定不出來，直接標型別。
        const event = raw as RunTerminalEvent
        sink.setRunState('idle')
        log.info('run 完成', { epoch: active.epoch, runId: active.runId, partial: event.partial })
        return
      }
      case 'run.failed': {
        const event = raw as RunTerminalEvent
        sink.setRunState('error')
        sink.send('app:error', { message: event.error ?? 'Hermes run 失敗' })
        log.error('run 失敗', { epoch: active.epoch, runId: active.runId, error: event.error })
        return
      }
      case 'run.cancelled':
      case 'run.interrupted': {
        sink.setRunState('idle')
        log.info('run 已停止', { epoch: active.epoch, runId: active.runId, type: raw.type })
        return
      }
      default:
        return
    }
  }

  // ── 一輪的生命週期 ───────────────────────────────────────

  function teardown(active: ActiveRun): void {
    clearFillerTimer(active)
    approvals.clear()
  }

  /** 請遠端停止這一輪；還沒拿到 run id 就等 `onStarted` 再呼叫一次。 */
  async function requestStop(active: ActiveRun): Promise<void> {
    if (active.done || active.stopRequested || active.runId === null) return
    active.stopRequested = true
    try {
      await hermes.stop(active.runId)
    } catch (error) {
      log.warn('請遠端停止失敗', { epoch: active.epoch, message: errorMessage(error) })
    }
  }

  /** 把在途的請求全部作廢（打斷、開新輪、stop 都用它）。 */
  function abortActive(active: ActiveRun | null): void {
    if (active === null) return
    active.controller.abort()
    tts?.abortAll()
    teardown(active)
  }

  /** 一輪結束或被切斷：留下要帶給下一輪的東西。 */
  function retire(active: ActiveRun, reason: string): void {
    carry = carryFrom(active.progress, now())
    current = null
    // 按過停止鈕的在 stop() 記過了。
    if (carry !== null && !active.stopped) logCut(active, reason)
  }

  function logCut({ epoch, progress }: ActiveRun, reason: string): void {
    voiceLog.info('回覆被打斷', {
      reason,
      epoch,
      heard: progress.lines.filter((line) => line.startedAtMs !== null).length,
      sentences: progress.lines.length
    })
  }

  /** 把上一輪作廢：清掉在途請求、播放佇列與泡泡，並告訴 Renderer 這是新的一輪。 */
  function cancelCurrent(nextEpoch: number): void {
    const active = current
    if (active === null) return
    retire(active, '新的一輪')
    abortActive(active)
    void requestStop(active)
    queue.clear()
    sink.send('chat:clear', { epoch: nextEpoch })
  }

  async function sendText(input: string, source: InputSource = 'text'): Promise<void> {
    // 先讓 epoch 進位，上一輪的封包立刻失效，再清它的資源。
    const epoch = gate.beginTurn()
    cancelCurrent(epoch)

    const { id: sessionId, renewed } = session.acquire()
    // 換了 session 就沒有那段歷史，說明會對不上。
    const { text, tools, heard, instructions } = applyCarry(input, source, renewed ? null : carry)
    carry = null

    const active: ActiveRun = {
      epoch,
      startedAt: now(),
      segmenter: createSegmenter(),
      seq: 0,
      pending: '',
      history: [],
      stamps: new Map(),
      firstDeltaMs: null,
      fillerTimer: null,
      spoke: false,
      controller: new AbortController(),
      synths: new Map(),
      ttsTimedOut: false,
      tasks: [],
      stopped: false,
      done: false,
      runId: null,
      stopRequested: false,
      progress: { text, source, tools, lines: [], shown: false, settled: false, stoppedAtMs: null, heard }
    }
    current = active
    // 排在 chat:clear 之後：Renderer 先收掉上一輪，再開這一輪的泡泡與紀錄。
    sink.send('chat:user', { epoch, text })
    sink.setRunState('running')
    // 排在 cancelCurrent 之後：它會 abortAll，先預熱會立刻被中止。
    if (voiceEnabled() && now() - lastTtsAt > PREWARM_IDLE_MS) {
      lastTtsAt = now()
      void tts?.warmup()
    }
    armFillerTimer(active)
    log.info('開始一輪', {
      epoch,
      source,
      chars: text.length,
      mergedChars: text.length - input.length,
      heardSentences: heard?.length ?? null
    })

    try {
      const run = hermes.run(text, {
        sessionId,
        instructions,
        signal: active.controller.signal,
        onStarted: (runId) => {
          active.runId = runId
          // 等回應的期間就被打斷或按了停止。
          if (!gate.isCurrent(epoch) || active.stopped) void requestStop(active)
        }
      })
      for await (const event of run) {
        if (!gate.isCurrent(epoch)) break
        await handleEvent(active, event)
      }
      // 串流結束：斷句器裡剩下的字也是要講的句子。
      for (const segment of active.segmenter.flush()) queueSegment(active, segment)
    } catch (error) {
      if (!gate.isCurrent(epoch)) return
      const message = errorMessage(error)
      log.error('Hermes 串流中斷', { epoch, message })
      sink.send('app:error', { message })
      sink.setRunState('error')
    } finally {
      active.done = true
      session.touch()
      clearFillerTimer(active)
    }
    // 等所有句子送出去才回 idle，否則晚到的情緒 cue 會把它蓋掉。
    await Promise.all(active.tasks)
    active.progress.settled = true
    if (gate.isCurrent(epoch)) sink.send('app:cue', 'idle')
  }

  async function stop(): Promise<void> {
    const active = current
    if (active === null) return
    // 先讓這一輪安靜下來：停掉合成、清佇列，Renderer 收到 chat:clear 就停播。
    active.stopped = true
    active.progress.stoppedAtMs ??= now()
    logCut(active, '停止鈕')
    clearFillerTimer(active)
    tts?.abortAll()
    queue.clear()
    sink.send('chat:clear', { epoch: active.epoch })
    // run 早就結束、只是語音還在播：停聲就好，進 stopping 會等不到收尾事件。
    if (active.done) {
      sink.send('app:cue', 'idle')
      return
    }
    sink.setRunState('stopping')
    await requestStop(active)
  }

  function interrupt(): void {
    const active = current
    if (active === null) return
    const epoch = gate.interrupt()
    abortActive(active)
    queue.clear()
    retire(active, '開口')
    // 這一輪的串流不會再處理終止事件，狀態要在這裡收掉。
    sink.setRunState('idle')
    sink.send('chat:clear', { epoch })
    sink.send('app:cue', 'listening')
    void requestStop(active)
  }

  function resolveApproval(id: string, approved: boolean): boolean {
    const pending = approvals.get(id)
    if (pending === undefined) return false
    approvals.delete(id)
    const choice = approved ? 'once' : 'deny'
    const { executionGeneration } = pending
    void hermes
      .approve(pending.runId, pending.requestId, choice, executionGeneration === null ? {} : { executionGeneration })
      .catch((error: unknown) => {
        log.warn('回答 Hermes 核准失敗', { id, message: errorMessage(error) })
      })
    return true
  }

  function dispose(): void {
    abortActive(current)
    current = null
    queue.clear()
  }

  return { sendText, stop, interrupt, reportPlayback, reportPlaybackFailure, resolveApproval, dispose }
}
