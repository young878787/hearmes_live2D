/**
 * Local MCP 的兩道驗證：來源 IP allowlist 與 Bearer token（ARCHITECTURE.md「信任邊界」、總體計畫 §4、§5.4）。
 * 純函式：給 request 的 header 與來源位址，回傳放行或拒絕的原因，不做任何 IO。
 *
 * 兩條規則：
 * - 先查 IP 再查 token：IP 就不對的連線不必做 token 比較，也不會從錯誤訊息洩漏 token 對不對。
 * - 拒絕訊息一律不回顯正確 token（避免變成提示交給攻擊者）。
 */

import { createHash, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto'
import type { McpConfig } from '@shared/env-schema'

/** 拒絕原因。 */
export type AuthDenyReason = 'ip_denied' | 'missing_token' | 'bad_token'

export type AuthResult =
  | { ok: true; clientIp: string }
  | { ok: false; reason: AuthDenyReason; status: number; message: string }

/** 驗證只需要這兩欄，方便測試直接造假 request。 */
export interface AuthRequest {
  /** `Authorization` header 原值；沒帶就是 undefined。 */
  authorization?: string | undefined
  /** 連線來源位址（`req.socket.remoteAddress`），IPv4 或 IPv6 皆可。 */
  remoteAddress?: string | undefined
}

/** 只取 `McpConfig` 裡跟驗證有關的欄位。 */
export type McpAuthConfig = Pick<McpConfig, 'bearerToken' | 'allowedIps'>

/** IPv4-mapped IPv6 前綴（`::ffff:10.8.0.2`），有些系統會用這種型別回報來源。 */
const IPV4_MAPPED_PREFIX = '::ffff:'

/**
 * 把 IP 轉成可比較的形式：去方括號、去 IPv6 zone id、轉小寫、IPv4-mapped 轉回 IPv4。
 * 純字串處理，可離線測試。
 */
export function normalizeIp(value: string): string {
  let ip = value.trim().toLowerCase()
  if (ip.length >= 2 && ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
  const zone = ip.indexOf('%')
  if (zone >= 0) ip = ip.slice(0, zone)
  if (ip.startsWith(IPV4_MAPPED_PREFIX)) {
    const mapped = ip.slice(IPV4_MAPPED_PREFIX.length)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mapped)) ip = mapped
  }
  return ip
}

/**
 * 固定時間比較：先把兩邊雜湊成等長再比，避免用字元比較的時間差猜 token。
 */
export function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left).digest()
  const rightDigest = createHash('sha256').update(right).digest()
  return nodeTimingSafeEqual(leftDigest, rightDigest)
}

function deny(reason: AuthDenyReason, status: number, message: string): AuthResult {
  return { ok: false, reason, status, message }
}

/**
 * 驗證一個 MCP 請求：IP 必須在 `MCP_ALLOWED_IPS`（空清單＝全部拒絕），
 * token 必須是 `Bearer <MCP_BEARER_TOKEN>`。
 */
export function authenticate(request: AuthRequest, config: McpAuthConfig): AuthResult {
  const clientIp = normalizeIp(request.remoteAddress ?? '')
  if (clientIp.length === 0) {
    return deny('ip_denied', 403, '看不到連線來源 IP，拒絕連線')
  }
  if (!config.allowedIps.some((allowed) => normalizeIp(allowed) === clientIp)) {
    return deny('ip_denied', 403, `來源 IP ${clientIp} 不在 MCP_ALLOWED_IPS 內`)
  }

  // token 沒設就不放行，避免空 token 變成誰都能過。
  if (config.bearerToken.trim().length === 0) {
    return deny('bad_token', 401, 'MCP_BEARER_TOKEN 未設定，拒絕所有連線')
  }

  const header = (request.authorization ?? '').trim()
  if (header.length === 0) {
    return deny('missing_token', 401, '缺少 Authorization: Bearer <token>')
  }
  const parts = header.split(/\s+/)
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return deny('bad_token', 401, 'Authorization 必須是 Bearer <token>')
  }
  if (!constantTimeEquals(parts[1], config.bearerToken)) {
    return deny('bad_token', 401, 'Bearer token 不符')
  }
  return { ok: true, clientIp }
}