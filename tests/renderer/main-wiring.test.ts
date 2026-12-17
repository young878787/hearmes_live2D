/**
 * Renderer 進入點（`main.ts`＋`panel.ts`＋`approval.ts`）的接線測試：用假 DOM 與假
 * `window.hermes` 實際執行，再手動丟 Main 的事件與使用者操作進去。
 * 舞台、收音、播放全部換成假物件。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APPROVAL_TIMEOUT_MS } from '../../src/shared/constants'

const stage = vi.hoisted(() => ({
  mount: vi.fn(async () => undefined),
  setCue: vi.fn(),
  setMouth: vi.fn(),
  setScale: vi.fn(),
  setEnabled: vi.fn(),
  hitTest: vi.fn(() => 'none'),
  dispose: vi.fn()
}))

const player = vi.hoisted(() => ({
  busy: false,
  onIdle: (): void => undefined,
  enqueue: vi.fn(),
  clear: vi.fn()
}))

vi.mock('../../src/renderer/live2d/stage', () => ({ createLive2dStage: () => stage }))
vi.mock('../../src/renderer/audio/capture', () => ({ createAudioCapture: () => ({ start: async () => undefined }) }))
vi.mock('../../src/renderer/audio/playback', () => ({
  BubbleTyper: class {
    start(): void {}
    stop(): void {}
  },
  createSpeechPlayer: (options: { onIdle(): void }) => {
    player.onIdle = options.onIdle
    return player
  }
}))
vi.mock('../../src/renderer/src/screenshot', () => ({ installScreenCapture: vi.fn() }))
vi.mock('../../src/renderer/src/styles.css', () => ({}))

// 走變數路徑：node 版 tsconfig 沒有 DOM lib，不讓 tsc 跟進 renderer 進入點。
const ENTRY = '../../src/renderer/src/main.ts'

type Handler = (payload: unknown) => void

interface FakeElement {
  textContent: string
  value: string
  hidden: boolean
  className: string
  dataset: Record<string, string>
  children: FakeElement[]
  parent: FakeElement | null
  listeners: Map<string, (event: unknown) => void>
  addEventListener(type: string, listener: (event: unknown) => void): void
  append(...nodes: FakeElement[]): void
  appendChild(node: FakeElement): void
  remove(): void
  getBoundingClientRect(): { left: number; top: number }
}

function fakeElement(): FakeElement {
  const node: FakeElement = {
    textContent: '',
    value: '',
    hidden: false,
    className: '',
    dataset: {},
    children: [],
    parent: null,
    listeners: new Map(),
    addEventListener: (type, listener) => node.listeners.set(type, listener),
    append: (...nodes) => {
      for (const child of nodes) {
        child.parent = node
        node.children.push(child)
      }
    },
    appendChild: (child) => node.append(child),
    remove: () => {
      const siblings = node.parent?.children
      siblings?.splice(siblings.indexOf(node), 1)
    },
    getBoundingClientRect: () => ({ left: 0, top: 0 })
  }
  return node
}

async function loadRenderer() {
  const handlers = new Map<string, Handler[]>()
  const elements = new Map<string, FakeElement>()
  const element = (id: string): FakeElement => {
    const found = elements.get(id) ?? fakeElement()
    elements.set(id, found)
    return found
  }
  const done = async (): Promise<void> => undefined
  const hermes = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    getMode: async () => 'full',
    getLive2dAssets: async () => ({ cubismCoreUrl: '', modelUrl: '' }),
    setPassthrough: vi.fn(done),
    listen: done,
    pushPcm: vi.fn(),
    sendText: vi.fn(done),
    stop: vi.fn(done),
    respondApproval: vi.fn(done)
  }

  vi.stubGlobal('document', { getElementById: element, createElement: fakeElement })
  vi.stubGlobal('window', { addEventListener: vi.fn(), hermes })

  await import(/* @vite-ignore */ ENTRY)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const emit = (event: string, payload: unknown): void => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }
  const fire = (id: string, type: string, event: object = {}): void => element(id).listeners.get(type)?.(event)
  return { element, emit, fire, hermes }
}

type App = Awaited<ReturnType<typeof loadRenderer>>

function type(app: App, text: string): void {
  app.element('input').value = text
  app.fire('input', 'input')
}

