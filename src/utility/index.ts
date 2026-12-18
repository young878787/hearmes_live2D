/// <reference path="./sherpa-onnx-node.d.ts" />
/**
 * utility process 進入點（Electron `utilityProcess.fork()` 的那一端）。
 *
 * 職責只有編排：解析模型路徑 → 載模型 → 把 MessagePort 的訊息接到 `VoicePipeline`。
 * 所有推論與判斷都在別的模組（`vad.ts`／`asr.ts`／`smart-turn.ts`／`mel.ts`／`pipeline.ts`），
 * 這裡刻意保持薄，因為這一層最難單元測試，能少寫就少寫。
 *
 * 接線方式（Main 端見 `src/main/voice/utility-bridge.ts`）：
 *   Main 用 `utilityProcess.postMessage(msg)` 送進來的訊息，會在 `process.parentPort` 的
 *   `'message'` 事件裡以 `event.data` 收到；反向也用 `parentPort.postMessage(msg)`。
 *   音訊與控制走同一個通道，不另開 MessageChannel（音訊量只有 64 KB/s，中繼成本可忽略，
 *   且 Main 看得到整條路徑，除錯容易）。
 *
 * 型別說明：`tsconfig.node.json` 的 `types` 只有 `node`，沒有 Electron 的類型擴增，
 * 所以這裡用區域型別描述 `process.parentPort` 的最小表面，而不是 import electron。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { asrPathsFromDir, loadSherpaAsr, AsrSession } from './asr'
import { MODELS_ROOT_ENV, MODEL_DIRS, resolveModelsRoot } from './constants'
import { WINDOW_SAMPLES } from './mel'
import { VoicePipeline } from './pipeline'
import { isOutboundMessage, readPcmChunk } from '@shared/utility-protocol'
import type { OutboundMessage } from '@shared/utility-protocol'
import { loadSmartTurn, SlidingTail, SmartTurnRunner, TurnDetector } from './smart-turn'
import type { TurnEvent } from './smart-turn'
import { SherpaVadRunner, loadSherpaVad } from './vad'

/**
 * Electron 注入的 `process.parentPort` 表面（**Node 風格**，不是網頁的 `onmessage`）。
 *
 * 它是 `NodeJS.EventEmitter`：一定要 `.on('message', …)` **加** `.start()`，
 * 少任何一個都永遠收不到訊息。型別依據 `electron.d.ts` 的 `ParentPort`。
 */
interface NodePortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  off(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
  start(): void
}

/** 模型檔的解析結果：有就給路徑，沒有就讓對應階段降級。 */
export interface ModelInventory {
  vadPath: string | null
  asrPaths: ReturnType<typeof asrPathsFromDir> | null
  smartTurnPath: string | null
  modelsRoot: string
}

/**
 * 解析三個模型的實際路徑。缺檔不 throw，留給呼叫端決定要不要降級。
 *
 * ASR 用 `tokens.txt` 當探測檔：四個 ONNX 檔缺一個 sherpa 也會在建構時 throw，
 * 但 tokens.txt 是最小的（56KB）、也最容易被部分下載漏掉的一個，
 * 用它當代表可以在載模型之前就給出清楚的路徑錯誤。
 */
export function inventoryModels(modelsRoot: string): ModelInventory {
  const vadPath = join(modelsRoot, MODEL_DIRS.vad, 'silero_vad.onnx')
  const asrDir = join(modelsRoot, MODEL_DIRS.asr)
  const smartTurnPath = join(modelsRoot, MODEL_DIRS.smartTurn, 'smart-turn-v3.2-cpu.onnx')

  return {
    vadPath: existsSync(vadPath) ? vadPath : null,
    asrPaths: existsSync(join(asrDir, 'tokens.txt')) ? asrPathsFromDir(asrDir) : null,
    smartTurnPath: existsSync(smartTurnPath) ? smartTurnPath : null,
    modelsRoot
  }
}

/** Tick 間隔（毫秒）：TurnDetector 的靜音門檻最細到 300ms，200ms 足夠。 */
const TICK_INTERVAL_MS = 200

