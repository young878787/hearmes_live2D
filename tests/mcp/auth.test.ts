import { describe, expect, it } from 'vitest'
import { authenticate, constantTimeEquals, normalizeIp, type McpAuthConfig } from '../../src/main/mcp/auth'

const TOKEN = 'super-secret-token-abc'

function config(overrides: Partial<McpAuthConfig> = {}): McpAuthConfig {
  return { bearerToken: TOKEN, allowedIps: ['10.8.0.2'], ...overrides }
}

function request(overrides: { authorization?: string; remoteAddress?: string } = {}) {
  return { authorization: `Bearer ${TOKEN}`, remoteAddress: '10.8.0.2', ...overrides }
}

describe('normalizeIp', () => {
  it('去方括號、去 zone、轉小寫', () => {
    expect(normalizeIp('[FE80::1%en0]')).toBe('fe80::1')
    expect(normalizeIp(' 10.8.0.2 ')).toBe('10.8.0.2')
  })

  it('IPv4-mapped IPv6 轉回 IPv4', () => {
    expect(normalizeIp('::ffff:10.8.0.2')).toBe('10.8.0.2')
    expect(normalizeIp('::FFFF:10.8.0.2')).toBe('10.8.0.2')
  })

  it('一般 IPv6 維持原樣', () => {
    expect(normalizeIp('fe80::1')).toBe('fe80::1')
  })
})

describe('constantTimeEquals', () => {
  it('相同字串相等、不同字串不相等', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true)
    expect(constantTimeEquals('abc', 'abd')).toBe(false)
    expect(constantTimeEquals('', '')).toBe(true)
    expect(constantTimeEquals('abc', '')).toBe(false)
  })
})

describe('authenticate', () => {
  it('對的 IP 加對的 token 就放行', () => {
    const result = authenticate(request(), config())
    expect(result).toEqual({ ok: true, clientIp: '10.8.0.2' })
  })

  it('Bearer 大小寫與多餘空白都接受', () => {
    expect(authenticate(request({ authorization: `bearer ${TOKEN}` }), config()).ok).toBe(true)
    expect(authenticate(request({ authorization: `  Bearer   ${TOKEN}  ` }), config()).ok).toBe(true)
  })

  it('缺 Authorization 被拒，且不洩漏正確 token', () => {
    const result = authenticate(request({ authorization: undefined }), config())
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('missing_token')
    expect(result.status).toBe(401)
    expect(result.message).not.toContain(TOKEN)
  })

  it('空白 Authorization 等於沒帶', () => {
    expect(authenticate(request({ authorization: '   ' }), config()).ok).toBe(false)
  })

  it('錯 token 被拒，錯誤訊息不含正確 token', () => {
    const result = authenticate(request({ authorization: 'Bearer wrong-token' }), config())
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('bad_token')
    expect(result.status).toBe(401)
    expect(result.message).not.toContain(TOKEN)
    expect(result.message).not.toContain('wrong-token')
  })

  it('只帶 token 不寫 Bearer、或是別的 scheme，都算 token 不符', () => {
    for (const header of [TOKEN, `Basic ${TOKEN}`, `Token ${TOKEN}`]) {
      const result = authenticate(request({ authorization: header }), config())
      expect(result.ok, header).toBe(false)
      if (result.ok) continue
      expect(result.reason).toBe('bad_token')
    }
  })

  it('token 只差一個字元也被拒', () => {
    expect(authenticate(request({ authorization: `Bearer ${TOKEN.slice(0, -1)}` }), config()).ok).toBe(false)
  })

  it('IP 不在 allowlist 就拒，連 token 比都不比', () => {
    const result = authenticate(request({ remoteAddress: '10.8.0.9' }), config())
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('ip_denied')
    expect(result.status).toBe(403)
    expect(result.message).not.toContain(TOKEN)
  })

  it('IP 對得上但型態不同（IPv4-mapped）也放行', () => {
    expect(authenticate(request({ remoteAddress: '::ffff:10.8.0.2' }), config()).ok).toBe(true)
  })

  it('allowlist 是空的就全部拒絕（fail closed）', () => {
    const result = authenticate(request(), config({ allowedIps: [] }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('ip_denied')
  })

  it('看不到來源 IP 就拒', () => {
    for (const remoteAddress of [undefined, '', '   ']) {
      const result = authenticate(request({ remoteAddress }), config())
      expect(result.ok, String(remoteAddress)).toBe(false)
      if (result.ok) continue
      expect(result.reason).toBe('ip_denied')
    }
  })

  it('MCP_BEARER_TOKEN 未設定時，連正確格式的 token 也不放行', () => {
    const result = authenticate(request(), config({ bearerToken: '' }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('bad_token')
    expect(result.message).not.toContain(TOKEN)
  })
})