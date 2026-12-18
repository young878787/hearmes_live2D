/**
 * 語音管線編排：Renderer 的音訊塊 → VAD → 串流 ASR ＋ Smart Turn → 對外事件。
 *
 * 這是 S4／S5 的「膠水層」，本身不做任何推論，也不碰 electron。
 * 所有外部能力都以窄介面注入（`VadLike`／`AsrLike`／`SlidingTail`／`TurnDetector`），
 * 所以 `tests/utility/pipeline.test.ts` 可以塞假物件、完全決定性地跑整條流程，
 * 不需要模型、不需要原生 addon。
 *
 * 時序（每個音訊塊）：
 *   1. 推進 `SlidingTail`（Smart Turn 只看最後 8 秒）。
 *   2. 餵 VAD；VAD 說「在說話」→ 第一次發 `speech:start`，之後每塊都更新 TurnDetector 的靜音起點。
 *   3. 餵 ASR 並嘗試解碼 → 文字有變化就發 `asr:partial`。
 *   4. 還在講且辨識出語氣詞以外的字 → 發一次 `speech:sustained`（Barge-in 觸發線，ADR 0010）。
 *   5. VAD 交出一段完整語音 → 發 `speech:end`、把 ASR 收尾成 `asr:final` 並附 RTF、
 *      讓 TurnDetector 記這段的長度（只有語氣詞或沒有字的段不算）。
 *   6. VAD 沒有確認過的文字，`UNCONFIRMED_TEXT_MS` 沒變化就丟掉。
 *   7. `tick()` 時檢查靜音是否超過硬上限。
 *
 * 降級規則（缺模型時不炸，只降級並回報）：
 *   - 缺 VAD：無法斷句，ASR 只能一路串下去；發一次 `error` 後繼續。
 *   - 缺 ASR：沒有文字，只剩 VAD 與 Smart Turn 的輪次事件。
 *   - 缺 Smart Turn：TurnDetector 退回純靜音門檻（`fallback-silence`）。
 */

import { SAMPLE_RATE, UNCONFIRMED_TEXT_MS } from './constants'
import { WINDOW_SAMPLES } from './mel'
import type { AsrDecodeResult, AsrStats } from './asr'
import { hasWords } from '@shared/spoken-text'
import type { OutboundMessage } from '@shared/utility-protocol'
import type { SlidingTail, TurnDetector, TurnEvent } from './smart-turn'
import type { VadSegment } from './vad'

/** 管線需要的 VAD 表面。 */
export interface VadLike {
  /** 餵一段音訊；回傳這次完成的段。 */
  accept(samples: Float32Array): VadSegment[]
  /** 目前是否偵測到人聲。 */
  isDetected(): boolean
  /** 打斷：清狀態。 */
  reset(): void
}

/** 管線需要的串流 ASR 表面。 */
export interface AsrLike {
  push(samples: Float32Array): void
  decode(): AsrDecodeResult | null
  finish(): AsrDecodeResult | null
  /** 領走並清零累計計時（RTF 用）。 */
  takeStats(): AsrStats
  /** 丟棄目前這句並回傳計時（打斷用）。 */
  discard(): AsrStats
}

export interface PipelineDeps {
  /** 對外送訊息（通常接到 MessagePort.postMessage）。 */
  emit: (message: OutboundMessage) => void
  /** VAD；`null` 代表模型缺席。 */
  vad: VadLike | null
  /** 串流 ASR；`null` 代表模型缺席。 */
  asr: AsrLike | null
  /** Smart Turn 的尾部緩衝（保留最近 8 秒）。 */
  tail: SlidingTail
  /** 輪次狀態機；由呼叫端建好再注入，方便測試直接驅動它。 */
  detector: TurnDetector
  /** 最近一次 Smart Turn 推論耗時（毫秒），給 `metrics` 用。 */
  lastTurnMs: () => number
  /** 時鐘，毫秒。 */
  now: () => number
}

/** 音訊取樣數轉毫秒（16k 下 1 取樣 = 0.0625ms）。 */
export function samplesToMs(samples: number): number {
  return (samples / SAMPLE_RATE) * 1000
}

export class VoicePipeline {
  private readonly deps: PipelineDeps
  /** 本輪是否已發過 `speech:start`。 */
  private speaking = false
  /** 本輪開始說話的時間（毫秒）；`null` 代表目前沒在講。 */
  private speechStartedAtMs: number | null = null
  /** 本輪是否已發過 `speech:sustained`（每段說話只發一次）。 */
  private sustainedSent = false
  /** 最近一次 `asr:partial` 的文字；輪次結算時若還沒 final 就補發。 */
  private partialText = ''
  /** `partialText` 最後一次變化的時間（毫秒）。 */
  private partialChangedAtMs = 0
  /** 缺 VAD 的警告只發一次，避免每塊音訊都刷 log。 */
  private warnedNoVad = false

  constructor(deps: PipelineDeps) {
    this.deps = deps
  }

