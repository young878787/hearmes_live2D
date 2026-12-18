/**
 * Main Process 進入點：讀 `.env` → 建透明視窗 → 建托盤 → 註冊 IPC → 起 Local MCP。
 * 機密只留在這裡；Hermes、翻譯、TTS、MCP 的 HTTP 全部由 Main 發出。
 */

import { app, BrowserWindow, dialog } from 'electron'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import type { AppConfig } from '@shared/env-schema'
import type { McpStatus } from '@shared/ipc'
import { createLogger, setLogSink } from '@shared/log'
import { projectRootFromMainDir, registerAssetProtocol, registerAssetScheme, resolveResourcePath } from './assets'
import { loadConfig } from './env'
import { Hub } from './hub'
import { registerIpc } from './ipc'
import { createLogFile } from './logfile'
import { createApprovalGate } from './mcp/approval'
import { createElectronAdapters } from './mcp/adapters'
import { createCaptureBridge, enableDisplayMediaAutoGrant } from './mcp/capture'
import { createLocalMcpServer } from './mcp/server'
import { installSecurity, installPermissionHandler } from './security'
import { createTray } from './tray'
import { createMainWindow } from './window'
import { createRunsClient } from './hermes/client'
import { createSessionManager } from './hermes/session'
import { createTtsClient } from './tts/client'
import { FILLER_DIR, createFillerLibrary } from './voice/filler'
import { createSpeechPipeline } from './voice/pipeline'
import { createTranslator } from './voice/translator'
import { createUtilityBridge } from './voice/utility-bridge'

const log = createLogger('main')
/** 收音側（開口、探測、打斷、輪次結算、語音效能）→ `logs/voice/`。 */
const voiceLog = createLogger('voice')
/** 回覆側（一輪的開始與結束、翻譯、TTS、工具、首音延遲）→ `logs/reply/`。 */
const replyLog = createLogger('reply')

/** 打包後專案目錄唯讀，改放 userData（同 `.env` 的位置規則，見 `env.ts`）。 */
const logFile = createLogFile({
  dir: path.join(app.isPackaged ? app.getPath('userData') : projectRootFromMainDir(__dirname), 'logs')
})

/** 翻譯提示詞（相對資產根目錄）。缺檔時語音軌停用，不擋啟動。 */
const TRANSLATE_PROMPT_PATH = ['prompts', 'zh-to-ja-voice.md']

