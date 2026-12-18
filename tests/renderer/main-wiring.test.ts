/**
 * Renderer 進入點（`main.ts`＋`panel.ts`＋`approval.ts`＋`chat-view.ts`）的接線測試：用假 DOM 與假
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
  onPlayStart: (_info: { epoch: number; seq: number; text: string | null; durationMs: number }): void => undefined,
  onError: (_error: Error, _item: { epoch: number; seq: number }): void => undefined,
  onStall: (_item: { epoch: number; seq: number }): void => undefined,
  enqueue: vi.fn(),
  clear: vi.fn()
}))

vi.mock('../../src/renderer/live2d/stage', () => ({ createLive2dStage: () => stage }))
vi.mock('../../src/renderer/audio/capture', () => ({ createAudioCapture: () => ({ start: async () => undefined }) }))
vi.mock('../../src/renderer/audio/playback', () => ({
  // 假打字機：一開始就整句打完，測試只看累加與順序。
  BubbleTyper: class {
    constructor(private readonly options: { onRender(text: string): void }) {}
    start(text: string): void {
      this.options.onRender(text)
    }
    stop(): void {}
  },
  createSpeechPlayer: (options: Pick<typeof player, 'onIdle' | 'onPlayStart' | 'onError' | 'onStall'>) => {
    player.onIdle = options.onIdle
    player.onError = options.onError
    player.onStall = options.onStall
    player.onPlayStart = (info) => options.onPlayStart({ startedAtMs: 0, queueMs: 0, ...info } as never)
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
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  listeners: Map<string, (event: unknown) => void>
  addEventListener(type: string, listener: (event: unknown) => void): void
  append(...nodes: FakeElement[]): void
  replaceChildren(...nodes: FakeElement[]): void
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
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    listeners: new Map(),
    addEventListener: (type, listener) => node.listeners.set(type, listener),
    append: (...nodes) => {
      for (const child of nodes) {
        child.parent = node
        node.children.push(child)
      }
    },
    appendChild: (child) => node.append(child),
    replaceChildren: (...nodes) => {
      node.children = []
      node.append(...nodes)
    },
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
    reportPlaybackFailure: vi.fn(done),
    respondApproval: vi.fn(done)
  }

  const documentListeners = new Map<string, (event: unknown) => void>()
  vi.stubGlobal('document', {
    getElementById: element,
    createElement: fakeElement,
    addEventListener: (type: string, listener: (event: unknown) => void) => documentListeners.set(type, listener)
  })
  vi.stubGlobal('window', { addEventListener: vi.fn(), hermes })

  await import(/* @vite-ignore */ ENTRY)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const emit = (event: string, payload: unknown): void => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }
  const fire = (id: string, type: string, event: object = {}): void => element(id).listeners.get(type)?.(event)
  const key = (name: string): void => documentListeners.get('keydown')?.({ key: name })
  return { element, emit, fire, key, hermes }
}

type App = Awaited<ReturnType<typeof loadRenderer>>

function type(app: App, text: string): void {
  app.element('input').value = text
  app.fire('input', 'input')
}

/** 泡泡裡的「你：…」與回覆。 */
function bubble(app: App): { user: string; reply: string } {
  const [user, reply] = app.element('bubble').children
  return { user: user.hidden ? '' : user.textContent, reply: reply.textContent }
}

function speech(epoch: number, seq: number, text: string): object {
  return { epoch, seq, text, wav: new ArrayBuffer(4), durationMs: 100, fallback: false }
}

function silent(epoch: number, seq: number, text: string): object {
  return { epoch, seq, text, wav: null, durationMs: 0, fallback: true }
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

    app.emit('chat:sentence', silent(1, 0, '早安。'))

    expect(bubble(app).reply).toBe('早安。')
  })

  it('泡泡顯示使用者的話，有聲音的句子逐句累加', async () => {
    const app = await loadRenderer()
    app.emit('chat:user', { epoch: 1, text: '明天天氣如何？' })

    player.onPlayStart({ epoch: 1, seq: 0, text: '台北明天多雲。', durationMs: 100 })
    player.onPlayStart({ epoch: 1, seq: 1, text: '記得帶傘喔。', durationMs: 100 })

    expect(bubble(app)).toEqual({ user: '你：明天天氣如何？', reply: '台北明天多雲。記得帶傘喔。' })
  })

  it('無聲的句子等前面有聲音的句子播完才顯示', async () => {
    const app = await loadRenderer()
    app.emit('chat:user', { epoch: 1, text: '你好' })
    app.emit('chat:sentence', speech(1, 0, '第一句。'))
    player.busy = true

    app.emit('chat:sentence', silent(1, 1, '第二句。'))
    player.onPlayStart({ epoch: 1, seq: 0, text: '第一句。', durationMs: 100 })
    expect(bubble(app).reply).toBe('第一句。')

    player.busy = false
    player.onIdle()
    expect(bubble(app).reply).toBe('第一句。第二句。')
  })

  it('紀錄按鈕展開與收起，Esc 也能收起', async () => {
    const app = await loadRenderer()
    app.emit('chat:user', { epoch: 1, text: '第一輪' })
    app.emit('chat:sentence', silent(1, 0, '回覆一。'))
    app.emit('chat:clear', { epoch: 2 })
    app.emit('chat:user', { epoch: 2, text: '第二輪' })

    app.fire('log-toggle', 'click')
    const log = app.element('log')
    expect(log.hidden).toBe(false)
    expect(app.element('bubble').hidden).toBe(true)
    expect(log.children.map((turn) => turn.children.map((child) => child.textContent))).toEqual([
      ['你：第一輪', '回覆一。'],
      ['你：第二輪']
    ])

    app.key('Escape')
    expect(log.hidden).toBe(true)
    expect(app.element('bubble').hidden).toBe(false)
  })

  it('僅語音模式不顯示泡泡，紀錄照樣寫入', async () => {
    const app = await loadRenderer()
    app.emit('app:mode', 'voice')
    app.emit('chat:user', { epoch: 1, text: '你好' })
    player.onPlayStart({ epoch: 1, seq: 0, text: '你好呀。', durationMs: 100 })

    expect(app.element('bubble').hidden).toBe(true)
    app.fire('log-toggle', 'click')
    expect(app.element('log').children[0].children.map((child) => child.textContent)).toEqual(['你：你好', '你好呀。'])
  })

  it('串流片段在泡泡裡累加，打斷後重新開始', async () => {
    const app = await loadRenderer()

    app.emit('chat:delta', { epoch: 1, seq: 0, text: '今天天氣' })
    app.emit('chat:delta', { epoch: 1, seq: 0, text: '很好。' })
    expect(bubble(app).reply).toBe('今天天氣很好。')

    app.emit('chat:clear', { epoch: 2 })
    app.emit('chat:delta', { epoch: 2, seq: 0, text: '新的' })
    expect(bubble(app).reply).toBe('新的')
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

  it('播放失敗與卡住都回報 Main；只有失敗顯示在狀態列', async () => {
    const app = await loadRenderer()
    player.onStall({ epoch: 1, seq: 2 })
    expect(app.element('status').textContent).not.toContain('播放失敗')
    player.onError(new Error('解碼失敗'), { epoch: 1, seq: 3 })

    expect(app.hermes.reportPlaybackFailure.mock.calls).toEqual([
      [{ epoch: 1, seq: 2, kind: 'stall', message: '' }],
      [{ epoch: 1, seq: 3, kind: 'error', message: '解碼失敗' }]
    ])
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
