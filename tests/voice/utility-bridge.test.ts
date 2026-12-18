/**
 * `src/main/voice/utility-bridge.ts` 的測試。
 *
 * 這一層 import electron 的 `utilityProcess`，所以用 `vi.mock('electron')` 換成假的：
 * 不真的 fork 子程序、不載模型、不打網路，只驗三件事——
 * 訊息怎麼轉、一輪文字怎麼串、模式怎麼擋。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Hub } from '../../src/main/hub'
import type { Logger } from '../../src/shared/log'
import type { AppMode } from '../../src/shared/types'
import { TurnTranscript, createUtilityBridge, needsSpace } from '../../src/main/voice/utility-bridge'

type Listener = (arg: never) => void

const electronMock = vi.hoisted(() => {
  class FakeUtilityProcess {
    readonly listeners = new Map<string, Listener[]>()
    readonly posted: unknown[] = []
    killed = false

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? []
      list.push(listener)
      this.listeners.set(event, list)
      return this
    }

    postMessage(message: unknown): void {
      this.posted.push(message)
    }

    kill(): void {
      this.killed = true
    }

    /** 測試用：模擬子程序送出一封訊息（Electron 直接把訊息本體當 payload，沒有 `.data`）。 */
    deliver(message: unknown): void {
      for (const listener of this.listeners.get('message') ?? []) {
        (listener as (arg: unknown) => void)(message)
      }
    }

    /** 測試用：模擬子程序結束。 */
    finish(code: number): void {
      for (const listener of this.listeners.get('exit') ?? []) {
        (listener as (arg: number) => void)(code)
      }
    }
  }

  const state = {
    children: [] as FakeUtilityProcess[],
    options: [] as Array<Record<string, unknown>>
  }

  return {
    state,
    utilityProcess: {
      fork: (_script: string, _args: string[], options: Record<string, unknown>): FakeUtilityProcess => {
        const child = new FakeUtilityProcess()
        state.children.push(child)
        state.options.push(options)
        return child
      }
    }
  }
})

vi.mock('electron', () => electronMock)

const silentLog: Logger = { info: () => {}, warn: () => {}, error: () => {} }

interface SentEvent {
  event: string
  payload: unknown
}

function createHarness(mode: AppMode = 'full') {
  const sent: SentEvent[] = []
  const submitted: string[] = []
  const interrupted: number[] = []
  const hub = {
    send: (event: string, payload: unknown) => {
      sent.push({ event, payload })
    }
  } as unknown as Hub

  const bridge = createUtilityBridge({
    scriptPath: '/tmp/out/main/utility.js',
    modelsRoot: '/tmp/models',
    log: silentLog,
    systemLog: silentLog,
    hub,
    mode: () => mode,
    onSubmit: (text) => {
      submitted.push(text)
    },
    onBargeIn: () => {
      interrupted.push(interrupted.length)
    }
  })

  /** 送訊息給「子程序」，等同 utility 的 `process.parentPort.postMessage()`。 */
  const deliver = (message: unknown): void => {
    const child = electronMock.state.children.at(-1)
    if (child === undefined) throw new Error('尚未 start()，沒有子程序可以送訊息')
    child.deliver(message)
  }

  return { bridge, sent, submitted, interrupted, deliver }
}

/** 取最近一次送到 Renderer 的 `app:asr`。 */
function lastAsr(sent: SentEvent[]): { text: string; final: boolean } | null {
  for (let i = sent.length - 1; i >= 0; i -= 1) {
    if (sent[i].event === 'app:asr') return sent[i].payload as { text: string; final: boolean }
  }
  return null
}

beforeEach(() => {
  electronMock.state.children.length = 0
  electronMock.state.options.length = 0
})

// ── 純函式 ────────────────────────────────────────────────

describe('needsSpace', () => {
  it('兩側都是中文就不補空白', () => {
    expect(needsSpace('幫我查', '一下')).toBe(false)
  })

  it('有一邊是英文或數字才補空白', () => {
    expect(needsSpace('查詢', 'GitHub')).toBe(true)
    expect(needsSpace('版本', '3')).toBe(true)
    expect(needsSpace('python', '的')).toBe(true)
  })

  it('任一邊是空字串就不補', () => {
    expect(needsSpace('', '文字')).toBe(false)
    expect(needsSpace('文字', '')).toBe(false)
  })
})