/** 讀 sherpa-onnx 版本；載不到就回傳 unknown（只是 log 用，不該炸）。 */
async function readSherpaVersion(): Promise<string> {
  try {
    const mod = (await import('sherpa-onnx-node')) as unknown as { version?: string }
    return mod.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 建立並啓動 utility process 的主回圈。
 * 回傳一個 `dispose`，讓 Main 端（或測試）可以關端口、停 tick。
 */
export async function startUtility(
  port: NodePortLike,
  options: { modelsRoot?: string } = {}
): Promise<() => void> {
  const modelsRoot =
    options.modelsRoot ?? resolveModelsRoot(process.cwd(), process.env[MODELS_ROOT_ENV])
  const inventory = inventoryModels(modelsRoot)

  const emit = (message: OutboundMessage): void => {
    if (!isOutboundMessage(message)) return
    port.postMessage(message)
  }

  // 三個模型平行載，誰快誰先好；失敗的記下來但不攔其他兩個。
  const [vadResult, asrResult, turnResult, sherpaVersion] = await Promise.all([
    inventory.vadPath
      ? loadSherpaVad(inventory.vadPath)
      : Promise.resolve({ ok: false as const, reason: `找不到 VAD 模型 ${join(modelsRoot, MODEL_DIRS.vad)}` }),
    inventory.asrPaths
      ? loadSherpaAsr(inventory.asrPaths)
      : Promise.resolve({
          ok: false as const,
          reason: `找不到 ASR 模型 ${join(modelsRoot, MODEL_DIRS.asr)}`
        }),
    loadSmartTurn(inventory.smartTurnPath ?? undefined),
    readSherpaVersion()
  ])

  const tail = new SlidingTail(WINDOW_SAMPLES)
  const vadRunner = vadResult.ok ? new SherpaVadRunner(vadResult.vad) : null
  const asrSession = asrResult.ok ? new AsrSession(asrResult.recognizer) : null

  let lastTurnMs = 0
  const probe = turnResult.ok
    ? async (audio: Float32Array): Promise<number> => {
        const result = await new SmartTurnRunner(turnResult.session, turnResult.makeTensor).probe(audio)
        lastTurnMs = result.elapsedMs
        return result.probability
      }
    : undefined

  // TurnDetector 需要 pipeline 才能轉發事件，但 pipeline 又需要 detector，
  // 所以用可變的轉發函式把順序解開（不用暫存隊列，避免事件遲到）。
  let forward: ((event: TurnEvent) => void) | null = null
  const detector = new TurnDetector({
    probe,
    tail: () => tail.recent(WINDOW_SAMPLES),
    onEvent: (event) => forward?.(event)
  })

  const pipeline = new VoicePipeline({
    emit,
    vad: vadRunner,
    asr: asrSession,
    tail,
    detector,
    lastTurnMs: () => lastTurnMs,
    now: () => Date.now()
  })
  forward = (event) => pipeline.handleTurnEvent(event)

  emit({
    type: 'ready',
    readiness: {
      vad: vadResult.ok,
      asr: asrResult.ok,
      turn: turnResult.ok,
      sherpaVersion,
      modelsRoot
    }
  })
  if (!vadResult.ok) emit({ type: 'error', stage: 'vad', message: vadResult.reason, fatal: false })
  if (!asrResult.ok) emit({ type: 'error', stage: 'asr', message: asrResult.reason, fatal: false })
  if (!turnResult.ok) emit({ type: 'error', stage: 'turn', message: turnResult.reason, fatal: false })

  const onMessage = (event: { data: unknown }): void => {
    const data = event.data as { type?: unknown; samples?: unknown } | null
    if (!data || typeof data !== 'object') return
    switch (data.type) {
      case 'pcm': {
        const samples = readPcmChunk(data.samples)
        if (!samples) {
          emit({ type: 'error', stage: 'pipeline', message: 'pcm 塊格式不符，已丟棄', fatal: false })
          return
        }
        pipeline.feed(samples)
        return
      }
      case 'barge-in':
        pipeline.bargeIn()
        return
      case 'stop':
        pipeline.stop()
        return
      case 'start':
        // 模型已在 bootstrap 階段載好；重複 start 只重置本輪狀態。
        pipeline.bargeIn()
        return
      default:
        return
    }
  }
  port.on('message', onMessage)
  // Node 風格的 port 不 start() 就不派發訊息，漏這行會「送了但永遠收不到」。
  port.start()

  // 靜音計時要在沒有新音訊時也往前走，不是等狀態；下面的收尾函式會清掉。
  // ast-grep-ignore: hl2d-no-set-interval
  const timer = setInterval(() => pipeline.tick(), TICK_INTERVAL_MS)
  // 不要為了 tick 吊住 event loop。
  timer.unref()

  return () => {
    clearInterval(timer)
    port.off('message', onMessage)
    // 沒有 `port.close()`：Electron 45 的 `ParentPort` 只有 on／off／postMessage／start
    // （實測呼叫 `close()` 會丟 TypeError）；utility process 結束時連線自然收回。
  }
}

// 只有真的跑在 Electron utility process 裡才自動啓動。
// vitest／tsc 環境下 `process.parentPort` 不存在，不會產生任何副作用。
const parentPort = (process as unknown as { parentPort?: NodePortLike }).parentPort
if (parentPort) {
  void startUtility(parentPort).catch((err: unknown) => {
    parentPort.postMessage({
      type: 'error',
      stage: 'init',
      message: err instanceof Error ? err.message : String(err),
      fatal: true
    })
  })
}