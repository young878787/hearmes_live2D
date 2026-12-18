/**
 * Main 端的 utility process 中繼層（S4 收音＋VAD＋ASR、S5 Smart Turn）。
 *
 * 為什麼要有這一層：音訊的正路是
 *   Renderer（getUserMedia＋AudioWorklet）→ IPC → **Main** → utility process → 回 Main → Hub → Renderer。
 * MessagePort 過不了 `contextBridge`（紅線 1、2），所以不把端口直接交給 Renderer；
 * Main 當唯一中繼點，整條路徑都在 Main 的眼睛底下，除錯與權限判斷都只有一個地方要看。
 *
 * 這一層做三件事，而且只做這三件事：
 *   1. **起停子程序**：`utilityProcess.fork()` 指到 `out/main/utility.js`（electron-vite 的
 *      main 第二個 entry），掛 `error`／`exit`，掛掉就記 log 並清空，下次 `start()` 可重來。
 *   2. **轉送**：Renderer 的 pcm／控制訊息原樣轉給 utility；utility 的事件翻成 Hub 事件。
 *   3. **串輪次文字**：utility 一句一句交 `asr:final`，一輪可能有好幾句；這裡把同一輪的句子
 *      串成完整文字，等 `turn:complete` 才整輪送出（使用者 2026-12-17 確認「直接送給 Hermes」）。
 *
 * 模式規則（`muted` 靜音待機）：麥克風在四種模式都開著，但 `muted` 時**不送音訊、不認辨識文字、
 * 不送 Hermes**——待命就是不要回應。其他三種模式都收。執行期正在回應中（runState）不擋，
 * 那屬於「壓過角色說話」的場景，由 S7 的 Barge-in 正式處理。
 *
 * 這層不碰模型、不打網路、不解碼音訊：ONNX 推論只能在 utility process（紅線 3）。
 */

import { utilityProcess, type UtilityProcess } from 'electron'
import { MODELS_ROOT_ENV } from '@shared/constants'
import type { Logger } from '@shared/log'
import type { AppMode } from '@shared/types'
import { isOutboundMessage, readPcmChunk } from '@shared/utility-protocol'
import type { OutboundMessage, TurnEndReason, UtilityReadiness } from '@shared/utility-protocol'
import type { Hub } from '../hub'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 中英數字等「需要空白隔開」的字元。 */
const WORD_CHAR = /[0-9A-Za-z]/

/**
 * 兩段文字相連時要不要補空白：兩側都是中文就直接相連，有一邊是英文或數字才補空白。
 * 全用空白串接會把中文切碎（「幫我查 一下台北的天氣」），影響遠端斷句與翻譯品質。
 */
export function needsSpace(before: string, after: string): boolean {
  const head = before.charAt(before.length - 1)
  const tail = after.charAt(0)
  if (head === '' || tail === '') return false
  return WORD_CHAR.test(head) || WORD_CHAR.test(tail)
}

/**
 * 一輪辨識文字的收集器（純邏輯，不碰 electron，可單元測試）。
 *
 * `partialText` 是「目前正在辨識、還沒收尾」的那一段；每收到 `asr:partial` 就更新，
 * 收到 `asr:final` 就併進 `settled`。UI 要看的是「整輪目前已知的完整文字」，
 * 所以 `preview()` 回傳 `settled` 加上還沒定稿的尾巴。
 */
export class TurnTranscript {
  private settled: string[] = []
  private partial = ''

  /** 收到一段定稿文字（`asr:final`）。空字串忽略。 */
  append(text: string): void {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    this.settled.push(trimmed)
    this.partial = ''
  }

  /** 收到串流部分結果（`asr:partial`）：只覆蓋尾巴，不動已定稿的部分。 */
  setPartial(text: string): void {
    this.partial = text.trim()
  }

  /** 目前整輪的文字（含未定稿的尾巴）。 */
  preview(): string {
    return this.join([...this.settled, ...(this.partial.length > 0 ? [this.partial] : [])])
  }

  /** 結算整輪：回傳文字並清空；什麼都沒有就回 `null`。 */
  take(): string | null {
    const text = this.preview()
    this.reset()
    return text.length > 0 ? text : null
  }

  reset(): void {
    this.settled = []
    this.partial = ''
  }

  private join(parts: string[]): string {
    let out = ''
    for (const part of parts) {
      if (part.length === 0) continue
      if (out.length > 0 && needsSpace(out, part)) out += ' '
      out += part
    }
    return out.trim()
  }
}

