/**
 * Local MCP Server（Streamable HTTP）：綁 `MCP_BIND_HOST:MCP_PORT`，先過 IP＋Bearer 驗證，再掛上 6 個工具。
 *
 * 這一層只管 HTTP、session 與生命週期；工具本身在 `tools.ts`，驗證在 `auth.ts`。
 * 紅線：只綁本機 wg IP（拒絕 `0.0.0.0`／`::`）；token 與 allowlist 只在 Main 使用，不往 Renderer 傳。
 */

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { LocalConfig, McpConfig } from '@shared/env-schema'
import type { McpStatus } from '@shared/ipc'
import type { Logger } from '@shared/log'
import { authenticate } from './auth'
import type { ApprovalGate } from './approval'
import type { PathResolver } from './guards'
import { createMcpServer, type LocalMcpToolContext, type McpAdapters } from './tools'

/** MCP 端點路徑；遠端 Hermes 的 `mcp_servers.desktop_pet.url` 要指到這裡。 */
export const MCP_ENDPOINT_PATH = '/mcp'

/** Streamable HTTP 的 session 標頭名稱（SDK 用這個名稱檢查）。 */
export const SESSION_ID_HEADER = 'mcp-session-id'

/** POST body 上限：MCP 的 JSON-RPC 訊息不會超過這個值。 */
const MAX_BODY_BYTES = 1024 * 1024

/** 這些位址不接受：MCP 只綁本機 wg IP（AGENTS.md 紅線 1、計畫 §1.6）。 */
const WILDCARD_HOSTS = new Set(['', '0.0.0.0', '::', '*'])

export interface LocalMcpServerOptions {
  mcp: McpConfig
  local: LocalConfig
  adapters: McpAdapters
  /** 截圖等動作的確認閘門；由 Main 接線到 UI。 */
  approval: ApprovalGate
  logger?: Logger
  /** 路徑解析器；測試注入假的就不會碰真實檔案系統。 */
  pathResolver?: PathResolver
  /** 狀態改變時回呼；Main 會接 `hub.send('app:mcp', status)`。 */
  onStatus?: (status: McpStatus) => void
}

export interface LocalMcpServer {
  /** 開始接聽；失敗（埠被佔、bind 位址不合法）會拋錯。 */
  start(): Promise<void>
  /** 關閉所有 session 與 HTTP 伺服器，並取消還在等的確認。 */
  stop(): Promise<void>
  /** 目前狀態，給 UI 顯示（`app:mcp`）。 */
  status(): McpStatus
  /** 目前活躍的 session 數（UI 與測試用）。 */
  sessionCount(): number
}

interface SessionEntry {
  server: ReturnType<typeof createMcpServer>
  transport: StreamableHTTPServerTransport
}

export type RouteDecision =
  | { action: 'reject'; status: number; message: string }
  | { action: 'new_session' }
  | { action: 'existing'; sessionId: string }
  | { action: 'unknown_session' }

/**
 * 純函式：依 HTTP 方法與 session 標頭決定這個請求要怎麼處理。
 * 沒有 session 標頭的 POST 視為新建 session（initialize），其他沒有 session 標頭的請求一律拒絕。
 */
export function decideRoute(
  method: string,
  sessionId: string | undefined,
  sessions: ReadonlySet<string>
): RouteDecision {
  if (sessionId !== undefined) {
    return sessions.has(sessionId) ? { action: 'existing', sessionId } : { action: 'unknown_session' }
  }
  if (method === 'POST') return { action: 'new_session' }
  return { action: 'reject', status: 400, message: 'Bad Request: Mcp-Session-Id header is required' }
}

/** JSON-RPC 初始化請求（可能是單則，也可能是批次）。 */
export function isInitializeRequest(body: unknown): boolean {
  if (Array.isArray(body)) return body.some((item) => isInitializeRequest(item))
  if (body === null || typeof body !== 'object') return false
  return (body as { method?: unknown }).method === 'initialize'
}

export type ReadBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: number; message: string }

/**
 * 讀 POST 的 JSON body（`IncomingMessage` 本身就是 async iterable）。
 * 超過上限就停，避免被塞大檔案吃光記憶體。
 */
export async function readJsonBody(source: AsyncIterable<Uint8Array | string>): Promise<ReadBodyResult> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of source) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > MAX_BODY_BYTES) return { ok: false, status: 413, message: 'Request body too large' }
    chunks.push(buffer)
  }
  if (total === 0) return { ok: false, status: 400, message: 'Empty request body' }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  } catch {
    return { ok: false, status: 400, message: 'Invalid JSON body' }
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  const first = Array.isArray(value) ? value[0] : value
  return first.length > 0 ? first : undefined
}

function writeJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null })
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function listen(server: HttpServer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolve()
    })
  })
}

