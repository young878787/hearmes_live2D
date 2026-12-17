/**
 * 6 個本機 MCP 工具的定義（總體計畫 §4）：名稱、說明、輸入 schema 與實際副作用。
 *
 * 副作用全部走注入的 adapter（剪貼簿、截圖、系統通知、開啟 App、讀檔），
 * 這一層不 import electron、不打網路，所以測試可以全離線。
 * `createMcpServer()` 把這些工具掛到 SDK 的 `McpServer`；HTTP／transport 在 `server.ts`。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { $ZodType } from 'zod/v4/core'
import type { LocalConfig } from '@shared/env-schema'
import type { Logger } from '@shared/log'
import type { ApprovalGate } from './approval'
import { checkAppAllowlist, PathGuardError, resolveWithin, type PathResolver } from './guards'

/** 6 個工具名稱，順序即 `tools/list` 的順序；遠端 Hermes 的 `tools.include` 也列這些。 */
export const MCP_TOOL_NAMES = [
  'local_get_clipboard',
  'local_set_clipboard',
  'local_open_url_or_app',
  'local_capture_screen',
  'local_read_workspace_file',
  'local_notify'
] as const

export type McpToolName = (typeof MCP_TOOL_NAMES)[number]

/** MCP 伺服器身分（`initialize` 回報給遠端）。 */
export const LOCAL_MCP_SERVER_INFO = { name: 'hearmes-live2d-local', version: '0.1.0' } as const

/** 剪貼簿與檔案的大小上限：避免一次灌爆遠端的模型視窗。 */
export const MAX_CLIPBOARD_CHARS = 20_000
export const MAX_FILE_BYTES = 256 * 1024
export const MAX_NOTIFY_TITLE_CHARS = 120
export const MAX_NOTIFY_BODY_CHARS = 400
export const MAX_OPEN_TARGET_CHARS = 2048
export const MAX_FILE_PATH_CHARS = 1024

// ── 副作用 adapter：全部由 Main 注入，工具層只呼叫介面 ──────────────────

export interface ClipboardAdapter {
  /** 讀剪貼簿文字；空剪貼簿回傳空字串。 */
  readText(): Promise<string>
  writeText(text: string): Promise<void>
}

export interface ScreenshotCapture {
  /** PNG 的 base64（不含 `data:` 前綴）。 */
  base64: string
  width: number
  height: number
}

export interface ScreenshotAdapter {
  /** 擷取主螢幕。 */
  capturePng(): Promise<ScreenshotCapture>
}

export interface NotifierAdapter {
  /** 發系統通知（macOS 原生通知／Windows toast）。 */
  show(title: string, body: string): Promise<void>
}

export interface AppLauncherAdapter {
  openUrl(url: string): Promise<void>
  /** 開啟本機 App（名稱、bundle id 或可執行檔路徑）。 */
  openApp(target: string): Promise<void>
}

export interface WorkspaceReadResult {
  text: string
  /** 超過 `maxBytes` 已截斷。 */
  truncated: boolean
}

export interface WorkspaceReaderAdapter {
  /** 讀取「已解析過」的絕對路徑；`maxBytes` 以內的內容，超過就截斷。 */
  readText(absolutePath: string, maxBytes: number): Promise<WorkspaceReadResult>
}

export interface McpAdapters {
  clipboard: ClipboardAdapter
  screenshot: ScreenshotAdapter
  notifier: NotifierAdapter
  launcher: AppLauncherAdapter
  workspace: WorkspaceReaderAdapter
}

export interface LocalMcpToolContext {
  /** `WORKSPACE_DIR` 與 `APP_ALLOWLIST`。 */
  config: LocalConfig
  adapters: McpAdapters
  /** 需要放行的工具（截圖）透過它等使用者同意。 */
  approval: ApprovalGate
  logger?: Logger
  /** 路徑解析器；測試注入假的就不會碰真實檔案系統。 */
  pathResolver?: PathResolver
  /** 跳 Live2D 氣泡提示（例如寫入剪貼簿後）；沒接線就忽略。 */
  onBubble?: (title: string, detail: string) => void
}

// ── 工具定義 ────────────────────────────────────────────────────────

/**
 * 一個工具：名稱、說明、annotations、輸入 schema 與執行函式。
 * `S` 是它自己的 zod schema，`run` 的參數由同一份 schema 推導，所以定義與驗證不會不同步。
 * 預設的 `S` 用 zod 的 `ZodType`（有 `safeParse`），讓測試與接線可以直接取 schema 驗證。
 */
export interface ToolDef<S extends $ZodType = z.ZodType> {
  name: McpToolName
  description: string
  annotations: ToolAnnotations
  inputSchema: S
  run(args: z.output<S>): Promise<CallToolResult>
}

