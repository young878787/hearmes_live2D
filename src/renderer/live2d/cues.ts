/**
 * cue 對應表的型別與純函式（計畫 §1.5）。
 * 不碰 DOM、不 import Pixi、不讀檔，所以可以在 node 環境單元測試。
 * 名稱（表情、動作）要用 `RushiaHD.model3.json` 裡實際存在的字串。
 */

import type { CueId } from '@shared/types'

/** 一個 cue 的演出：表情＋動作。 */
export interface CueMotion {
  /** 表情名稱，對應 `FileReferences.Expressions[].Name`。 */
  expression: string
  /** 動作群組，對應 `FileReferences.Motions` 的鍵；省略＝只換表情、不播動作。 */
  motion?: string
}

/**
 * cue → 演出。`parseMotionMap()` 保證 9 個 cue 都在；
 * `resolveCue()` 仍然容錯（缺 key 就回退），型別因此用 `Partial`。
 */
export type CueMotionMap = Readonly<Partial<Record<CueId, CueMotion>>>

/** 未知 cue 的回退目標（計畫 §1.5）。 */
export const FALLBACK_CUE: CueId = 'idle'

/** motions.json 支援的全部 cue，順序固定，和 `@shared/types` 的 `CueId` 一致。 */
export const CUE_IDS: readonly CueId[] = [
  'idle',
  'focus',
  'thinking',
  'happy',
  'worried',
  'teasing',
  'surprised',
  'listening',
  'sleepy'
]

const CUE_ID_SET: ReadonlySet<string> = new Set<string>(CUE_IDS)

/** 是否為已知的 cue id。 */
export function isCueId(value: unknown): value is CueId {
  return typeof value === 'string' && CUE_ID_SET.has(value)
}

/**
 * 驗證並收斂 motions.json 的結構。
 * 缺任何一個 cue、型別不對、多了沒定義的 key 都丟錯，避免拼錯字拖到執行期才炸。
 * @throws Error 結構不符合時，訊息會指出是哪一個 cue、哪個欄位。
 */
export function parseMotionMap(raw: unknown): Record<CueId, CueMotion> {
  const root = asRecord(raw, 'motions.json')
  const cues = asRecord(root.cues, 'motions.json 的 cues')
  const known = new Set<string>(CUE_IDS)
  const result = {} as Record<CueId, CueMotion>

  for (const [key, value] of Object.entries(cues)) {
    if (!known.has(key)) throw new Error(`motions.json 有未定義的 cue：${key}`)
    result[key as CueId] = parseCueMotion(key, value)
  }

  for (const cue of CUE_IDS) {
    if (!(cue in result)) throw new Error(`motions.json 缺少 cue：${cue}`)
  }

  return result
}

/**
 * 解析 cue 對應；未知 cue 或表裡沒有這一項時回退 {@link FALLBACK_CUE}。
 * 連 `idle` 都不在表裡時回傳 `undefined`（`parseMotionMap()` 保證不會發生）。
 */
export function resolveCue(map: CueMotionMap, cue: CueId): CueMotion | undefined {
  const table = map as Partial<Record<string, CueMotion>>
  return table[cue] ?? table[FALLBACK_CUE]
}

function parseCueMotion(cue: string, raw: unknown): CueMotion {
  const entry = asRecord(raw, `cue ${cue}`)
  const motion: CueMotion = { expression: requiredString(entry, 'expression', `cue ${cue}`) }
  if (entry.motion !== undefined) {
    motion.motion = requiredString(entry, 'motion', `cue ${cue}`)
  }
  return motion
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} 必須是物件`)
  }
  return value as Record<string, unknown>
}

function requiredString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} 的 ${key} 必須是非空字串`)
  }
  return value
}