describe('TurnTranscript', () => {
  it('同一輪的多句中文直接相連', () => {
    const transcript = new TurnTranscript()
    transcript.append('幫我查一下')
    transcript.append('台北的天氣')
    expect(transcript.preview()).toBe('幫我查一下台北的天氣')
  })

  it('摻到英文時補空白', () => {
    const transcript = new TurnTranscript()
    transcript.append('幫我開')
    transcript.append('GitHub')
    expect(transcript.preview()).toBe('幫我開 GitHub')
  })

  it('部分結果只覆蓋尾巴，動不到已定稿的句子', () => {
    const transcript = new TurnTranscript()
    transcript.append('今天')
    transcript.setPartial('明天')
    expect(transcript.preview()).toBe('今天明天')
    transcript.setPartial('台')
    expect(transcript.preview()).toBe('今天台')
  })

  it('append 會收掉未定稿的尾巴', () => {
    const transcript = new TurnTranscript()
    transcript.setPartial('半句')
    transcript.append('整句')
    expect(transcript.preview()).toBe('整句')
  })

  it('空白與純空格不進收集器', () => {
    const transcript = new TurnTranscript()
    transcript.append('   ')
    transcript.append('')
    expect(transcript.take()).toBeNull()
  })

  it('take 結算後清空，再收不會混到舊字', () => {
    const transcript = new TurnTranscript()
    transcript.append('第一輪')
    expect(transcript.take()).toBe('第一輪')
    expect(transcript.take()).toBeNull()
    transcript.append('第二輪')
    expect(transcript.preview()).toBe('第二輪')
  })
})

// ── 中繼層 ────────────────────────────────────────────────

