import { describe, expect, it } from 'vitest'
import type { LocalMcpToolContext, ToolDef } from '../../src/main/mcp/tools'
import {
  createLocalMcpTools,
  findTool,
  MAX_CLIPBOARD_CHARS,
  MAX_FILE_BYTES,
  MCP_TOOL_NAMES
} from '../../src/main/mcp/tools'
import type { ApprovalDecision } from '../../src/main/mcp/approval'
import { createFakeAdapters, createFakeApproval, createLocalConfig, fakePathResolver } from './fakes'

const WORKSPACE = '/work/notes'
const EXISTING = fakePathResolver({
  [WORKSPACE]: WORKSPACE,
  [`${WORKSPACE}/todo.md`]: `${WORKSPACE}/todo.md`
})

interface Harness {
  tools: ToolDef[]
  fake: ReturnType<typeof createFakeAdapters>
  approval: ReturnType<typeof createFakeApproval>
  bubbles: Array<{ title: string; detail: string }>
}

function harness(decision: ApprovalDecision = 'approved'): Harness {
  const fake = createFakeAdapters()
  const approval = createFakeApproval(decision)
  const bubbles: Array<{ title: string; detail: string }> = []
  const context: LocalMcpToolContext = {
    config: createLocalConfig(),
    adapters: fake.adapters,
    approval: approval.gate,
    pathResolver: EXISTING,
    onBubble: (title, detail) => bubbles.push({ title, detail })
  }
  return { tools: createLocalMcpTools(context), fake, approval, bubbles }
}

/** 取工具回傳的第一段文字。 */
function firstText(result: { content: unknown }): string {
  const [block] = result.content as Array<{ type: string; text?: string }>
  expect(block?.type).toBe('text')
  return block?.text ?? ''
}

describe('工具定義', () => {
  it('6 個工具齊全，名稱與 MCP_TOOL_NAMES 一致', () => {
    const { tools } = harness()
    expect(tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES])
    for (const name of MCP_TOOL_NAMES) expect(() => findTool(tools, name)).not.toThrow()
    expect(() => findTool(tools, 'local_exec_shell' as never)).toThrow('找不到工具')
  })

  it('每個工具都有說明與輸入 schema', () => {
    for (const tool of harness().tools) {
      expect(tool.description.length, tool.name).toBeGreaterThan(0)
      expect(tool.inputSchema, tool.name).toBeDefined()
    }
  })
})

describe('local_get_clipboard', () => {
  it('回傳剪貼簿文字', async () => {
    const { tools, fake } = harness()
    fake.clipboardText = '剛複製的一段中文'
    const result = await findTool(tools, 'local_get_clipboard').run({})
    expect(firstText(result)).toBe('剛複製的一段中文')
    expect(result.isError).toBeUndefined()
  })

  it('空剪貼簿也有明確回覆', async () => {
    const { tools } = harness()
    expect(firstText(await findTool(tools, 'local_get_clipboard').run({}))).toContain('剪貼簿是空的')
  })

  it('超過上限就截斷並說明', async () => {
    const { tools, fake } = harness()
    fake.clipboardText = 'a'.repeat(MAX_CLIPBOARD_CHARS + 100)
    const text = firstText(await findTool(tools, 'local_get_clipboard').run({}))
    expect(text.length).toBeLessThanOrEqual(MAX_CLIPBOARD_CHARS + 40)
    expect(text).toContain('已截斷')
  })

  it('輸入 schema：沒有參數以外的要求', () => {
    const schema = findTool(harness().tools, 'local_get_clipboard').inputSchema
    expect(schema.safeParse({}).success).toBe(true)
  })
})

describe('local_set_clipboard', () => {
  it('寫入剪貼簿並跳氣泡提示', async () => {
    const { tools, fake, bubbles } = harness()
    const result = await findTool(tools, 'local_set_clipboard').run({ text: '整理好的日文' })
    expect(fake.written).toEqual(['整理好的日文'])
    expect(bubbles).toEqual([{ title: '已寫入剪貼簿', detail: '共 6 字元' }])
    expect(firstText(result)).toContain('已寫入剪貼簿')
  })

  it('輸入 schema：空字串與超長都被擋', () => {
    const schema = findTool(harness().tools, 'local_set_clipboard').inputSchema
    expect(schema.safeParse({ text: '' }).success).toBe(false)
    expect(schema.safeParse({}).success).toBe(false)
    expect(schema.safeParse({ text: 'a'.repeat(MAX_CLIPBOARD_CHARS + 1) }).success).toBe(false)
    expect(schema.safeParse({ text: 'ok' }).success).toBe(true)
  })
})