export function createLocalMcpServer(options: LocalMcpServerOptions): LocalMcpServer {
  const sessions = new Map<string, SessionEntry>()
  const toolContext: LocalMcpToolContext = {
    config: options.local,
    adapters: options.adapters,
    approval: options.approval,
    logger: options.logger,
    pathResolver: options.pathResolver
  }

  let httpServer: HttpServer | null = null
  let current: McpStatus = { status: 'disabled', detail: '尚未啟動' }

  function setStatus(next: McpStatus): void {
    current = next
    options.onStatus?.(next)
  }

  async function closeEntry(entry: SessionEntry): Promise<void> {
    try {
      await entry.transport.close()
      await entry.server.close()
    } catch (error) {
      options.logger?.warn('關閉 MCP session 失敗', { error: errorMessage(error) })
    }
  }

  /** 開一個新 session：建 McpServer＋transport，initialize 完成時登記到 sessions。 */
  async function openSession(): Promise<SessionEntry> {
    const server = createMcpServer(toolContext)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, entry)
      }
    })
    const entry: SessionEntry = { server, transport }
    transport.onclose = () => {
      const sessionId = transport.sessionId
      if (sessionId !== undefined) sessions.delete(sessionId)
    }
    await server.connect(transport)
    return entry
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = authenticate(
      { authorization: headerValue(req.headers.authorization), remoteAddress: req.socket.remoteAddress },
      options.mcp
    )
    if (!auth.ok) {
      options.logger?.warn('拒絕 MCP 連線', { reason: auth.reason, ip: req.socket.remoteAddress })
      writeJsonError(res, auth.status, auth.message)
      return
    }

    const url = new URL(req.url ?? '/', `http://${headerValue(req.headers.host) ?? 'localhost'}`)
    if (url.pathname !== MCP_ENDPOINT_PATH) {
      writeJsonError(res, 404, `Not Found：本機 MCP 只接受 ${MCP_ENDPOINT_PATH}`)
      return
    }

    const decision = decideRoute(req.method ?? 'GET', headerValue(req.headers[SESSION_ID_HEADER]), new Set(sessions.keys()))
    if (decision.action === 'reject') {
      writeJsonError(res, decision.status, decision.message)
      return
    }
    if (decision.action === 'unknown_session') {
      writeJsonError(res, 404, 'Session not found')
      return
    }

    let parsedBody: unknown
    let entry: SessionEntry | undefined
    if (decision.action === 'new_session') {
      const body = await readJsonBody(req)
      if (!body.ok) {
        writeJsonError(res, body.status, body.message)
        return
      }
      // 沒有先 initialize 的 POST 不建立 session，避免沒人收的 transport 一直累積。
      if (!isInitializeRequest(body.value)) {
        writeJsonError(res, 400, 'Bad Request: Mcp-Session-Id header is required')
        return
      }
      parsedBody = body.value
      entry = await openSession()
    } else {
      entry = sessions.get(decision.sessionId)
      if (entry === undefined) {
        writeJsonError(res, 404, 'Session not found')
        return
      }
    }

    await entry.transport.handleRequest(req, res, parsedBody)
  }

  return {
    async start() {
      if (httpServer !== null) return
      const host = options.mcp.bindHost.trim()
      if (WILDCARD_HOSTS.has(host.toLowerCase())) {
        throw new Error(`MCP_BIND_HOST「${host}」不接受：本機 MCP 只綁本機 wg IP`)
      }

      const server = createServer((req, res) => {
        handleRequest(req, res).catch((error: unknown) => {
          options.logger?.error('處理 MCP 請求失敗', { error: errorMessage(error) })
          if (res.headersSent) res.end()
          else writeJsonError(res, 500, 'Internal Server Error')
        })
      })
      await listen(server, host, options.mcp.port)
      httpServer = server
      setStatus({ status: 'up', detail: `http://${host}:${options.mcp.port}${MCP_ENDPOINT_PATH}` })
      options.logger?.info('Local MCP 已啟動', { url: `http://${host}:${options.mcp.port}${MCP_ENDPOINT_PATH}` })
    },

    async stop() {
      options.approval.cancelAll()
      const entries = [...sessions.values()]
      sessions.clear()
      // 只在關閉時跑一次，關的是目前連著的 MCP session（本機收尾，失敗由 closeEntry 接住）。
      // ast-grep-ignore: hl2d-no-unbounded-promise-all
      await Promise.all(entries.map((entry) => closeEntry(entry)))

      const server = httpServer
      httpServer = null
      if (server !== null) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          // 關掉還開著的 SSE 串流，否則 stop() 會一直等。
          server.closeAllConnections?.()
        })
      }
      setStatus({ status: 'down', detail: '已停止' })
    },

    status() {
      return current
    },

    sessionCount() {
      return sessions.size
    }
  }
}