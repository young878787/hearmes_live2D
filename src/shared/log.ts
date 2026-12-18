/**
 * 極簡 logger：带時間戳與 scope 印到 stderr，並把同一筆交給註冊的輸出端（Main 用它落檔）。
 * 不 import electron，Main 與測試都能用。
 */

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

export interface LogEntry {
  time: Date
  level: LogLevel
  scope: string
  message: string
  fields?: Record<string, unknown>
}

/** 額外的輸出端；不得丟例外，也不得再呼叫 logger（會無限遞迴）。 */
export type LogSink = (entry: LogEntry) => void

let sink: LogSink | null = null

/** 註冊額外的輸出端；`null`＝只印終端。只有 Main 註冊（`src/main/logfile.ts`）。 */
export function setLogSink(next: LogSink | null): void {
  sink = next
}

function format({ time, level, scope, message, fields }: LogEntry): string {
  const extra = fields && Object.keys(fields).length > 0 ? ' ' + JSON.stringify(fields) : ''
  return `${time.toISOString()} ${level} [${scope}] ${message}${extra}`
}

function emit(entry: LogEntry): void {
  console.error(format(entry))
  sink?.(entry)
}

export function createLogger(scope: string): Logger {
  return {
    info: (message, fields) => emit({ time: new Date(), level: 'INFO', scope, message, fields }),
    warn: (message, fields) => emit({ time: new Date(), level: 'WARN', scope, message, fields }),
    error: (message, fields) => emit({ time: new Date(), level: 'ERROR', scope, message, fields })
  }
}

/** 預設 logger，沒特別指定 scope 時用。 */
export const log = createLogger('app')
