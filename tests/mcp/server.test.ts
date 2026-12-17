import { Readable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import {
  createLocalMcpServer,
  decideRoute,
  isInitializeRequest,
  readJsonBody,
  MCP_ENDPOINT_PATH,
  type LocalMcpServerOptions
} from '../../src/main/mcp/server'
import { createMcpServer, MCP_TOOL_NAMES, type LocalMcpToolContext } from '../../src/main/mcp/tools'
import type { McpConfig, LocalConfig } from '@shared/env-schema'
import { createFakeAdapters, createFakeApproval, createLocalConfig, fakePathResolver } from './fakes'

const WORKSPACE = '/work/notes'

function mcpConfig(): McpConfig {
  return { bindHost: '10.8.0.1', port: 8765, bearerToken: 'token', allowedIps: ['10.8.0.2'] }
}

describe('decideRoute', () => {
  const known = new Set(['session-a'])

  it('沒有 session 標頭的 POST 視為新建 session', () => {
    expect(decideRoute('POST', undefined, known)).toEqual({ action: 'new_session' })
  })

  it('沒有 session 標頭的其他方法被拒', () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const decision = decideRoute(method, undefined, known)
      expect(decision.action, method).toBe('reject')
      if (decision.action !== 'reject') continue
      expect(decision.status).toBe(400)
    }
  })

  it('已知 session 走既有 transport', () => {
    expect(decideRoute('POST', 'session-a', known)).toEqual({ action: 'existing', sessionId: 'session-a' })
    expect(decideRoute('GET', 'session-a', known)).toEqual({ action: 'existing', sessionId: 'session-a' })
  })

  it('不认識的 session 回 unknown_session（404）', () => {
    expect(decideRoute('POST', 'session-z', known)).toEqual({ action: 'unknown_session' })
  })
})

describe('isInitializeRequest', () => {
  it('认得 initialize，其他方法與乱数都不认', () => {
    expect(isInitializeRequest({ method: 'initialize', params: {} })).toBe(true)
    expect(isInitializeRequest({ method: 'tools/list' })).toBe(false)
    expect(isInitializeRequest([{ method: 'initialize' }, { method: 'tools/list' }])).toBe(true)
    expect(isInitializeRequest([{ method: 'tools/list' }])).toBe(false)
    expect(isInitializeRequest(null)).toBe(false)
    expect(isInitializeRequest('initialize')).toBe(false)
    expect(isInitializeRequest(undefined)).toBe(false)
  })
})

describe('readJsonBody', () => {
  function source(...chunks: string[]): AsyncIterable<string> {
    return Readable.toWeb(Readable.from(chunks)) as unknown as AsyncIterable<string>
  }

  it('讀得到 JSON', async () => {
    const result = await readJsonBody(source('{"jsonrpc":"2.0","method":"initialize"}'))
    expect(result).toEqual({ ok: true, value: { jsonrpc: '2.0', method: 'initialize' } })
  })

  it('空 body 與坏 JSON 都有明確錯誤', async () => {
    expect((await readJsonBody(source())).ok).toBe(false)
    const bad = await readJsonBody(source('{not json'))
    expect(bad.ok).toBe(false)
    if (bad.ok) return
    expect(bad.status).toBe(400)
  })

  it('超過 1 MB 就停，不再讀下去', async () => {
    const huge = 'a'.repeat(1024 * 1024 + 16)
    const result = await readJsonBody(source(huge))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.status).toBe(413)
  })
})

describe('createLocalMcpServer', () => {
  function options(): LocalMcpServerOptions {
    return {
      mcp: mcpConfig(),
      local: createLocalConfig(),
      adapters: createFakeAdapters().adapters,
      approval: createFakeApproval('approved').gate,
      pathResolver: fakePathResolver({ [WORKSPACE]: WORKSPACE })
    }
  }

  it('還沒启动時状态是 disabled', () => {
    const server = createLocalMcpServer(options())
    expect(server.status()).toEqual({ status: 'disabled', detail: '尚未啟動' })
    expect(server.sessionCount()).toBe(0)
  })

  it('MCP_BIND_HOST 是 0.0.0.0／:: 時拒絕启动（不绑全部接口）', async () => {
    for (const host of ['0.0.0.0', '::', '*']) {
      const server = createLocalMcpServer({ ...options(), mcp: { ...mcpConfig(), bindHost: host } })
      await expect(server.start(), host).rejects.toThrow('只綁本機 wg IP')
      expect(server.status().status).toBe('disabled')
    }
  })

  it('沒启动也能 stop（不會喷錯）', async () => {
    const server = createLocalMcpServer(options())
    await expect(server.stop()).resolves.toBeUndefined()
  })
})

