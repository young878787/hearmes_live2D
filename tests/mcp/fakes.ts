/**
 * `tests/mcp` 共用的假物件：全部離線——不碰檔案系統、不綁埠、不打網路、不載入 electron。
 */

import type { LocalConfig } from '@shared/env-schema'
import type { PathResolver } from '../../src/main/mcp/guards'
import type {
  AppLauncherAdapter,
  ClipboardAdapter,
  McpAdapters,
  NotifierAdapter,
  ScreenshotAdapter,
  WorkspaceReaderAdapter
} from '../../src/main/mcp/tools'
import type { ApprovalDecision, ApprovalGate, ApprovalPrompt } from '../../src/main/mcp/approval'

export interface FakeAdapters {
  /** 測試可改：剪貼簿內容、讀檔內容。 */
  clipboardText: string
  fileText: string
  /** 呼叫記錄。 */
  written: string[]
  captured: number
  notifications: Array<{ title: string; body: string }>
  openedUrls: string[]
  openedApps: string[]
  readCalls: Array<{ path: string; maxBytes: number }>
  adapters: McpAdapters
}

export function createFakeAdapters(): FakeAdapters {
  const fake: FakeAdapters = {
    clipboardText: '',
    fileText: '筆記內容',
    written: [],
    captured: 0,
    notifications: [],
    openedUrls: [],
    openedApps: [],
    readCalls: [],
    adapters: {} as McpAdapters
  }

  const clipboard: ClipboardAdapter = {
    readText: async () => fake.clipboardText,
    writeText: async (text) => {
      fake.written.push(text)
      fake.clipboardText = text
    }
  }

  const screenshot: ScreenshotAdapter = {
    capturePng: async () => {
      fake.captured += 1
      return { base64: 'iVBORw0KGgo=', width: 1920, height: 1080 }
    }
  }

  const notifier: NotifierAdapter = {
    show: async (title, body) => {
      fake.notifications.push({ title, body })
    }
  }

  const launcher: AppLauncherAdapter = {
    openUrl: async (url) => {
      fake.openedUrls.push(url)
    },
    openApp: async (target) => {
      fake.openedApps.push(target)
    }
  }

  const workspace: WorkspaceReaderAdapter = {
    readText: async (absolutePath, maxBytes) => {
      fake.readCalls.push({ path: absolutePath, maxBytes })
      return { text: fake.fileText, truncated: fake.fileText.length > maxBytes }
    }
  }

  fake.adapters = { clipboard, screenshot, notifier, launcher, workspace }
  return fake
}

export function createLocalConfig(): LocalConfig {
  return { workspaceDir: '/work/notes', appAllowlist: ['Safari', 'Notes'] }
}

/** 路徑不存在時resolver要拋的錯誤（`resolveWithin` 只認 ENOENT／ENOTDIR）。 */
export function missingPathError(target: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, realpath '${target}'`) as NodeJS.ErrnoException
  error.code = 'ENOENT'
  return error
}

/**
 * 假的路徑解析器：map 裡有的路徑回傳對應值，其他一律當作不存在（ENOENT）。
 * 用來模擬 symlink 跳出授權目錄，不需要真的建檔案。
 */
export function fakePathResolver(entries: Record<string, string>): PathResolver {
  return (target: string) => {
    const mapped = entries[target]
    if (mapped !== undefined) return mapped
    throw missingPathError(target)
  }
}

export interface FakeApproval {
  gate: ApprovalGate
  /** 收到的確認請求（含 title、detail、timeoutMs）。 */
  prompts: ApprovalPrompt[]
  /** `cancelAll()` 被呼叫幾次。 */
  cancelAllCalls(): number
}

/** 固定回傳某個決定的確認閘門；`prompts` 可以檢查工具丟出來的內容。 */
export function createFakeApproval(decision: ApprovalDecision): FakeApproval {
  const prompts: ApprovalPrompt[] = []
  let cancelled = 0
  const gate: ApprovalGate = {
    confirm: async (input) => {
      prompts.push({ id: `fake-${prompts.length}`, title: input.title, detail: input.detail, timeoutMs: 1000 })
      return decision
    },
    resolve: () => false,
    cancelAll: () => {
      cancelled += 1
    },
    pending: () => prompts.length
  }
  return { gate, prompts, cancelAllCalls: () => cancelled }
}