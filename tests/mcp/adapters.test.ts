/**
 * `src/main/mcp/adapters.ts` 的測試：這是唯一碰 electron 的一層，所以用 `vi.mock('electron')`
 * 把整個模組換成假的——不會載入真實 electron、不打網路、不讀模型。
 * 只有 `local_read_workspace_file` 的截斷行為需要真實檔案系統，用 `os.tmpdir()` 的暫檔測完就刪。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalMcpTools, findTool } from '../../src/main/mcp/tools'
import { createFakeAdapters, createFakeApproval, createLocalConfig } from './fakes'

const electronMock = vi.hoisted(() => {
  const state = {
    clipboardText: '',
    written: [] as string[],
    /** 設了就讓 `clipboard.writeText()` 失敗（Electron 45 回傳 Promise）。 */
    writeError: null as Error | null,
    externalUrls: [] as string[],
    openedPaths: [] as string[],
    /** `openPath()` 的回傳值：空字串＝成功。 */
    openPathResult: '',
    notifications: [] as Array<{ title: string; body: string }>,
    /** `existsSync()` 認為存在的路徑。 */
    exists: new Set<string>()
  }

  class FakeNotification {
    title: string
    body: string

    constructor(options: { title: string; body: string }) {
      this.title = options.title
      this.body = options.body
    }

    show(): void {
      state.notifications.push({ title: this.title, body: this.body })
    }
  }

  return {
    state,
    electron: {
      clipboard: {
        readText: async () => state.clipboardText,
        writeText: async (text: string) => {
          await Promise.resolve()
          if (state.writeError !== null) throw state.writeError
          state.written.push(text)
          state.clipboardText = text
        }
      },
      shell: {
        openExternal: async (url: string) => {
          state.externalUrls.push(url)
        },
        openPath: async (target: string) => {
          state.openedPaths.push(target)
          return state.openPathResult
        }
      },
      Notification: FakeNotification
    }
  }
})

vi.mock('electron', () => electronMock.electron)

// `existsSync` 換成可控制的版本：App 候選路徑要不要開，取決於檔案系統上有没有這個路徑。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: (target: string) => electronMock.state.exists.has(target) }
})

const {
  appPathCandidates,
  createAppLauncherAdapter,
  createClipboardAdapter,
  createNotifierAdapter,
  createWorkspaceReaderAdapter,
  decodeText
} = await import('../../src/main/mcp/adapters')

const { state } = electronMock

function resetState(): void {
  state.clipboardText = ''
  state.written.length = 0
  state.writeError = null
  state.externalUrls.length = 0
  state.openedPaths.length = 0
  state.openPathResult = ''
  state.notifications.length = 0
  state.exists.clear()
}

beforeEach(resetState)
afterEach(resetState)

describe('appPathCandidates', () => {
  it('完整路徑直接使用，不補 /Applications', () => {
    expect(appPathCandidates('/Applications/Notes.app')).toEqual(['/Applications/Notes.app'])
  })

  it('純名稱補上 macOS 的常見位置', () => {
    expect(appPathCandidates('Safari')).toEqual(['Safari', '/Applications/Safari.app', 'Safari.app'])
  })

  it('已有副檔名就不補', () => {
    expect(appPathCandidates('C:\\Windows\\notepad.exe')).toEqual(['C:\\Windows\\notepad.exe'])
  })
})

describe('decodeText', () => {
  it('一般文字原樣解碼', () => {
    expect(decodeText(Buffer.from('こんにちは'))).toBe('こんにちは')
  })

  it('開頭有 NUL 位元組就拒絕（二進位檔）', () => {
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from('text')])
    expect(() => decodeText(bytes)).toThrowError(/二進位檔/)
  })
})

describe('createClipboardAdapter', () => {
  it('讀寫都走 electron.clipboard', async () => {
    const adapter = createClipboardAdapter()
    state.clipboardText = '既有內容'
    expect(await adapter.readText()).toBe('既有內容')

    await adapter.writeText('新的內容')
    expect(state.written).toEqual(['新的內容'])
    expect(await adapter.readText()).toBe('新的內容')
  })

  it('寫入失敗時工具不能回報成功', async () => {
    state.writeError = new Error('剪貼簿被鎖住')
    const tools = createLocalMcpTools({
      config: createLocalConfig(),
      adapters: { ...createFakeAdapters().adapters, clipboard: createClipboardAdapter() },
      approval: createFakeApproval('approved').gate
    })
    // `createMcpServer` 會把擲出的錯誤轉成 `isError` 結果。
    await expect(findTool(tools, 'local_set_clipboard').run({ text: '新的內容' })).rejects.toThrow('剪貼簿被鎖住')
  })
})

describe('createNotifierAdapter', () => {
  it('建立並顯示系統通知', async () => {
    await createNotifierAdapter().show('標題', '內容')
    expect(state.notifications).toEqual([{ title: '標題', body: '內容' }])
  })
})

describe('createAppLauncherAdapter', () => {
  it('網址交給 shell.openExternal', async () => {
    await createAppLauncherAdapter().openUrl('https://example.com')
    expect(state.externalUrls).toEqual(['https://example.com'])
  })

  it('App 名稱只開存在的那個候選路徑', async () => {
    state.exists.add('/Applications/Safari.app')
    await createAppLauncherAdapter().openApp('Safari')
    expect(state.openedPaths).toEqual(['/Applications/Safari.app'])
  })

  it('沒有候選路徑存在時不開任何路徑，直接報錯', async () => {
    await expect(createAppLauncherAdapter().openApp('Ghost')).rejects.toThrowError(/開啟 App 失敗/)
    expect(state.openedPaths).toEqual([])
  })

  it('openPath 回報失敗時也報錯', async () => {
    state.exists.add('/Applications/Ghost.app')
    state.openPathResult = 'the path does not exist'
    await expect(createAppLauncherAdapter().openApp('Ghost')).rejects.toThrowError(/開啟 App 失敗/)
  })
})

describe('createWorkspaceReaderAdapter', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mcp-adapter-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('讀出檔案內容', async () => {
    const file = path.join(dir, 'note.txt')
    await writeFile(file, '筆記內容', 'utf8')
    expect(await createWorkspaceReaderAdapter().readText(file, 1024)).toEqual({
      text: '筆記內容',
      truncated: false
    })
  })

  it('超過上限就截斷並標記', async () => {
    const file = path.join(dir, 'big.txt')
    await writeFile(file, 'abcdefghij', 'utf8')
    const result = await createWorkspaceReaderAdapter().readText(file, 4)
    expect(result.truncated).toBe(true)
    expect(result.text).toBe('abcd')
  })

  it('檔案不存在時拋出 ENOENT（由工具層轉成拒絕訊息）', async () => {
    await expect(createWorkspaceReaderAdapter().readText(path.join(dir, 'nope.txt'), 16)).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })
})