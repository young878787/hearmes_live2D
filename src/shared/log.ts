/**
 * 極簡 logger：带時間戳與 scope 印到 stderr。
 * 不 import electron，Main 與測試都能用。
 */

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

function format(scope: string, level: string, message: string, fields?: Record<string, unknown>): string {
  const time = new Date().toISOString()
  const extra = fields && Object.keys(fields).length > 0 ? ' ' + JSON.stringify(fields) : ''
  return `${time} ${level} [${scope}] ${message}${extra}`
}

export function createLogger(scope: string): Logger {
  return {
    info: (message, fields) => console.error(format(scope, 'INFO', message, fields)),
    warn: (message, fields) => console.error(format(scope, 'WARN', message, fields)),
    error: (message, fields) => console.error(format(scope, 'ERROR', message, fields))
  }
}

/** 預設 logger，沒特別指定 scope 時用。 */
export const log = createLogger('app')
