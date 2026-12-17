import { describe, expect, it } from 'vitest'
import { parseEnv, type EnvSource } from '@shared/env-schema'

/** 一份全部填好的環境，測試時逐項改壞。 */
function validEnv(): EnvSource {
  return {
    HERMES_BASE_URL: 'http://10.8.0.2:8642',
    HERMES_API_KEY: 'k',
    TTS_BASE_URL: 'http://10.8.0.2:8088',
    MCP_BIND_HOST: '10.8.0.1',
    MCP_PORT: '8765',
    MCP_BEARER_TOKEN: 't',
    MCP_ALLOWED_IPS: '10.8.0.2',
    WORKSPACE_DIR: '/Users/demo/notes'
  }
}

describe('parseEnv', () => {
  it('全部填好時回傳設定與預設值', () => {
    const result = parseEnv(validEnv())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.hermes.baseUrl).toBe('http://10.8.0.2:8642')
    expect(result.config.tts.voice).toBe('rushia')
    expect(result.config.tts.styleCaption).toBe('明るく親しみやすい、快活な話し方。')
    expect(result.config.mcp.port).toBe(8765)
    expect(result.config.mcp.allowedIps).toEqual(['10.8.0.2'])
    expect(result.config.live2dModelPath).toBe('models/live2d/Rushia/RushiaHD.model3.json')
    expect(result.warnings.some((item) => item.includes('語音軌停用'))).toBe(true)
  })

  it('缺少必填變數時列出全部缺項', () => {
    const result = parseEnv({ HERMES_BASE_URL: 'http://10.8.0.2:8642' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toContain('HERMES_API_KEY 是必填，尚未設定')
    expect(result.errors).toContain('MCP_ALLOWED_IPS 是必填，尚未設定')
    expect(result.errors.some((item) => item.startsWith('HERMES_BASE_URL'))).toBe(false)
  })

  it('空白字串等於沒填', () => {
    const result = parseEnv({ ...validEnv(), HERMES_API_KEY: '   ' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toContain('HERMES_API_KEY 是必填，尚未設定')
  })

  it('網址不是 http(s) 就報錯', () => {
    const result = parseEnv({ ...validEnv(), HERMES_BASE_URL: 'ftp://10.8.0.2' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join('\n')).toContain('HERMES_BASE_URL')
  })

  it('MCP_PORT 不是 1～65535 的整數就報錯', () => {
    for (const port of ['0', '70000', 'abc', '80.5']) {
      const result = parseEnv({ ...validEnv(), MCP_PORT: port })
      expect(result.ok, `MCP_PORT=${port}`).toBe(false)
    }
  })

  it('MCP_ALLOWED_IPS 有非 IP 的項目就報錯', () => {
    const result = parseEnv({ ...validEnv(), MCP_ALLOWED_IPS: '10.8.0.2, not-an-ip' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join('\n')).toContain('not-an-ip')
  })

  it('WORKSPACE_DIR 不是絕對路徑就報錯', () => {
    const result = parseEnv({ ...validEnv(), WORKSPACE_DIR: 'notes' })
    expect(result.ok).toBe(false)
  })

  it('網址結尾的斜線會被去掉', () => {
    const result = parseEnv({ ...validEnv(), HERMES_BASE_URL: 'http://10.8.0.2:8642/p/desktop-pet/' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.hermes.baseUrl).toBe('http://10.8.0.2:8642/p/desktop-pet')
  })

  it('TRANSLATE 只填一半時停用語音軌，不算錯誤', () => {
    const result = parseEnv({ ...validEnv(), TRANSLATE_BASE_URL: 'https://api.openai.com/v1' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.translate).toBe(null)
    expect(result.warnings.join('\n')).toContain('TRANSLATE_MODEL')
  })

  it('TRANSLATE 填齊時啟用，空 key 變成 null', () => {
    const result = parseEnv({
      ...validEnv(),
      TRANSLATE_BASE_URL: 'http://10.8.0.2:8000/v1/',
      TRANSLATE_MODEL: 'qwen',
      TRANSLATE_API_KEY: ''
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.translate).toEqual({
      baseUrl: 'http://10.8.0.2:8000/v1',
      apiKey: null,
      model: 'qwen'
    })
    expect(result.warnings.some((item) => item.includes('語音軌停用'))).toBe(false)
  })

  it('TTS_API_KEY 沒填時是 null，填了就是字串', () => {
    const without = parseEnv(validEnv())
    expect(without.ok && without.config.tts.apiKey).toBe(null)
    const withKey = parseEnv({ ...validEnv(), TTS_API_KEY: 'secret' })
    expect(withKey.ok && withKey.config.tts.apiKey).toBe('secret')
  })
})
