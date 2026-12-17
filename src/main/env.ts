/**
 * `.env` 載入：dev 讀 repo 根目錄，打包後讀 `app.getPath('userData')/.env`（計畫 §1.2）。
 * 只有 Main Process 會讀；Renderer 永遠拿不到。
 */

import { app } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { parseEnv, type AppConfig } from '@shared/env-schema'
import { createLogger } from '@shared/log'

const log = createLogger('env')

function candidates(): string[] {
  if (app.isPackaged) return [path.join(app.getPath('userData'), '.env')]
  return [path.resolve(process.cwd(), '.env'), path.resolve(__dirname, '../../.env')]
}

/**
 * 載入並驗證設定。缺變數或格式錯誤時拋錯，訊息列出所有問題（計畫 §1.3）。
 */
export function loadConfig(): AppConfig {
  const found = candidates().find((file) => existsSync(file))
  if (found) {
    process.loadEnvFile(found)
    log.info('已載入 .env', { file: found })
  } else {
    log.warn('找不到 .env，只用 process.env 與預設值', { candidates: candidates() })
  }

  const result = parseEnv(process.env)
  if (!result.ok) {
    throw new Error(`.env 設定不完整或格式錯誤：\n${result.errors.map((item) => `  - ${item}`).join('\n')}`)
  }
  for (const warning of result.warnings) log.warn(warning)
  return result.config
}