export interface UtilityBridgeOptions {
  /** utility 腳本的絕對路徑（`out/main/utility.js`）。 */
  scriptPath: string
  /** 模型根目錄的絕對路徑；用 `HERMES_MODELS_ROOT` 傳給子程序（只有路徑，不是機密）。 */
  modelsRoot: string
  /** 輪次事件（開口、探測、打斷、結算、效能）。 */
  log: Logger
  /** 語音引擎的起停與模型載入。 */
  systemLog: Logger
  /** 事件出口。 */
  hub: Hub
  /** 一輪講完且文字可用時整輪送出（已串好）；通常接 `speech.sendText()`。 */
  onSubmit(text: string): void
  /**
   * VAD 偵測到持續人聲（≥ `BARGE_IN_SPEECH_MS`）：通知輸出側打斷（S7）。
   * **不重置 utility 的收音狀態**——使用者正在講的話要留下來變成下一輪的輸入。
   */
  onBargeIn(): void
  /** 目前的模式；`muted` 時不收音也不送 Hermes。 */
  mode: () => AppMode
}

export interface UtilityBridge {
  /** 起 utility process（重複呼叫是 no-op）。模型載入是非同步的，這裡不等待。 */
  start(): void
  /** 一串 16k mono float32；子程序沒起來或模式不收音時直接丟棄。 */
  feed(samples: Float32Array): void
  /** 打斷：清收集器並通知 utility 丟掉本輪狀態。 */
  bargeIn(): void
  /** 結算本輪、釋放串流（子程序常駐，模型不卸載）。 */
  stop(): void
  dispose(): void
  /** 子程序是否活著。 */
  readonly running: boolean
}

/** 只有 `full`／`visual`／`voice` 要收音；`muted` 是靜音待機。 */
function listens(mode: AppMode): boolean {
  return mode !== 'muted'
}

/**
 * 只有這些原因的輪次結算才值得送出去。
 * `cancelled` 是打斷或停止造成的，內容本來就該丟（對齊「打斷後舊 epoch 的封包一律丟棄」）。
 */
const SUBMITTABLE_REASONS: TurnEndReason[] = ['model', 'silence-timeout', 'fallback-silence', 'too-short']

function isSubmittable(reason: TurnEndReason): boolean {
  return SUBMITTABLE_REASONS.includes(reason)
}

function describeReadiness(readiness: UtilityReadiness): Record<string, unknown> {
  return {
    vad: readiness.vad,
    asr: readiness.asr,
    turn: readiness.turn,
    sherpaVersion: readiness.sherpaVersion,
    modelsRoot: readiness.modelsRoot
  }
}

