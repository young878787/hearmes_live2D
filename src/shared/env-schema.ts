/**
 * `.env` 契約的驗證（計畫 §1.3）。純函式：給一堆字串、回傳型別安全的設定或錯誤清單。
 * 讀檔與 electron 相關的工作在 `src/main/env.ts`，這裡不做任何 IO。
 */

export interface HermesConfig {
  baseUrl: string
  apiKey: string
}

export interface TtsConfig {
  baseUrl: string
  apiKey: string | null
  voice: string
  styleCaption: string
}

export interface TranslateConfig {
  baseUrl: string
  apiKey: string | null
  model: string
}

export interface McpConfig {
  bindHost: string
  port: number
  bearerToken: string
  allowedIps: string[]
}

export interface LocalConfig {
  workspaceDir: string
  appAllowlist: string[]
}

export interface AppConfig {
  hermes: HermesConfig
  tts: TtsConfig
  /** `null` ＝語音軌停用，只顯示中文泡泡（§1.3）。 */
  translate: TranslateConfig | null
  mcp: McpConfig
  local: LocalConfig
  live2dModelPath: string
}

export type EnvSource = Record<string, string | undefined>

export type ParseEnvResult =
  | { ok: true; config: AppConfig; warnings: string[] }
  | { ok: false; errors: string[] }

export const DEFAULT_TTS_VOICE = 'rushia'
export const DEFAULT_TTS_STYLE_CAPTION = '明るく親しみやすい、快活な話し方。'
export const DEFAULT_LIVE2D_MODEL_PATH = 'models/live2d/Rushia/RushiaHD.model3.json'

/** 缺了就一定不能啟動的變數。 */
const REQUIRED = [
  'HERMES_BASE_URL',
  'HERMES_API_KEY',
  'TTS_BASE_URL',
  'MCP_BIND_HOST',
  'MCP_PORT',
  'MCP_BEARER_TOKEN',
  'MCP_ALLOWED_IPS',
  'WORKSPACE_DIR'
] as const

function trimmed(env: EnvSource, name: string): string {
  return (env[name] ?? '').trim()
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isIpLike(value: string): boolean {
  return isIpv4(value) || value.includes(':')
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '')
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 驗證 `.env` 內容。
 * - 缺必要變數或格式錯誤 → `{ ok: false, errors }`，每條都寫清楚是哪一個變數、哪裡不對。
 * - `TRANSLATE_BASE_URL`／`TRANSLATE_MODEL` 沒設定 → 不算錯誤，回傳 `translate: null` 與提示（§1.3）。
 */
export function parseEnv(env: EnvSource): ParseEnvResult {
  const errors: string[] = []
  const warnings: string[] = []

  for (const name of REQUIRED) {
    if (trimmed(env, name).length === 0) errors.push(`${name} 是必填，尚未設定`)
  }

  const hermesBaseUrl = trimmed(env, 'HERMES_BASE_URL')
  if (hermesBaseUrl.length > 0 && !isHttpUrl(hermesBaseUrl)) {
    errors.push(`HERMES_BASE_URL 必須是 http(s) 網址，目前是「${hermesBaseUrl}」`)
  }

  const ttsBaseUrl = trimmed(env, 'TTS_BASE_URL')
  if (ttsBaseUrl.length > 0 && !isHttpUrl(ttsBaseUrl)) {
    errors.push(`TTS_BASE_URL 必須是 http(s) 網址，目前是「${ttsBaseUrl}」`)
  }

  let port = 0
  const rawPort = trimmed(env, 'MCP_PORT')
  if (rawPort.length > 0) {
    port = Number(rawPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`MCP_PORT 必須是 1～65535 的整數，目前是「${rawPort}」`)
    }
  }

  const allowedIps = splitList(trimmed(env, 'MCP_ALLOWED_IPS'))
  for (const ip of allowedIps) {
    if (!isIpLike(ip)) errors.push(`MCP_ALLOWED_IPS 的「${ip}」不是 IP 位址`)
  }

  const workspaceDir = trimmed(env, 'WORKSPACE_DIR')
  if (workspaceDir.length > 0 && !workspaceDir.startsWith('/')) {
    errors.push(`WORKSPACE_DIR 必須是絕對路徑（以 / 開頭），目前是「${workspaceDir}」`)
  }

  if (errors.length > 0) return { ok: false, errors }

  const translateBaseUrl = trimmed(env, 'TRANSLATE_BASE_URL')
  const translateModel = trimmed(env, 'TRANSLATE_MODEL')
  let translate: TranslateConfig | null = null
  if (translateBaseUrl.length > 0 && translateModel.length > 0) {
    if (!isHttpUrl(translateBaseUrl)) {
      errors.push(`TRANSLATE_BASE_URL 必須是 http(s) 網址，目前是「${translateBaseUrl}」`)
      return { ok: false, errors }
    }
    const apiKey = trimmed(env, 'TRANSLATE_API_KEY')
    translate = {
      baseUrl: normalizeBaseUrl(translateBaseUrl),
      apiKey: apiKey.length > 0 ? apiKey : null,
      model: translateModel
    }
  } else {
    warnings.push('TRANSLATE_BASE_URL／TRANSLATE_MODEL 未設定：語音軌停用，只顯示中文泡泡')
  }

  const ttsApiKey = trimmed(env, 'TTS_API_KEY')
  return {
    ok: true,
    warnings,
    config: {
      hermes: {
        baseUrl: normalizeBaseUrl(hermesBaseUrl),
        apiKey: trimmed(env, 'HERMES_API_KEY')
      },
      tts: {
        baseUrl: normalizeBaseUrl(ttsBaseUrl),
        apiKey: ttsApiKey.length > 0 ? ttsApiKey : null,
        voice: trimmed(env, 'TTS_VOICE') || DEFAULT_TTS_VOICE,
        styleCaption: trimmed(env, 'TTS_STYLE_CAPTION') || DEFAULT_TTS_STYLE_CAPTION
      },
      translate,
      mcp: {
        bindHost: trimmed(env, 'MCP_BIND_HOST'),
        port,
        bearerToken: trimmed(env, 'MCP_BEARER_TOKEN'),
        allowedIps
      },
      local: {
        workspaceDir,
        appAllowlist: splitList(trimmed(env, 'APP_ALLOWLIST'))
      },
      live2dModelPath: trimmed(env, 'LIVE2D_MODEL_PATH') || DEFAULT_LIVE2D_MODEL_PATH
    }
  }
}