  /** 餵一塊音訊（16k mono float32）。 */
  feed(samples: Float32Array): void {
    const atMs = this.deps.now()
    this.deps.tail.push(samples)

    const segments = this.deps.vad ? this.deps.vad.accept(samples) : []
    if (!this.deps.vad && !this.warnedNoVad) {
      this.warnedNoVad = true
      this.deps.emit({
        type: 'error',
        stage: 'vad',
        message: 'VAD 模型缺席：無法斷句，ASR 只會一路串下去',
        fatal: false
      })
    }

    // VAD 的 isDetected 是即時的，用它驅動輪次起點與靜音計時。
    if (this.deps.vad?.isDetected()) {
      if (this.speaking) {
        this.deps.detector.markSpeechActive(atMs)
      } else {
        this.speaking = true
        this.speechStartedAtMs = atMs
        this.sustainedSent = false
        this.deps.detector.markSpeechStart(atMs)
        this.deps.emit({ type: 'speech:start', atMs })
      }
    }

    if (this.deps.asr) {
      this.deps.asr.push(samples)
      const partial = this.deps.asr.decode()
      if (partial) {
        if (partial.text !== this.partialText) this.partialChangedAtMs = atMs
        this.partialText = partial.text
        this.deps.emit({ type: 'asr:partial', text: partial.text, segment: 0 })
      }
    }

    if (this.deps.vad?.isDetected() && hasWords(this.partialText)) this.emitSustained(atMs)

    for (const segment of segments) {
      this.handleSegment(segment, atMs)
    }
    this.dropUnconfirmedText(atMs)
  }

  /** 週期性呼叫：讓 TurnDetector 檢查靜音門檻。 */
  tick(): void {
    this.deps.detector.tick()
  }

  /**
   * 打斷：丟掉本輪所有狀態。
   * 舊 speech／舊 ASR 文字一律不補送（對齊「打斷後舊 epoch 的封包一律丟棄」）。
   */
  bargeIn(): void {
    if (this.speaking) this.deps.detector.cancel()
    this.speaking = false
    this.speechStartedAtMs = null
    this.sustainedSent = false
    this.deps.vad?.reset()
    this.deps.asr?.discard()
    this.deps.tail.reset()
    this.partialText = ''
    this.deps.detector.reset()
  }

  /** 停止：結算本輪後清狀態，但不卸載模型。 */
  stop(): void {
    this.deps.detector.cancel()
    this.speaking = false
    this.speechStartedAtMs = null
    this.sustainedSent = false
    this.deps.vad?.reset()
    this.partialText = ''
    this.deps.detector.reset()
  }

  /**
   * 接 TurnDetector 的事件，轉成對外訊息。
   * 由 `index.ts` 在建立 detector 時接上（不在這裡重複建，避免兩處狀態不同步）。
   */
  handleTurnEvent(event: TurnEvent): void {
    if (event.type === 'probe') {
      this.deps.emit({
        type: 'turn:probe',
        probability: event.probability,
        speechMs: event.speechMs
      })
      return
    }

    // 輪次結束：若還有沒結算成 final 的部分文字，補發一次，
    // 否則靜音超時結算時那句話的文字就丟了。
    if (this.partialText.length > 0) {
      this.deps.emit({ type: 'asr:final', text: this.partialText, segment: 0 })
      this.deps.asr?.discard()
      this.partialText = ''
    }
    this.deps.emit({
      type: 'turn:complete',
      reason: event.reason,
      probability: event.probability
    })
    this.speaking = false
    this.speechStartedAtMs = null
    this.sustainedSent = false
    this.deps.detector.reset()
  }

  private handleSegment(segment: VadSegment, atMs: number): void {
    const durationMs = samplesToMs(segment.samples.length)
    this.deps.emit({ type: 'speech:end', atMs, durationMs })

    // 沒有 ASR 就無從判斷內容，一律當成有內容。
    let counts = true
    if (this.deps.asr) {
      const final = this.deps.asr.finish()
      const stats = this.deps.asr.takeStats()
      counts = hasWords(final?.text ?? '')
      // 「停」這種短詞常常到收尾才有字，這裡補發。
      if (final && counts) this.emitSustained(atMs)
      if (final) {
        this.partialText = ''
        this.deps.emit({ type: 'asr:final', text: final.text, segment: 0 })
        this.emitMetrics(stats)
      }
    }
    if (counts) this.deps.detector.markSpeechSegment(durationMs, atMs)
    else this.deps.detector.discardSpeechSegment()

    this.speaking = false
    this.speechStartedAtMs = null
    this.sustainedSent = false
  }

  private emitMetrics(stats: AsrStats): void {
    const speechMs = samplesToMs(stats.samples)
    if (speechMs <= 0) return
    this.deps.emit({
      type: 'metrics',
      asrRtf: stats.elapsedMs / speechMs,
      turnMs: this.deps.lastTurnMs(),
      speechMs
    })
  }

  /**
   * 發 `speech:sustained`（Barge-in 觸發線），每段說話只發一次。
   *
   * 為什麼要等辨識出內容：只看人聲的話，清喉嚨、敲桌子與「嗯」都會打斷角色，
   * 調高 VAD 門檻又會讓「停」「等一下」偵測不到（ADR 0010）。
   */
  private emitSustained(atMs: number): void {
    if (this.sustainedSent || this.speechStartedAtMs === null) return
    this.sustainedSent = true
    this.deps.emit({ type: 'speech:sustained', atMs, speechMs: atMs - this.speechStartedAtMs })
  }

  /**
   * ASR 收得到 VAD 不認為是人聲的聲音，那些字沒有「段」可以收尾，
   * 不丟掉就會黏在下一句前面。缺 VAD 時沒有依據可以判斷，保留。
   */
  private dropUnconfirmedText(atMs: number): void {
    if (!this.deps.vad || this.speaking || this.partialText.length === 0) return
    if (atMs - this.partialChangedAtMs < UNCONFIRMED_TEXT_MS) return
    this.deps.asr?.discard()
    this.partialText = ''
    this.deps.emit({ type: 'asr:partial', text: '', segment: 0 })
  }
}

/** Smart Turn 探測時要吃多少音訊（8 秒窗）。給 `index.ts` 建 detector 時用。 */
export const TURN_WINDOW_SAMPLES = WINDOW_SAMPLES