function defineTool<S extends $ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(text: string, maxChars: number, unit: string): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n（已截斷，原本 ${text.length} ${unit}，上限 ${maxChars}）`
}

/** 6 個工具的定義；接線時用 `createLocalMcpTools()`，測試也可直接取用。 */
export function createLocalMcpTools(context: LocalMcpToolContext): ToolDef[] {
  const { adapters, config } = context
  const resolve = context.pathResolver

  const getClipboard = defineTool({
    name: 'local_get_clipboard',
    description: '讀取本機剪貼簿的文字（例如「幫我翻譯剛複製的內容」）。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: z.object({}),
    run: async () => {
      const raw = await adapters.clipboard.readText()
      if (raw.length === 0) return textResult('（剪貼簿是空的）')
      return textResult(truncate(raw, MAX_CLIPBOARD_CHARS, '字元'))
    }
  })

  const setClipboard = defineTool({
    name: 'local_set_clipboard',
    description: '把整理好的文字寫入本機剪貼簿。',
    annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: z.object({ text: z.string().min(1).max(MAX_CLIPBOARD_CHARS) }),
    run: async ({ text }) => {
      await adapters.clipboard.writeText(text)
      context.onBubble?.('已寫入剪貼簿', `共 ${text.length} 字元`)
      return textResult(`已寫入剪貼簿（${text.length} 字元）`)
    }
  })

  const openUrlOrApp = defineTool({
    name: 'local_open_url_or_app',
    description: '開啟指定網址，或開啟白名單內的本機 App。',
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: z.object({ target: z.string().min(1).max(MAX_OPEN_TARGET_CHARS) }),
    run: async ({ target }) => {
      const check = checkAppAllowlist(target, config.appAllowlist)
      if (!check.allowed) return errorResult(check.message)
      if (check.kind === 'url') {
        await adapters.launcher.openUrl(check.url)
        return textResult(`已開啟網址：${check.url}`)
      }
      await adapters.launcher.openApp(check.target)
      return textResult(`已開啟 App：${check.target}`)
    }
  })

  const captureScreen = defineTool({
    name: 'local_capture_screen',
    description: '擷取主螢幕畫面，供遠端多模態模型分析。執行前會先請使用者確認。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: z.object({ reason: z.string().max(200).optional() }),
    run: async ({ reason }) => {
      const decision = await context.approval.confirm({
        title: '要截圖嗎？',
        detail: reason === undefined ? '遠端要求擷取主螢幕畫面' : `遠端要求截圖：${reason}`
      })
      if (decision !== 'approved') {
        const label = decision === 'timeout' ? '逾時未確認' : '使用者拒絕'
        return errorResult(`截圖已取消（${label}）`)
      }
      const shot = await adapters.screenshot.capturePng()
      return {
        content: [
          { type: 'image', data: shot.base64, mimeType: 'image/png' },
          { type: 'text', text: `主螢幕截圖 ${shot.width}×${shot.height}` }
        ]
      }
    }
  })

  const readWorkspaceFile = defineTool({
    name: 'local_read_workspace_file',
    description: '讀取授權資料夾（WORKSPACE_DIR）內的文字檔。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: z.object({ path: z.string().min(1).max(MAX_FILE_PATH_CHARS) }),
    run: async ({ path: requested }) => {
      let absolute: string
      try {
        absolute = await resolveWithin(config.workspaceDir, requested, resolve)
      } catch (error) {
        if (error instanceof PathGuardError) return errorResult(`拒絕讀取：${error.message}`)
        throw error
      }
      const { text, truncated } = await adapters.workspace.readText(absolute, MAX_FILE_BYTES)
      const note = truncated ? `\n（已截斷到 ${MAX_FILE_BYTES} 位元組）` : ''
      return textResult(text + note)
    }
  })

  const notify = defineTool({
    name: 'local_notify',
    description: '發送本機系統通知。',
    annotations: { idempotentHint: false },
    inputSchema: z.object({
      title: z.string().min(1).max(MAX_NOTIFY_TITLE_CHARS),
      body: z.string().max(MAX_NOTIFY_BODY_CHARS)
    }),
    run: async ({ title, body }) => {
      await adapters.notifier.show(title, body)
      return textResult('已發送系統通知')
    }
  })

  return [getClipboard, setClipboard, openUrlOrApp, captureScreen, readWorkspaceFile, notify]
}

/** 依名稱取工具；找不到就拋錯（`MCP_TOOL_NAMES` 與實作不同步時會在第一時間炸）。 */
export function findTool(tools: readonly ToolDef[], name: McpToolName): ToolDef {
  const found = tools.find((tool) => tool.name === name)
  if (found === undefined) throw new Error(`找不到工具：${name}`)
  return found
}

/**
 * 建一個掛好 6 個工具的 `McpServer`。
 * handler 外面包一層 try/catch：任何 adapter 失敗都轉成 `isError` 結果，不讓 MCP 連線掛掉。
 */
export function createMcpServer(context: LocalMcpToolContext): McpServer {
  const server = new McpServer(LOCAL_MCP_SERVER_INFO, { capabilities: { tools: {} } })
  for (const tool of createLocalMcpTools(context)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations },
      async (args) => {
        try {
          return await tool.run(args)
        } catch (error) {
          context.logger?.error(`工具 ${tool.name} 失敗`, { error: errorMessage(error) })
          return errorResult(`工具 ${tool.name} 執行失敗，請查看本機 log`)
        }
      }
    )
  }
  return server
}