/**
 * 兩道守門（總體計畫 §4）：
 * 1. `resolveWithin`：`local_read_workspace_file` 的路徑限制，擋掉 `../`、絕對路徑與 symlink 跳出授權目錄。
 * 2. `checkAppAllowlist`：`local_open_url_or_app` 只放行 `http(s)://` 與白名單內的本機 App。
 *
 * 純字串判斷可以離線測試；symlink 需要讀檔案系統，所以「解析成實體路徑」抽成可注入的 `PathResolver`。
 * 錯誤訊息不回顯請求路徑本身（避免把遠端給的字串原樣回吐給模型或 log）。
 */

import path from 'node:path'
import { realpath } from 'node:fs/promises'

/** 把路徑解析成實體絕對路徑（會跟隨 symlink）；路徑不存在時拋出帶 `code` 的錯誤。 */
export type PathResolver = (target: string) => string | Promise<string>

/** 守門失敗的原因，工具層用它組出給模型看的訊息。 */
export type PathGuardReason =
  | 'empty_path'
  | 'encoded_path'
  | 'absolute_path'
  | 'traversal'
  | 'not_found'
  | 'escape'

/** 守門失敗：`reason` 給程式判斷，`message` 是給模型與 UI 看的中文說明。 */
export class PathGuardError extends Error {
  readonly reason: PathGuardReason

  constructor(reason: PathGuardReason, message: string) {
    super(message)
    this.name = 'PathGuardError'
    this.reason = reason
  }
}

/** percent-encoding 的 traversal 變體：`%2e`（.）、`%2f`（/）、`%5c`（\）、`%00`（NUL），以及雙重編碼 `%252e`。 */
const ENCODED_TRAVERSAL = /%(252e|2e|2f|5c|00)/i

/** 預設解析器：用檔案系統解析實體路徑。測試請注入假的，不要依賴真實檔案系統。 */
export const nodePathResolver: PathResolver = (target) => realpath(target)

function isAbsoluteLike(value: string): boolean {
  if (value.startsWith('/') || value.startsWith('\\')) return true
  // Windows 磁碟機號（C:\ 或 C:/）與 UNC（\\server\share）。
  return /^[a-zA-Z]:[\\/]/.test(value)
}

/**
 * 純字串檢查：把請求路徑變成「授權目錄下的相對路徑」。
 * 擋掉空字串、NUL、編碼過的 traversal、絕對路徑與 `..`；回傳以 `path.sep` 連接的安全相對路徑。
 */
export function assertSafeRelative(requested: string): string {
  if (requested.trim().length === 0) throw new PathGuardError('empty_path', '路徑不可為空')
  if (requested.includes('\0')) throw new PathGuardError('encoded_path', '路徑不可含 NUL 位元組')
  if (ENCODED_TRAVERSAL.test(requested)) {
    throw new PathGuardError('encoded_path', '路徑不可含編碼過的 traversal 字元')
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(requested)
  } catch {
    throw new PathGuardError('encoded_path', '路徑的 percent-encoding 無法解析')
  }
  if (decoded.includes('\0')) throw new PathGuardError('encoded_path', '路徑不可含 NUL 位元組')
  if (isAbsoluteLike(decoded)) {
    throw new PathGuardError('absolute_path', '只接受授權目錄下的相對路徑')
  }

  const segments = decoded.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.some((segment) => segment === '..')) {
    throw new PathGuardError('traversal', '路徑不可含 ..')
  }
  if (segments.length === 0) throw new PathGuardError('empty_path', '路徑不可為空')
  return segments.join(path.sep)
}

/** 只有「路徑不存在」才算找不到；其他錯誤（例如權限不足）必須原樣拋出，否則會把讀不到誤判成不存在。 */
function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** 最終路徑必須落在授權目錄內（等於根目錄，或在其子路徑下）。 */
function assertWithin(root: string, target: string): void {
  const relative = path.relative(root, target)
  if (relative.length === 0) return
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new PathGuardError('escape', '這個路徑會跳到授權目錄外面')
  }
}

/**
 * 把請求路徑解析成授權目錄內的實體絕對路徑。
 *
 * 順序：純字串檢查（絕對路徑、`..`、編碼繞過）→ 解析授權目錄的實體路徑 →
 * 解析目標（symlink 在這一步被展開）→ 檢查有沒有跳出授權目錄。
 * 目標必須已經存在（現有 6 個工具都是讀檔）；不存在就報 `not_found`。
 * 回傳解析後的絕對路徑；不合規則拋 `PathGuardError`。
 */
export async function resolveWithin(
  root: string,
  requested: string,
  resolve: PathResolver = nodePathResolver
): Promise<string> {
  if (!path.isAbsolute(root)) throw new PathGuardError('absolute_path', 'WORKSPACE_DIR 必須是絕對路徑')

  const relative = assertSafeRelative(requested)
  const rootReal = await resolve(path.resolve(root))
  const candidate = path.join(rootReal, relative)

  let real: string
  try {
    real = await resolve(candidate)
  } catch (error) {
    if (!isMissingPathError(error)) throw error
    throw new PathGuardError('not_found', '授權目錄下找不到這個路徑')
  }

  assertWithin(rootReal, real)
  return real
}

export type AppAllowlistResult =
  | { allowed: true; kind: 'url'; url: string }
  | { allowed: true; kind: 'app'; target: string }
  | {
      allowed: false
      reason: 'empty_target' | 'unsupported_protocol' | 'not_in_allowlist'
      message: string
    }

function tryParseUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/** App 名稱的比較形式：去頭尾空白、壓掉中間空白、轉小寫（App 名稱、bundle id、路徑都適用）。 */
function normalizeAppTarget(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * `local_open_url_or_app` 的白名單檢查：`http(s)://` 一律放行，其他協定（`file:`、`mailto:` 等）一律拒絕，
 * 剩下的視為本機 App，只有在 `APP_ALLOWLIST` 內才放行。
 */
export function checkAppAllowlist(target: string, allowlist: string[]): AppAllowlistResult {
  const value = target.trim()
  if (value.length === 0) {
    return { allowed: false, reason: 'empty_target', message: '目標不可為空' }
  }

  const parsed = tryParseUrl(value)
  if (parsed !== null) {
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { allowed: true, kind: 'url', url: parsed.toString() }
    }
    return {
      allowed: false,
      reason: 'unsupported_protocol',
      message: `只放行 http(s) 網址，${parsed.protocol} 這種協定一律拒絕`
    }
  }

  const wanted = normalizeAppTarget(value)
  if (allowlist.some((entry) => normalizeAppTarget(entry) === wanted)) {
    return { allowed: true, kind: 'app', target: value }
  }
  return {
    allowed: false,
    reason: 'not_in_allowlist',
    message: '這個本機 App 不在 APP_ALLOWLIST 白名單內'
  }
}