/**
 * `src/renderer/src/main.ts` 的接線測試：用假 DOM 與假 `window.hermes` 實際執行進入點，
 * 再手動丟 Main 的事件進去。舞台、收音、播放全部換成假物件。
 *
 * `it.fails` 是 2026-12-17 盤點到的已知缺口（計畫 §6）：現在斷言會失敗，所以測試算通過；
 * 功能補上後 vitest 會轉紅，屆時改回 `it`。
 */

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stage = vi.hoisted(() => ({
  mount: vi.fn(async () => undefined),
  setCue: vi.fn(),
  setMouth: vi.fn(),
  setScale: vi.fn(),
  setEnabled: vi.fn(),
  hitTest: vi.fn(() => 'none'),
  dispose: vi.fn()
}))

vi.mock('../../src/renderer/live2d/stage', () => ({ createLive2dStage: () => stage }))
vi.mock('../../src/renderer/audio/capture', () => ({ createAudioCapture: () => ({ start: async () => undefined }) }))
vi.mock('../../src/renderer/audio/playback', () => ({
  BubbleTyper: class {
    start(): void {}
    stop(): void {}
  },
  createSpeechPlayer: () => ({ enqueue: vi.fn(), clear: vi.fn() })
}))
vi.mock('../../src/renderer/src/screenshot', () => ({ installScreenCapture: vi.fn() }))
vi.mock('../../src/renderer/src/styles.css', () => ({}))

// 走變數路徑：node 版 tsconfig 沒有 DOM lib，不讓 tsc 跟進 renderer 進入點。
const ENTRY = '../../src/renderer/src/main.ts'

type Handler = (payload: unknown) => void

function fakeElement() {
  return {
    textContent: '',
    hidden: false,
    className: '',
    dataset: {} as Record<string, string>,
    addEventListener: vi.fn(),
    append: vi.fn(),
    appendChild: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0 })
  }
}

async function loadRenderer() {
  const handlers = new Map<string, Handler>()
  const elements = new Map<string, ReturnType<typeof fakeElement>>()
  const element = (id: string): ReturnType<typeof fakeElement> => {
    const found = elements.get(id) ?? fakeElement()
    elements.set(id, found)
    return found
  }
  const done = async (): Promise<void> => undefined

  vi.stubGlobal('document', { getElementById: element, createElement: fakeElement })
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    hermes: {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      getMode: async () => 'full',
      getLive2dAssets: async () => ({ cubismCoreUrl: '', modelUrl: '' }),
      setPassthrough: done,
      listen: done,
      pushPcm: vi.fn()
    }
  })

  await import(/* @vite-ignore */ ENTRY)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const emit = (event: string, payload: unknown): void => handlers.get(event)?.(payload)
  return { handlers, element, emit }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Renderer 接線：已接上的部分', () => {
  it('沒有音訊的句子直接顯示整句泡泡', async () => {
    const app = await loadRenderer()

    app.emit('chat:sentence', { epoch: 1, seq: 0, text: '早安。', wav: null, durationMs: 0, fallback: false })

    expect(app.element('bubble').textContent).toBe('早安。')
  })

  it('靜音待機停用舞臺', async () => {
    const app = await loadRenderer()

    app.emit('app:mode', 'muted')

    expect(stage.setEnabled).toHaveBeenLastCalledWith(false)
  })

  it('chat:clear 之後的文字不接在上一輪後面', async () => {
    const app = await loadRenderer()
    app.emit('chat:delta', { epoch: 1, seq: 0, text: '上一輪' })

    app.emit('chat:clear', { epoch: 2 })
    app.emit('chat:delta', { epoch: 2, seq: 0, text: '新的' })

    expect(app.element('bubble').textContent).toBe('新的')
  })
})

describe('Renderer 接線：已知缺口（2026-12-17）', () => {
  it.fails('串流片段在泡泡裡累加，不是只留最後一段', async () => {
    const app = await loadRenderer()

    app.emit('chat:delta', { epoch: 1, seq: 0, text: '今天天氣' })
    app.emit('chat:delta', { epoch: 1, seq: 0, text: '很好。' })

    expect(app.element('bubble').textContent).toBe('今天天氣很好。')
  })

  it.fails('有監聽 app:approval（確認氣泡）', async () => {
    const app = await loadRenderer()

    expect([...app.handlers.keys()]).toContain('app:approval')
  })

  it.fails('有監聽 app:mcp（顯示 MCP 狀態）', async () => {
    const app = await loadRenderer()

    expect([...app.handlers.keys()]).toContain('app:mcp')
  })

  it.fails('靜音待機切到 sleepy cue', async () => {
    const app = await loadRenderer()

    app.emit('app:mode', 'muted')

    expect(stage.setCue).toHaveBeenCalledWith('sleepy')
  })

  it.fails('畫面上有地方呼叫 sendText（文字輸入框）', () => {
    const root = path.resolve(__dirname, '../../src/renderer')
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
      .map((file) => readFileSync(path.join(root, file), 'utf8'))

    expect(sources.some((source) => /hermes\.sendText\(/.test(source))).toBe(true)
  })

  it.todo('停止按鈕呼叫 stop()（放在畫面或右鍵選單待使用者決定，計畫 §6 D1）')
})
