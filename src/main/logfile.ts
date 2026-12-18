/**
 * log 落檔：`<dir>/<分類>/YYYY-MM-DD.log`（本機日期），分類由 logger 的 scope 決定。
 *
 * - WARN／ERROR 另外收一份到 `error/`，查問題先看那裡。
 * - 非同步、依序寫入；寫檔失敗只警告一次，不影響對話。
 * - 訊息與字串欄位截到 {@link MAX_TEXT_CHARS} 字。呼叫端只記事件、字數、耗時與工具名稱，
 *   不記對話內容與金鑰；這裡的截斷只是最後一道限制，不負責過濾內容。
 */

import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { LOG_RETENTION_DAYS } from '@shared/constants'
import type { LogEntry, LogSink } from '@shared/log'

/** 有自己資料夾的 scope；其他 scope 都進 `system/`。 */
const SCOPED_CATEGORIES = ['voice', 'reply', 'playback']
const DEFAULT_CATEGORY = 'system'
const ERROR_CATEGORY = 'error'

const MAX_TEXT_CHARS = 200
const LOG_NAME = /^(\d{4})-(\d{2})-(\d{2})\.log$/

export interface LogFile {
  /** 交給 `setLogSink()`。 */
  write: LogSink
  /** 等目前排隊的都寫完（退出前、測試用）。 */
  flush(): Promise<void>
  /** 刪掉超過保留天數的檔案。 */
  prune(): Promise<void>
}

export interface LogFileOptions {
  /** `logs/` 的絕對路徑。 */
  dir: string
  /** 注入時鐘（測試用）。 */
  now?: () => Date
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

function localDate(time: Date): string {
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`
}

function localTime(time: Date): string {
  return `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`
}

function clip(text: string): string {
  return text.slice(0, MAX_TEXT_CHARS)
}

function formatLine({ level, scope, message, fields }: LogEntry, time: Date): string {
  const extra =
    fields && Object.keys(fields).length > 0
      ? ' ' + JSON.stringify(fields, (_key, value: unknown) => (typeof value === 'string' ? clip(value) : value))
      : ''
  return `${localDate(time)} ${localTime(time)} ${level} [${scope}] ${clip(message).replace(/\s*\n\s*/g, ' ')}${extra}\n`
}

export function createLogFile(options: LogFileOptions): LogFile {
  const { dir } = options
  const now = options.now ?? (() => new Date())

  let tail: Promise<void> = Promise.resolve()
  let warned = false

  /** 直接印終端：走 logger 會再回到這裡。 */
  function warnOnce(error: unknown): void {
    if (warned) return
    warned = true
    console.error(`log 無法寫入檔案，之後只印終端：${error instanceof Error ? error.message : String(error)}`)
  }

  async function append(category: string, name: string, line: string): Promise<void> {
    const folder = path.join(dir, category)
    await mkdir(folder, { recursive: true })
    await appendFile(path.join(folder, name), line, 'utf8')
  }

  return {
    write(entry) {
      const time = now()
      const name = `${localDate(time)}.log`
      const line = formatLine(entry, time)
      const category = SCOPED_CATEGORIES.includes(entry.scope) ? entry.scope : DEFAULT_CATEGORY
      tail = tail
        .then(async () => {
          await append(category, name, line)
          if (entry.level !== 'INFO') await append(ERROR_CATEGORY, name, line)
        })
        .catch(warnOnce)
    },

    flush: () => tail,

    async prune() {
      const today = now()
      const oldest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - LOG_RETENTION_DAYS)
      for (const category of [...SCOPED_CATEGORIES, DEFAULT_CATEGORY, ERROR_CATEGORY]) {
        const folder = path.join(dir, category)
        // 資料夾還不存在是正常情況（還沒寫過這一類）。
        // eslint-disable-next-line no-await-in-loop -- 啟動時清舊 log，不急，逐一做就好
        const names = await readdir(folder).catch(() => [])
        for (const name of names) {
          const match = LOG_NAME.exec(name)
          if (match === null) continue
          const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
          // eslint-disable-next-line no-await-in-loop -- 同上；也不會一次開一堆檔案操作
          if (date < oldest) await unlink(path.join(folder, name)).catch(warnOnce)
        }
      }
    }
  }
}