function pressEnter(app: App, isComposing = false): void {
  app.fire('input', 'keydown', { key: 'Enter', isComposing })
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  player.busy = false
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Renderer 接線：泡泡、表情與狀態', () => {
  it('沒有音訊的句子直接顯示整句泡泡', async () => {
    const app = await loadRenderer()

    app.emit('chat:sentence', { epoch: 1, seq: 0, text: '早安。', wav: null, durationMs: 0, fallback: false })

    expect(app.element('bubble').textContent).toBe('早安。')
  })

  it('串流片段在泡泡裡累加，打斷後重新開始', async () => {
    const app = await loadRenderer()

    app.emit('chat:delta', { epoch: 1, seq: 0, text: '今天天氣' })
    app.emit('chat:delta', { epoch: 1, seq: 0, text: '很好。' })
    expect(app.element('bubble').textContent).toBe('今天天氣很好。')

    app.emit('chat:clear', { epoch: 2 })
    app.emit('chat:delta', { epoch: 2, seq: 0, text: '新的' })
    expect(app.element('bubble').textContent).toBe('新的')
  })

  it('靜音待機停用舞臺並睡著，離開後回 idle', async () => {
    const app = await loadRenderer()

    app.emit('app:mode', 'muted')
    app.emit('app:cue', 'idle')
    expect(stage.setEnabled).toHaveBeenLastCalledWith(false)
    expect(stage.setCue).toHaveBeenLastCalledWith('sleepy')

    app.emit('app:mode', 'full')
    expect(stage.setCue).toHaveBeenLastCalledWith('idle')
  })

  it('語音還在播時，idle 等播完才套用', async () => {
    const app = await loadRenderer()
    app.emit('app:cue', 'happy')
    player.busy = true

    app.emit('app:cue', 'idle')
    expect(stage.setCue).toHaveBeenLastCalledWith('happy')

    player.busy = false
    player.onIdle()
    expect(stage.setCue).toHaveBeenLastCalledWith('idle')
  })

  it('MCP 沒開起來時狀態列要看得到', async () => {
    const app = await loadRenderer()

    app.emit('app:mcp', { status: 'down' })

    expect(app.element('status').textContent).toContain('MCP 未連線')
  })
})

describe('Renderer 接線：輸入框與停止', () => {
  it('語音辨識的字即時出現在輸入框，講完標示為聽到的內容', async () => {
    const app = await loadRenderer()

    app.emit('app:asr', { text: '幫我查', final: false })
    expect(app.element('input').value).toBe('幫我查')
    expect(app.element('input-label').textContent).toBe('聆聽中…')

    app.emit('app:asr', { text: '幫我查天氣', final: true })
    expect(app.element('input').value).toBe('幫我查天氣')
    expect(app.element('input-label').textContent).toBe('聽到的內容')
  })

  it('打到一半的字不會被語音辨識蓋掉', async () => {
    const app = await loadRenderer()
    type(app, '我在打字')

    app.emit('app:asr', { text: '雜音', final: false })

    expect(app.element('input').value).toBe('我在打字')
  })

  it('按 Enter 送出並清空；中文輸入法選字中不送', async () => {
    const app = await loadRenderer()
    type(app, ' 你好 ')

    pressEnter(app, true)
    expect(app.hermes.sendText).not.toHaveBeenCalled()

    pressEnter(app)
    expect(app.hermes.sendText).toHaveBeenCalledWith('你好')
    expect(app.element('input').value).toBe('')
  })

  it('停止按鈕只在回應中或語音播放中顯示', async () => {
    const app = await loadRenderer()
    expect(app.element('stop').hidden).toBe(true)

    app.emit('app:state', 'running')
    expect(app.element('stop').hidden).toBe(false)

    player.busy = true
    app.emit('app:state', 'idle')
    expect(app.element('stop').hidden).toBe(false)

    player.busy = false
    player.onIdle()
    expect(app.element('stop').hidden).toBe(true)

    app.fire('stop', 'click')
    expect(app.hermes.stop).toHaveBeenCalledTimes(1)
  })

  it('游標在輸入區上面時不穿透', async () => {
    const app = await loadRenderer()

    app.fire('panel', 'pointermove')

    expect(app.hermes.setPassthrough).toHaveBeenLastCalledWith(false)
  })
})

describe('Renderer 接線：確認氣泡', () => {
  const request = { id: 'a1', source: 'mcp', title: '要截圖嗎？', detail: '遠端要求截圖' }
  const bubbles = (app: App): FakeElement[] => app.element('approvals').children

  it.each([
    ['同意', true],
    ['拒絕', false]
  ])('按%s回答並收掉氣泡', async (label, approved) => {
    const app = await loadRenderer()
    app.emit('app:approval', request)

    const button = bubbles(app)[0].children.find((child) => child.textContent === label)
    button?.listeners.get('click')?.({})

    expect(app.hermes.respondApproval).toHaveBeenCalledWith('a1', approved)
    expect(bubbles(app)).toHaveLength(0)
  })

  it.each([
    ['mcp', 0],
    ['hermes', 1]
  ])('%s 的要求放 2 分鐘沒回答就收掉', async (source, answers) => {
    const app = await loadRenderer()
    vi.useFakeTimers()
    app.emit('app:approval', { ...request, source })

    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS - 1)
    expect(bubbles(app)).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(bubbles(app)).toHaveLength(0)
    expect(app.hermes.respondApproval).toHaveBeenCalledTimes(answers)
  })

  it('打斷只收掉 Hermes 的要求', async () => {
    const app = await loadRenderer()
    app.emit('app:approval', request)
    app.emit('app:approval', { ...request, id: 'h1', source: 'hermes' })

    app.emit('chat:clear', { epoch: 2 })

    expect(bubbles(app)).toHaveLength(1)
  })
})
