/**
 * 過場音（計畫 §1.4）：800ms 沒有語音時播的預合成日文短句。
 *
 * 檔案由 `npm run gen:fillers` 用 irodori-tts 合成到 `assets/fillers/*.wav`，**不進版控**
 * （使用者 2026-12-17 確認）。所以這個模組一定要能在資料夾不存在、空目錄或檔案壞掉時
 * 正常降級成「沒有過場音」，不能讓語音管線掛掉。
 *
 * 讀檔只在第一次用到時發生（lazy＋快取）：App 啟動時不需要等磁碟 IO，
 * 而 `gen:fillers` 之後新產生的檔案要重啟 App 才會看到（快取不失效）。
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from '@shared/log'
import { parseWav } from '../tts/wav'

/** 過場音的資料夾相對於資產根目錄的位置（`assets/fillers/`）。 */
export const FILLER_DIR = 'fillers'

export interface FillerTrack {
  /** 檔名（不含路徑），log 用。 */
  name: string
  wav: ArrayBuffer
  durationMs: number
}

export interface FillerLibrary {
  /** 讀一次並快取；失敗（資料夾不存在、檔名不是 wav、wav 壞掉）回空陣列。 */
  load(): Promise<FillerTrack[]>
  /** 隨機挑一條，不會連續挑到同一條（只有一條時例外）；沒載入或沒有檔案時回 null。 */
  pick(): FillerTrack | null
  /** 已載入的條數（log 與測試用）。 */
  readonly size: number
}

export interface FillerLibraryOptions {
  /** `assets/fillers/` 的絕對路徑。 */
  dir: string
  log: Logger
  /** 挑檔案用的隨機源（測試注入）；預設 Math.random。 */
  random?: () => number
}

/** 只吃 `.wav`；其他檔名（`.DS_Store`、臨時檔）直接忽略。 */
function isWavFile(name: string): boolean {
  return name.toLowerCase().endsWith('.wav')
}

export function createFillerLibrary(options: FillerLibraryOptions): FillerLibrary {
  const random = options.random ?? Math.random
  let tracks: FillerTrack[] = []
  /** 第一次讀檔的 Promise；讀到一半又被呼叫就等同一個。 */
  let loading: Promise<FillerTrack[]> | null = null
  /** 上一次挑到的索引；下一次要避開，免得同一句連播。 */
  let lastIndex = -1

  async function readAll(): Promise<FillerTrack[]> {
    try {
      const names = (await readdir(options.dir)).filter(isWavFile).sort()
      // 本機的過場音只有幾個小檔（gen-fillers 產生 5 個），不必設上限。
      // ast-grep-ignore: hl2d-no-unbounded-promise-all
      tracks = await Promise.all(
        names.map(async (name) => {
          const wav = toArrayBuffer(await readFile(path.join(options.dir, name)))
          return { name, wav, durationMs: parseWav(wav).durationMs }
        })
      )
      options.log.info('載入過場音', { count: tracks.length, dir: options.dir })
    } catch (error) {
      // 資料夾不存在是正常情況（還沒跑過 gen:fillers）：只記一筆，不影響其他功能。
      options.log.info('沒有過場音（先跑 npm run gen:fillers）', {
        dir: options.dir,
        message: error instanceof Error ? error.message : String(error)
      })
    }
    return tracks
  }

  return {
    load(): Promise<FillerTrack[]> {
      loading ??= readAll()
      return loading
    },

    pick(): FillerTrack | null {
      if (tracks.length === 0) return null
      if (tracks.length === 1) return tracks[0] ?? null
      // 第一次從全部挑；之後從「上一條以外」的 n-1 條挑，抽到 ≥ lastIndex 的位置就往後挪一格。
      const pool = lastIndex < 0 ? tracks.length : tracks.length - 1
      let index = Math.min(pool - 1, Math.floor(random() * pool))
      if (lastIndex >= 0 && index >= lastIndex) index += 1
      lastIndex = index
      return tracks[index] ?? null
    },

    get size(): number {
      return tracks.length
    }
  }
}

/** `readFile` 回的是 `Buffer`；IPC 要的是 `ArrayBuffer`（structured clone）。 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}