describe('utility bridge', () => {
  it('start() 只 fork 一次，模型根目錄用環境變數傳下去', () => {
    const { bridge } = createHarness()
    bridge.start()
    bridge.start()
    expect(electronMock.state.children).toHaveLength(1)
    expect(electronMock.state.options[0]).toMatchObject({ serviceName: 'hermes-voice' })
    expect(electronMock.state.options[0]['env']).toMatchObject({ HERMES_MODELS_ROOT: '/tmp/models' })
    expect(bridge.running).toBe(true)
  })

  it('子程序還沒起來時 feed() 不會炸、也不會送', () => {
    const { bridge } = createHarness()
    expect(() => bridge.feed(new Float32Array([0.1, 0.2]))).not.toThrow()
  })

  it('full 模式把 pcm 轉給 utility', () => {
    const { bridge } = createHarness('full')
    bridge.start()
    const samples = new Float32Array([0.1, 0.2])
    bridge.feed(samples)
    expect(electronMock.state.children[0].posted).toEqual([{ type: 'pcm', samples }])
  })

  it('靜音待機模式不收音：麥克風開著但不送音訊', () => {
    const { bridge } = createHarness('muted')
    bridge.start()
    bridge.feed(new Float32Array([0.1]))
    expect(electronMock.state.children[0].posted).toEqual([])
  })

  it('格式不符的 pcm 直接丟掉，不進推論', () => {
    const { bridge } = createHarness()
    bridge.start()
    bridge.feed({ nope: true } as unknown as Float32Array)
    expect(electronMock.state.children[0].posted).toEqual([])
  })

  it('bargeIn() 清收集器並通知 utility', () => {
    const { bridge, sent, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: '講到一半', segment: 0 })
    expect(lastAsr(sent)).toEqual({ text: '講到一半', final: false })

    bridge.bargeIn()
    expect(electronMock.state.children[0].posted).toEqual([{ type: 'barge-in' }])
    expect(lastAsr(sent)).toEqual({ text: '', final: true })
  })

  it('stop() 送 stop 給 utility', () => {
    const { bridge } = createHarness()
    bridge.start()
    bridge.stop()
    expect(electronMock.state.children[0].posted).toEqual([{ type: 'stop' }])
  })

  it('dispose() 關掉子程序，之後 running 是 false', () => {
    const { bridge } = createHarness()
    bridge.start()
    bridge.dispose()
    expect(electronMock.state.children[0].killed).toBe(true)
    expect(bridge.running).toBe(false)
  })

  it('邊講邊出字：partial 與 final 都送 app:asr，輪次結束前不結算', () => {
    const { bridge, sent, submitted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:partial', text: '幫我', segment: 0 })
    deliver({ type: 'asr:partial', text: '幫我查', segment: 0 })
    deliver({ type: 'asr:final', text: '幫我查', segment: 0 })
    deliver({ type: 'asr:final', text: '一下台北的天氣', segment: 1 })

    expect(lastAsr(sent)).toEqual({ text: '幫我查一下台北的天氣', final: false })
    expect(submitted).toEqual([])
  })

  it('turn:complete 把整輪文字一次送出，並標記 final', () => {
    const { bridge, sent, submitted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: '幫我查', segment: 0 })
    deliver({ type: 'asr:final', text: '一下台北的天氣', segment: 1 })
    deliver({ type: 'turn:complete', reason: 'model', probability: 0.9 })

    expect(submitted).toEqual(['幫我查一下台北的天氣'])
    expect(lastAsr(sent)).toEqual({ text: '幫我查一下台北的天氣', final: true })
  })

  it('中英混說時整輪文字會補空白', () => {
    const { bridge, submitted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: '幫我開', segment: 0 })
    deliver({ type: 'asr:final', text: 'GitHub', segment: 1 })
    deliver({ type: 'turn:complete', reason: 'model', probability: 0.8 })
    expect(submitted).toEqual(['幫我開 GitHub'])
  })

  it('cancelled 的輪次不送 Hermes（打斷後舊內容一律丟棄）', () => {
    const { bridge, submitted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: '講到一半', segment: 0 })
    deliver({ type: 'turn:complete', reason: 'cancelled', probability: null })
    expect(submitted).toEqual([])
  })

  it('沒有文字的輪次不送 Hermes', () => {
    const { bridge, submitted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'turn:complete', reason: 'too-short', probability: null })
    expect(submitted).toEqual([])
  })

  it('靜音待機模式不送 Hermes，只把辨識文字清空', () => {
    const { bridge, sent, submitted, deliver } = createHarness('muted')
    bridge.start()
    deliver({ type: 'asr:final', text: '無視我', segment: 0 })
    deliver({ type: 'turn:complete', reason: 'model', probability: 0.9 })
    expect(submitted).toEqual([])
    expect(sent).toEqual([{ event: 'app:asr', payload: { text: '', final: true } }])
  })

  it('模型缺席的 error 轉成 app:error', () => {
    const { bridge, sent, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'error', stage: 'asr', message: '找不到 ASR 模型', fatal: false })
    expect(sent).toEqual([{ event: 'app:error', payload: { message: '語音引擎（asr）：找不到 ASR 模型' } }])
  })

  it('message 事件的 payload 就是訊息本體，不拆 .data', () => {
    const { bridge, sent, deliver } = createHarness()
    bridge.start()
    // Electron 45 實測：UtilityProcess 直接把訊息本體當 'message' 的 payload。
    // 多拆一層 `.data` 會讓 ready／error／asr:* 全部無聲消失（log 只剩 "undefined"）。
    deliver({ type: 'asr:partial', text: '你好', segment: 0 })
    expect(lastAsr(sent)).toEqual({ text: '你好', final: false })
  })

  it('持續人聲觸發 Barge-in，但不動收音狀態', () => {
    const { bridge, sent, interrupted, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'speech:sustained', atMs: 1000, speechMs: 200 })

    expect(interrupted).toHaveLength(1)
    // 收音狀態不重置：使用者正在講的這句話要留下來變成下一輪輸入。
    expect(electronMock.state.children[0].posted).toEqual([])
    // 打斷本身不發事件給 Renderer：cue 與 chat:clear 由 speech.interrupt() 負責。
    expect(sent).toEqual([])
  })

  it('格式不符的訊息被丟掉，不會污染 Renderer', () => {
    const { bridge, sent, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: 42, segment: 0 })
    deliver('完全是壞東西')
    expect(sent).toEqual([])
  })

  it('子程序掛掉時清狀態並回報，之後可以重新 start', () => {
    const { bridge, sent, deliver } = createHarness()
    bridge.start()
    deliver({ type: 'asr:final', text: '來得及嗎', segment: 0 })
    electronMock.state.children[0].finish(1)

    expect(bridge.running).toBe(false)
    expect(sent.at(-1)).toEqual({ event: 'app:error', payload: { message: '語音引擎結束（代碼 1）' } })

    bridge.start()
    expect(electronMock.state.children).toHaveLength(2)
  })
})