describe('local_open_url_or_app', () => {
  it('http(s) 網址直接開', async () => {
    const { tools, fake } = harness()
    const result = await findTool(tools, 'local_open_url_or_app').run({ target: 'https://example.com/x' })
    expect(fake.openedUrls).toEqual(['https://example.com/x'])
    expect(fake.openedApps).toEqual([])
    expect(firstText(result)).toContain('已開啟網址')
  })

  it('白名單內的 App 用 openApp', async () => {
    const { tools, fake } = harness()
    const result = await findTool(tools, 'local_open_url_or_app').run({ target: 'Safari' })
    expect(fake.openedApps).toEqual(['Safari'])
    expect(firstText(result)).toContain('已開啟 App')
  })

  it('不在白名單的 App 被拒，也不呼叫 launcher', async () => {
    const { tools, fake } = harness()
    const result = await findTool(tools, 'local_open_url_or_app').run({ target: 'Terminal' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('APP_ALLOWLIST')
    expect(fake.openedApps).toEqual([])
    expect(fake.openedUrls).toEqual([])
  })

  it('file:// 這类协定被拒', async () => {
    const { tools, fake } = harness()
    const result = await findTool(tools, 'local_open_url_or_app').run({ target: 'file:///etc/passwd' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('http(s)')
    expect(fake.openedUrls).toEqual([])
  })

  it('輸入 schema：空目標與超長被擋', () => {
    const schema = findTool(harness().tools, 'local_open_url_or_app').inputSchema
    expect(schema.safeParse({ target: '' }).success).toBe(false)
    expect(schema.safeParse({}).success).toBe(false)
    expect(schema.safeParse({ target: 'a'.repeat(2049) }).success).toBe(false)
  })
})

describe('local_capture_screen', () => {
  it('使用者同意才截圖，回傳圖片區塊', async () => {
    const { tools, fake, approval } = harness('approved')
    const result = await findTool(tools, 'local_capture_screen').run({ reason: '想看我的畫面' })
    expect(fake.captured).toBe(1)
    expect(approval.prompts).toHaveLength(1)
    expect(approval.prompts[0]?.title).toContain('截圖')
    expect(approval.prompts[0]?.detail).toContain('想看我的畫面')
    const [image] = result.content as Array<{ type: string; mimeType?: string; data?: string }>
    expect(image?.type).toBe('image')
    expect(image?.mimeType).toBe('image/png')
  })

  it('沒有帶 reason 也問得到使用者', async () => {
    const { tools, approval } = harness('approved')
    await findTool(tools, 'local_capture_screen').run({})
    expect(approval.prompts[0]?.detail).toContain('主螢幕')
  })

  it('使用者拒絕 → 不截圖，回 isError', async () => {
    const { tools, fake } = harness('denied')
    const result = await findTool(tools, 'local_capture_screen').run({})
    expect(fake.captured).toBe(0)
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('拒絕')
  })

  it('逾時未確認 → 不截圖，回 isError', async () => {
    const { tools, fake } = harness('timeout')
    const result = await findTool(tools, 'local_capture_screen').run({})
    expect(fake.captured).toBe(0)
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('逾時')
  })

  it('輸入 schema：reason 可有可無、最長 200', () => {
    const schema = findTool(harness().tools, 'local_capture_screen').inputSchema
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ reason: 'r'.repeat(201) }).success).toBe(false)
    expect(schema.safeParse({ reason: 'ok' }).success).toBe(true)
  })
})

describe('local_read_workspace_file', () => {
  it('讀授權目錄內的文件', async () => {
    const { tools, fake } = harness()
    fake.fileText = 'todo 內容'
    const result = await findTool(tools, 'local_read_workspace_file').run({ path: 'todo.md' })
    expect(fake.readCalls).toEqual([{ path: `${WORKSPACE}/todo.md`, maxBytes: MAX_FILE_BYTES }])
    expect(firstText(result)).toBe('todo 內容')
  })

  it('traversal（../ 與絕對路徑）被拒，也不會碰文件系統', async () => {
    const { tools, fake } = harness()
    for (const bad of ['../../etc/passwd', '/etc/passwd', 'notes/../../secret']) {
      const result = await findTool(tools, 'local_read_workspace_file').run({ path: bad })
      expect(result.isError, bad).toBe(true)
    }
    expect(fake.readCalls).toEqual([])
  })

  it('symlink 跳出授權目錄被拒', async () => {
    const fake = createFakeAdapters()
    const approval = createFakeApproval('approved')
    const tools = createLocalMcpTools({
      config: createLocalConfig(),
      adapters: fake.adapters,
      approval: approval.gate,
      pathResolver: fakePathResolver({
        [WORKSPACE]: WORKSPACE,
        [`${WORKSPACE}/link`]: '/etc',
        [`${WORKSPACE}/link/passwd`]: '/etc/passwd'
      })
    })
    const result = await findTool(tools, 'local_read_workspace_file').run({ path: 'link/passwd' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('授權目錄')
    expect(fake.readCalls).toEqual([])
  })

  it('檔案不存在時回 isError', async () => {
    const { tools } = harness()
    const result = await findTool(tools, 'local_read_workspace_file').run({ path: 'nope.md' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('找不到')
  })

  it('adapter 回報截斷時附上說明', async () => {
    const { tools, fake } = harness()
    fake.fileText = 'x'.repeat(MAX_FILE_BYTES + 10)
    const text = firstText(await findTool(tools, 'local_read_workspace_file').run({ path: 'todo.md' }))
    expect(text).toContain('已截斷')
  })

  it('輸入 schema：空路徑被擋', () => {
    const schema = findTool(harness().tools, 'local_read_workspace_file').inputSchema
    expect(schema.safeParse({ path: '' }).success).toBe(false)
    expect(schema.safeParse({}).success).toBe(false)
  })
})

describe('local_notify', () => {
  it('發系統通知', async () => {
    const { tools, fake } = harness()
    const result = await findTool(tools, 'local_notify').run({ title: '標題', body: '內容' })
    expect(fake.notifications).toEqual([{ title: '標題', body: '內容' }])
    expect(firstText(result)).toContain('系統通知')
  })

  it('輸入 schema：標題必填且有長度上限', () => {
    const schema = findTool(harness().tools, 'local_notify').inputSchema
    expect(schema.safeParse({ title: 't', body: '' }).success).toBe(true)
    expect(schema.safeParse({ title: '', body: 'b' }).success).toBe(false)
    expect(schema.safeParse({ body: 'b' }).success).toBe(false)
    expect(schema.safeParse({ title: 't'.repeat(121), body: '' }).success).toBe(false)
    expect(schema.safeParse({ title: 't', body: 'b'.repeat(401) }).success).toBe(false)
  })
})