describe('MCP 工具（in-memory transport，不綁埠、不打網路）', () => {
  async function connectedClient(decision: 'approved' | 'denied' = 'approved'): Promise<Client> {
    const fake = createFakeAdapters()
    const context: LocalMcpToolContext = {
      config: createLocalConfig(),
      adapters: fake.adapters,
      approval: createFakeApproval(decision).gate,
      pathResolver: fakePathResolver({
        [WORKSPACE]: WORKSPACE,
        [`${WORKSPACE}/todo.md`]: `${WORKSPACE}/todo.md`
      })
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await createMcpServer(context).connect(serverTransport)
    const client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} })
    await client.connect(clientTransport)
    return client
  }

  function textOf(result: unknown): string {
    const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? []
    return content.map((block) => block.text ?? '').join('\n')
  }

  it('listTools 列出 6 個工具，名稱與 MCP_TOOL_NAMES 一致', async () => {
    const client = await connectedClient()
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort())
    for (const tool of tools) expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(0)
    await client.close()
  })

  it('callTool 可以讀写剪贴簿、發通知、开白名單內的 App', async () => {
    const client = await connectedClient()
    const set = await client.callTool({ name: 'local_set_clipboard', arguments: { text: 'こんにちは' } })
    expect((set as { isError?: boolean }).isError).toBeFalsy()
    expect(textOf(set)).toContain('已寫入剪貼簿')

    const got = await client.callTool({ name: 'local_get_clipboard', arguments: {} })
    expect(textOf(got)).toContain('こんにちは')

    const notify = await client.callTool({ name: 'local_notify', arguments: { title: '標題', body: '內容' } })
    expect(textOf(notify)).toContain('系統通知')

    const app = await client.callTool({ name: 'local_open_url_or_app', arguments: { target: 'Notes' } })
    expect(textOf(app)).toContain('已開啟 App')
    await client.close()
  })

  it('輸入不合 schema 時回 isError，不會打到 adapter', async () => {
    const client = await connectedClient()
    const empty = await client.callTool({ name: 'local_set_clipboard', arguments: { text: '' } })
    expect((empty as { isError?: boolean }).isError).toBe(true)

    const missing = await client.callTool({ name: 'local_notify', arguments: { body: 'only body' } })
    expect((missing as { isError?: boolean }).isError).toBe(true)

    const badPath = await client.callTool({
      name: 'local_read_workspace_file',
      arguments: { path: '../../../etc/passwd' }
    })
    expect((badPath as { isError?: boolean }).isError).toBe(true)
    expect(textOf(badPath)).toContain('拒絕讀取')
    await client.close()
  })

  it('不在白名單的 App 與 file:// 都被拒', async () => {
    const client = await connectedClient()
    const denied = await client.callTool({ name: 'local_open_url_or_app', arguments: { target: 'Terminal' } })
    expect((denied as { isError?: boolean }).isError).toBe(true)
    const fileUrl = await client.callTool({
      name: 'local_open_url_or_app',
      arguments: { target: 'file:///etc/passwd' }
    })
    expect((fileUrl as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it('截圖要经過確认：同意才回圖片，拒絕回 isError', async () => {
    const approved = await connectedClient('approved')
    const shot = await approved.callTool({ name: 'local_capture_screen', arguments: { reason: '看一下' } })
    const blocks = (shot as { content: Array<{ type?: string }> }).content
    expect(blocks.some((block) => block.type === 'image')).toBe(true)
    await approved.close()

    const denied = await connectedClient('denied')
    const rejected = await denied.callTool({ name: 'local_capture_screen', arguments: {} })
    expect((rejected as { isError?: boolean }).isError).toBe(true)
    expect(textOf(rejected)).toContain('拒絕')
    await denied.close()
  })

  it('讀授權目錄內的文件正常，symlink 跳出就被拒', async () => {
    const fake = createFakeAdapters()
    const context: LocalMcpToolContext = {
      config: createLocalConfig(),
      adapters: fake.adapters,
      approval: createFakeApproval('approved').gate,
      pathResolver: fakePathResolver({
        [WORKSPACE]: WORKSPACE,
        [`${WORKSPACE}/todo.md`]: `${WORKSPACE}/todo.md`,
        [`${WORKSPACE}/link`]: '/etc',
        [`${WORKSPACE}/link/passwd`]: '/etc/passwd'
      })
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await createMcpServer(context).connect(serverTransport)
    const client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} })
    await client.connect(clientTransport)

    const ok = await client.callTool({ name: 'local_read_workspace_file', arguments: { path: 'todo.md' } })
    expect(fake.readCalls).toEqual([{ path: `${WORKSPACE}/todo.md`, maxBytes: 262144 }])
    expect(textOf(ok)).toContain('筆記內容')

    const escaped = await client.callTool({
      name: 'local_read_workspace_file',
      arguments: { path: 'link/passwd' }
    })
    expect((escaped as { isError?: boolean }).isError).toBe(true)
    expect(fake.readCalls).toHaveLength(1)
    await client.close()
  })
})

describe('MCP 端點設定', () => {
  it('端點路徑是 /mcp，Hermes 的 mcp_servers.url 要指到這里', () => {
    expect(MCP_ENDPOINT_PATH).toBe('/mcp')
  })

  it('local 設定只用到 workspaceDir 與 appAllowlist', () => {
    const local: LocalConfig = { workspaceDir: WORKSPACE, appAllowlist: ['Safari'] }
    expect(Object.keys(local).sort()).toEqual(['appAllowlist', 'workspaceDir'])
  })
})