export function createUtilityBridge(options: UtilityBridgeOptions): UtilityBridge {
  const { log, systemLog, hub, scriptPath, modelsRoot, mode } = options
  const transcript = new TurnTranscript()

  let child: UtilityProcess | null = null
  /** pcm 格式不符的警告只記一次，否則每秒十次會洗掉整份 log。 */
  let warnedBadPcm = false

  function handleMessage(raw: unknown): void {
    if (!isOutboundMessage(raw)) {
      log.warn('utility 訊息格式不符，已丟棄', { raw: String(raw) })
      return
    }
    const message: OutboundMessage = raw

    switch (message.type) {
      case 'ready':
        systemLog.info('語音引擎就緒', describeReadiness(message.readiness))
        return

      case 'error':
        systemLog[message.fatal ? 'error' : 'warn'](`語音引擎（${message.stage}）：${message.message}`)
        hub.send('app:error', { message: `語音引擎（${message.stage}）：${message.message}` })
        return

      case 'asr:partial':
        if (!listens(mode())) return
        transcript.setPartial(message.text)
        hub.send('app:asr', { text: transcript.preview(), final: false })
        return

      case 'asr:final':
        if (!listens(mode())) return
        transcript.append(message.text)
        hub.send('app:asr', { text: transcript.preview(), final: false })
        return

      case 'turn:probe':
        log.info('Smart Turn 探測', {
          probability: Number(message.probability.toFixed(3)),
          speechMs: Math.round(message.speechMs)
        })
        return

      case 'metrics':
        // R5 的驗收資料：asrRtf < 1 才算跟得上即時。
        log.info('語音效能', {
          asrRtf: Number(message.asrRtf.toFixed(3)),
          turnMs: Math.round(message.turnMs),
          speechMs: Math.round(message.speechMs)
        })
        return

      case 'speech:start':
        // 斷句邊界只記 log：cue 與打斷由下面兩種事件負責。
        log.info(message.type, { atMs: Math.round(message.atMs) })
        return

      case 'speech:end':
        log.info(message.type, { atMs: Math.round(message.atMs) })
        return

      case 'speech:sustained':
        // 持續人聲 ≥ BARGE_IN_SPEECH_MS：打斷輸出（epoch 進位、清播放、abort TTS、POST /stop、
        // cue 切 listening 都在 speech.interrupt() 裡）。收音狀態刻意不重置，
        // 否則會把使用者正在講的這句話一起丟掉。
        log.info('持續人聲，打斷輸出', { speechMs: Math.round(message.speechMs) })
        options.onBargeIn()
        return

      case 'turn:complete': {
        const text = transcript.take()
        const active = listens(mode())
        hub.send('app:asr', { text: text ?? '', final: true })
        if (text === null) {
          log.info('輪次結算但沒有文字', { reason: message.reason })
          return
        }
        if (!active) {
          log.info('靜音待機模式，不送 Hermes', { reason: message.reason, chars: text.length })
          return
        }
        if (!isSubmittable(message.reason)) {
          log.info('輪次結算原因不送 Hermes', { reason: message.reason })
          return
        }
        log.info('送出整輪辨識文字', { reason: message.reason, chars: text.length })
        options.onSubmit(text)
        return
      }

      default:
        return
    }
  }

  function onExit(code: number): void {
    if (child === null) return
    child = null
    transcript.reset()
    systemLog.error('語音引擎結束', { code })
    hub.send('app:error', { message: `語音引擎結束（代碼 ${code}）` })
  }

  return {
    get running(): boolean {
      return child !== null
    },

    start(): void {
      if (child !== null) return
      const forked = utilityProcess.fork(scriptPath, [], {
        // stdio 直接沿用 Main 的：dev 時看得到子程序的 stderr，也不用擔心 pipe 塞滿。
        stdio: 'inherit',
        serviceName: 'hermes-voice',
        // 模型根目錄用環境變數傳：utility 在載入階段就要知道路徑，不能等訊息。
        // 這裡沿用 process.env 是因為原生 addon（sherpa-onnx-node）載入需要正常的動態庫環境；
        // utility 是本機子程序、不是 Renderer，不違反「機密只有 Main 可讀」。
        env: { ...process.env, [MODELS_ROOT_ENV]: modelsRoot }
      })
      // Electron 45 實測：`UtilityProcess` 的 'message' 事件直接把訊息本體當 payload
      // （沒有 Node `child_process`／`MessagePortMain` 的 `{ data }` 包裹），所以不能再拆一層。
      forked.on('message', (message: unknown) => handleMessage(message))
      forked.on('error', (type: string, location: string) => {
        systemLog.error('語音引擎致命錯誤', { type, location })
        hub.send('app:error', { message: `語音引擎當掉：${type}` })
      })
      forked.on('exit', (code: number) => onExit(code))
      child = forked
      systemLog.info('已起語音引擎', { scriptPath, modelsRoot })
    },

    feed(samples: Float32Array): void {
      const target = child
      if (target === null) return
      // 跨 process 過來的 pcm 先驗證再轉送：格式不對就丟，不要把壞資料餵進推論。
      const chunk = readPcmChunk(samples)
      if (chunk === null) {
        if (!warnedBadPcm) {
          warnedBadPcm = true
          log.warn('pcm 塊格式不符，已丟棄（之後不再重複記）')
        }
        return
      }
      if (!listens(mode())) return
      target.postMessage({ type: 'pcm', samples: chunk })
    },

    bargeIn(): void {
      transcript.reset()
      hub.send('app:asr', { text: '', final: true })
      child?.postMessage({ type: 'barge-in' })
    },

    stop(): void {
      transcript.reset()
      hub.send('app:asr', { text: '', final: true })
      child?.postMessage({ type: 'stop' })
    },

    dispose(): void {
      const target = child
      child = null
      transcript.reset()
      if (target === null) return
      try {
        target.kill()
      } catch (error) {
        systemLog.warn('關閉語音引擎失敗', { message: errorMessage(error) })
      }
    }
  }
}