/**
 * 6 個 MCP 工具的實際副作用（electron API）。
 *
 * `tools.ts` 只呼叫 adapter 介面、不 import electron，所以工具邏輯可以全離線測試；
 * 這個檔案是唯一碰 electron 的一層，也是唯一真的讀寫系統資源的地方。
 * 所有失敗都轉成 `Error`（訊息給模型看），不讓 MCP 連線掛掉（`tools.ts` 會再包一層）。
 */

import { clipboard, shell, Notification } from 'electron'
import { existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import type {
  AppLauncherAdapter,
  ClipboardAdapter,
  McpAdapters,
  NotifierAdapter,
  ScreenshotAdapter,
  WorkspaceReaderAdapter
} from './tools'
import type { CapturedFrame } from './capture'

/** 找不到就當作不是文字檔：開頭有 NUL 位元組的檔案（圖片、可執行檔、模型檔）一律拒絕。 */
function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)
}

/**
 * App 目標的候選路徑（依順序嘗試）：
 * 原本字串 → macOS 的 `/Applications/<名稱>.app` → 相對路徑的 `<名稱>.app`。
 * `shell.openPath()` 不吃 App 名稱，只吃路徑，所以要在這裡補出常見位置。
 */
export function appPathCandidates(target: string): string[] {
  const value = target.trim()
  const candidates = [value]
  const bare = !path.isAbsolute(value) && !value.includes(path.sep) && !path.extname(value)
  if (bare) {
    candidates.push(path.join('/Applications', `${value}.app`), `${value}.app`)
  }
  return [...new Set(candidates)]
}

/** 讀取結果：文字內容與是否被截斷；開頭是二進位時拋錯。 */
export function decodeText(bytes: Uint8Array): string {
  if (looksBinary(bytes)) throw new Error('這是二進位檔，local_read_workspace_file 只支援文字檔')
  // 截斷點可能落在一個 UTF-8 字元的中間，解碼會產生取代字元；這是可接受的取捨（只影響尾巴）。
  return Buffer.from(bytes).toString('utf8')
}

export function createClipboardAdapter(): ClipboardAdapter {
  return {
    async readText() {
      return clipboard.readText()
    },
    async writeText(text) {
      await clipboard.writeText(text)
    }
  }
}

export function createScreenshotAdapter(capture: () => Promise<CapturedFrame>): ScreenshotAdapter {
  return {
    async capturePng() {
      // Main 沒有截圖 API，實際擷取由 Renderer 的 getDisplayMedia 完成（見 ./capture.ts）。
      const frame = await capture()
      return {
        base64: Buffer.from(frame.png).toString('base64'),
        width: frame.width,
        height: frame.height
      }
    }
  }
}

export function createNotifierAdapter(): NotifierAdapter {
  return {
    async show(title, body) {
      new Notification({ title, body }).show()
    }
  }
}

export function createAppLauncherAdapter(): AppLauncherAdapter {
  return {
    async openUrl(url) {
      await shell.openExternal(url)
    },
    async openApp(target) {
      for (const candidate of appPathCandidates(target)) {
        // 最多查 3 條本機路徑，只在工具被呼叫時跑，不在語音路徑上。
        // ast-grep-ignore: hl2d-no-sync-io
        if (!existsSync(candidate)) continue
        // eslint-disable-next-line no-await-in-loop -- 有順序：前一條開不了才試下一條
        const error = await shell.openPath(candidate)
        if (error === '') return
      }
      throw new Error(`開啟 App 失敗：${target}（請確認路徑，或改用完整路徑並加進 APP_ALLOWLIST）`)
    }
  }
}

export function createWorkspaceReaderAdapter(): WorkspaceReaderAdapter {
  return {
    async readText(absolutePath, maxBytes) {
      const handle = await open(absolutePath, 'r')
      try {
        // 多讀 1 位元組只知道有沒有超過上限，不必把整個檔案讀進記憶體。
        const buffer = Buffer.alloc(maxBytes + 1)
        const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0)
        const truncated = bytesRead > maxBytes
        // 回傳的內容仍然以 maxBytes 為限（多讀的那位元組只用來判斷有沒有截斷）。
        const slice = buffer.subarray(0, Math.min(bytesRead, maxBytes))
        return { text: decodeText(slice), truncated }
      } finally {
        await handle.close()
      }
    }
  }
}

/** 接線用的總成：直接給 `createLocalMcpServer()`。 */
export function createElectronAdapters(capture: () => Promise<CapturedFrame>): McpAdapters {
  return {
    clipboard: createClipboardAdapter(),
    screenshot: createScreenshotAdapter(capture),
    notifier: createNotifierAdapter(),
    launcher: createAppLauncherAdapter(),
    workspace: createWorkspaceReaderAdapter()
  }
}