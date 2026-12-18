/**
 * `src/main/index.ts` 啟動接線：把 Electron 與各模組換成假物件，實際跑一次啟動流程。

 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => ({
  warmup: vi.fn(async () => ({ ok: true, detail: '', elapsedMs: 0 })),
  health: vi.fn(async () => ({ ok: true, detail: '' })),
  registerIpc: vi.fn(),
  writeLog: vi.fn(),
  pruneLogs: vi.fn(async () => undefined),
  createTray: vi.fn(),
  showErrorBox: vi.fn(),
  exit: vi.fn()
}))

vi.mock('electron', () => ({
  app: { whenReady: async () => undefined, on: vi.fn(), exit: fakes.exit, quit: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showErrorBox: fakes.showErrorBox }
}))
vi.mock('../../src/main/assets', () => ({
  registerAssetScheme: vi.fn(),
  registerAssetProtocol: vi.fn(),
  projectRootFromMainDir: () => '/repo',
  resolveResourcePath: (...parts: string[]) => parts.join('/')
}))
vi.mock('../../src/main/env', () => ({
  loadConfig: () => ({ hermes: {}, tts: {}, translate: {}, mcp: {}, local: {} })
}))
vi.mock('../../src/main/logfile', () => ({
  createLogFile: () => ({ write: fakes.writeLog, prune: fakes.pruneLogs, flush: async () => undefined })
}))
vi.mock('../../src/main/hub', () => ({
  Hub: class {
    mode = 'full'
    attach(): void {}
    send(): void {}
    trackApproval(): void {}
  }
}))
vi.mock('../../src/main/ipc', () => ({ registerIpc: fakes.registerIpc }))
vi.mock('../../src/main/security', () => ({ installSecurity: vi.fn(), installPermissionHandler: vi.fn() }))
vi.mock('../../src/main/tray', () => ({ createTray: fakes.createTray }))
vi.mock('../../src/main/window', () => ({ createMainWindow: () => ({ webContents: { once: vi.fn() } }) }))
vi.mock('../../src/main/mcp/approval', () => ({ createApprovalGate: () => ({}) }))
vi.mock('../../src/main/mcp/adapters', () => ({ createElectronAdapters: () => ({}) }))
vi.mock('../../src/main/mcp/capture', () => ({
  createCaptureBridge: () => ({}),
  enableDisplayMediaAutoGrant: vi.fn()
}))
vi.mock('../../src/main/mcp/server', () => ({ createLocalMcpServer: () => ({ start: async () => undefined }) }))
vi.mock('../../src/main/hermes/client', () => ({ createRunsClient: () => ({ health: fakes.health }) }))
vi.mock('../../src/main/tts/client', () => ({ createTtsClient: () => ({ warmup: fakes.warmup }) }))
vi.mock('../../src/main/voice/filler', () => ({ FILLER_DIR: 'fillers', createFillerLibrary: () => ({}) }))
vi.mock('../../src/main/voice/pipeline', () => ({ createSpeechPipeline: () => ({}) }))
vi.mock('../../src/main/voice/translator', () => ({ createTranslator: () => ({}) }))
vi.mock('../../src/main/voice/utility-bridge', () => ({ createUtilityBridge: () => ({}) }))

// 每個測試重跑一次啟動：vitest 會在測試之間清掉 mock 的呼叫紀錄，不能只在 beforeAll 跑一次。
async function launch(): Promise<void> {
  vi.resetModules()
  vi.clearAllMocks()
  await import('../../src/main/index')
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(launch)

describe('Main 啟動接線', () => {
  it('啟動流程走到註冊 IPC', () => {
    expect(fakes.registerIpc).toHaveBeenCalledTimes(1)
  })

  it('啟動時預熱 TTS（§1.7 手段 4）', () => {
    expect(fakes.warmup).toHaveBeenCalled()
  })

  it('啟動時檢查 Hermes /health（S3）', () => {
    expect(fakes.health).toHaveBeenCalled()
  })

  it('啟動時清掉過期的 log，之後的 log 都會落檔', () => {
    expect(fakes.pruneLogs).toHaveBeenCalledTimes(1)
    expect(fakes.writeLog).toHaveBeenCalledWith(expect.objectContaining({ scope: 'main', message: 'TTS 預熱' }))
  })

  it('正常啟動不會跳錯誤視窗', () => {
    expect(fakes.showErrorBox).not.toHaveBeenCalled()
  })

  it('啟動途中擲錯：顯示錯誤視窗並結束，不會無聲卡住', async () => {
    fakes.createTray.mockImplementation(() => {
      throw new Error('托盤圖示讀不到')
    })
    try {
      await launch()
    } finally {
      fakes.createTray.mockReset()
    }
    expect(fakes.showErrorBox).toHaveBeenCalledWith('Hermes Live2D 啟動失敗', '托盤圖示讀不到')
    expect(fakes.exit).toHaveBeenCalledWith(1)
  })
})
