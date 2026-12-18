/**
 * `src/main/logfile.ts`：log 依分類落檔、截斷、保留天數。只碰系統暫存資料夾，不碰 electron。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger, setLogSink } from '../../src/shared/log'
import { createLogFile } from '../../src/main/logfile'

/** 本機時間 2026-12-18 09:05:03。 */
const NOW = new Date(2026, 11, 18, 9, 5, 3)
const TODAY = '2026-12-18.log'

let dir = ''
let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'hl2d-log-'))
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  setLogSink(null)
  consoleError.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

function read(category: string, name = TODAY): string {
  return readFileSync(path.join(dir, category, name), 'utf8')
}

describe('log 落檔', () => {
  it.each([
    ['voice', 'voice'],
    ['reply', 'reply'],
    ['playback', 'playback'],
    ['main', 'system'],
    ['assets', 'system']
  ])('scope %s 寫進 %s/，ERROR 同時進 error/', async (scope, category) => {
    const file = createLogFile({ dir, now: () => NOW })
    setLogSink(file.write)

    createLogger(scope).info('一般事件', { chars: 3 })
    createLogger(scope).error('壞掉了')
    await file.flush()

    expect(read(category)).toContain(`INFO [${scope}] 一般事件 {"chars":3}`)
    expect(read(category)).toContain(`ERROR [${scope}] 壞掉了`)
    expect(read('error')).toContain(`ERROR [${scope}] 壞掉了`)
    expect(read('error')).not.toContain('一般事件')
  })

  it('WARN 也進 error/，而且終端輸出照舊', async () => {
    const file = createLogFile({ dir, now: () => NOW })
    setLogSink(file.write)

    createLogger('reply').warn('翻譯失敗')
    await file.flush()

    expect(read('error')).toContain('WARN [reply] 翻譯失敗')
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('依呼叫順序寫入，時間與檔名都用本機時間', async () => {
    const file = createLogFile({ dir, now: () => NOW })
    setLogSink(file.write)
    for (let i = 0; i < 20; i += 1) createLogger('voice').info(`第 ${i} 筆`)
    await file.flush()

    const lines = read('voice').trimEnd().split('\n')
    expect(lines.map((line) => line.replace(/^.*第 (\d+) 筆$/, '$1'))).toEqual(
      Array.from({ length: 20 }, (_, i) => String(i))
    )
    expect(lines[0]).toMatch(/^2026-12-18 09:05:03\.000 /)
  })

  it('超長訊息與欄位截到 200 字，換行不會拆成兩筆', async () => {
    const file = createLogFile({ dir, now: () => NOW })
    setLogSink(file.write)
    createLogger('reply').error('長'.repeat(500), { message: `字\n${'字'.repeat(500)}` })
    await file.flush()

    const text = read('reply')
    expect(text.trimEnd().split('\n')).toHaveLength(1)
    expect(text.match(/長/g)).toHaveLength(200)
    expect((text.match(/字/g) ?? []).length).toBeLessThanOrEqual(200)
  })

  it('目錄不可寫：不丟例外，只警告一次', async () => {
    const blocked = path.join(dir, 'not-a-dir')
    writeFileSync(blocked, '')
    const file = createLogFile({ dir: blocked, now: () => NOW })

    const entry = { level: 'INFO' as const, scope: 'voice', message: '一筆', time: NOW }
    expect(() => file.write(entry)).not.toThrow()
    file.write(entry)
    await file.flush()
    await expect(file.prune()).resolves.toBeUndefined()

    expect(consoleError).toHaveBeenCalledTimes(1)
  })
})

describe('保留 14 天', () => {
  it('刪掉 15 天前的，留下 13 天前的與不是 log 的檔', async () => {
    const voice = path.join(dir, 'voice')
    mkdirSync(voice)
    for (const name of ['2026-12-03.log', '2026-12-04.log', '2026-12-05.log', 'notes.txt']) {
      writeFileSync(path.join(voice, name), '')
    }

    await createLogFile({ dir, now: () => NOW }).prune()

    expect(readdirSync(voice).sort()).toEqual(['2026-12-04.log', '2026-12-05.log', 'notes.txt'])
  })

  it('還沒有 logs/ 時不出聲也不建資料夾', async () => {
    const missing = path.join(dir, 'missing')
    await createLogFile({ dir: missing, now: () => NOW }).prune()
    expect(existsSync(missing)).toBe(false)
    expect(consoleError).not.toHaveBeenCalled()
  })
})