function fail(message: string): void {
  log.error(message)
  dialog.showErrorBox('Hermes Live2D 啟動失敗', message)
  // app.exit 不等非同步工作，先讓這筆錯誤落檔。
  void logFile.flush().finally(() => app.exit(1))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 讀翻譯提示詞。缺檔不算致命錯誤：回 `null`，語音軌自動停用（只顯示中文泡泡），
 * 這樣第一次 clone repo 還沒跑 `gen:fillers`、或提示詞沒一起打包時角色仍然可用。
 */
function loadTranslatePrompt(): string | null {
  try {
    const text = readFileSync(resolveResourcePath(...TRANSLATE_PROMPT_PATH), 'utf8')
    return text.trim().length > 0 ? text : null
  } catch (error) {
    log.warn('讀不到翻譯提示詞，語音軌停用', {
      path: TRANSLATE_PROMPT_PATH.join('/'),
      message: errorMessage(error)
    })
    return null
  }
}

function start(): void {
  void logFile.prune()

  let config: AppConfig
  try {
    config = loadConfig()
  } catch (error) {
    fail(errorMessage(error))
    return
  }

  installSecurity()
  // 麥克風（'media'）與螢幕錄製（'display-capture'）直接核准，其他權限一律拒絕。
  installPermissionHandler()
  // Renderer 用 asset:// 載入 Cubism Core 與模型（只有 vendor／models／assets 三個資料夾讀得到）。
  registerAssetProtocol()
  // 截圖來源的自動核准要在建視窗前登記，否則第一次 getDisplayMedia 會跳到預設選擇器。
  enableDisplayMediaAutoGrant()

  const hub = new Hub()
  // `local_capture_screen` 的往返：Main 發請求、Renderer 用 getDisplayMedia 回傳（見 mcp/capture.ts）。
  const capture = createCaptureBridge({
    send: (request) => hub.send('app:capture', request),
    logger: log
  })

  const win = createMainWindow(hub)
  hub.attach(win)
  createTray(hub, win)

  const approval = createApprovalGate({
    dispatch: (prompt) => {
      hub.trackApproval(prompt.id)
      hub.send('app:approval', {
        id: prompt.id,
        source: 'mcp',
        title: prompt.title,
        detail: prompt.detail
      })
    }
  })
  // Renderer 載入完成前送的事件會被丟掉，MCP 狀態要記下來補送。
  let mcpStatus: McpStatus | null = null
  const mcp = createLocalMcpServer({
    mcp: config.mcp,
    local: config.local,
    adapters: createElectronAdapters(() => capture.requestPng()),
    approval,
    logger: log,
    onStatus: (status) => {
      mcpStatus = status
      hub.send('app:mcp', status)
    }
  })

  // 語音管線（計畫 §1.4）：Hermes 中文串流 → 斷句 → 翻譯 → TTS → 播放佇列 → Renderer。
  const hermes = createRunsClient(config.hermes)
  const prompt = loadTranslatePrompt()
  const tts = createTtsClient(config.tts)
  // 翻譯設定與提示詞都齊了才跑語音軌；少一個就退回「只顯示中文泡泡」。
  const translate =
    config.translate !== null && prompt !== null ? createTranslator(config.translate, { systemPrompt: prompt, log: replyLog }) : null
  const speech = createSpeechPipeline({
    hermes,
    session: createSessionManager({ log: replyLog }),
    translate,
    tts,
    mode: () => hub.mode,
    sink: hub,
    log: replyLog,
    voiceLog,
    playbackLog: createLogger('playback'),
    fillers: createFillerLibrary({ dir: resolveResourcePath('assets', FILLER_DIR), log })
  })

  // 收音（S4／S5）：Renderer 的音訊經 Main 中繼到 utility process 跑 VAD＋ASR＋Smart Turn，
  // 一輪講完再把整輪文字交回語音管線。模型路徑用 resolveResourcePath，打包後指向 app 資源目錄。
  const voice = createUtilityBridge({
    scriptPath: path.join(__dirname, 'utility.js'),
    modelsRoot: resolveResourcePath('models'),
    log: voiceLog,
    systemLog: log,
    hub,
    mode: () => hub.mode,
    onSubmit: (text) => {
      void speech.sendText(text, 'voice')
    },
    // S7 Barge-in：VAD 持續人聲就把這一輪作廢。沒有進行中的輪次時 `interrupt()` 是 no-op，
    // 所以閒置時開口說話不會有任何副作用。
    onBargeIn: () => {
      speech.interrupt()
    }
  })

  registerIpc(hub, config, {
    resolveCapture: (result) => capture.resolve(result),
    resolveApproval: (id, approved) => approval.resolve(id, approved) || speech.resolveApproval(id, approved),
    sendText: (text) => speech.sendText(text),
    stop: () => speech.stop(),
    reportPlayback: (report) => {
      speech.reportPlayback(report)
    },
    reportPlaybackFailure: (report) => speech.reportPlaybackFailure(report),
    listen: () => voice.start(),
    pushPcm: (samples) => voice.feed(samples),
    bargeIn: () => voice.bargeIn(),
    stopListening: () => voice.stop()
  })

  // 連線預熱（§1.7 手段 4）：有語音軌才需要，讓第一句不用等 GPU 熱機。
  if (translate !== null) {
    void tts.warmup().then((result) => {
      log[result.ok ? 'info' : 'warn']('TTS 預熱', { detail: result.detail, elapsedMs: result.elapsedMs })
    })
  }

  // 啟動就檢查 Hermes 連不連得上，不要等到第一次講話才發現。
  const health = hermes.health()
  win.webContents.once('did-finish-load', () => {
    if (mcpStatus !== null) hub.send('app:mcp', mcpStatus)
    void health.then((result) => {
      if (result.ok) return
      log.warn('Hermes /health 失敗', { detail: result.detail })
      hub.send('app:error', { message: `連不上 Hermes：${result.detail ?? '沒有回應'}` })
    })
  })

  // MCP 綁不上（wg IP 不在、埠被佔）不擋啟動：角色與文字對話照常，只有遠端工具不能用。
  void mcp.start().catch((error: unknown) => {
    const message = errorMessage(error)
    log.error('Local MCP 啟動失敗', { message })
    hub.send('app:error', { message: `Local MCP 啟動失敗：${message}` })
  })

  app.on('before-quit', () => {
    speech.dispose()
    voice.dispose()
    capture.dispose()
    void mcp.stop()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const next = createMainWindow(hub)
      hub.attach(next)
    }
  })
}

setLogSink(logFile.write)

// 自訂協定的 privileges 一定要在 ready 之前登記。
registerAssetScheme()

app
  .whenReady()
  .then(start)
  .catch((error: unknown) => fail(errorMessage(error)))

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})