import { describe, expect, it } from 'vitest'
import type { CueId } from '@shared/types'
import {
  CUE_IDS,
  FALLBACK_CUE,
  isCueId,
  parseMotionMap,
  resolveCue,
  type CueMotion
} from '../../src/renderer/live2d/cues'
import motionsJson from '../../src/renderer/live2d/motions.json'

/** 一份結構合法的對應表，測試時逐項改壞。 */
function validRaw(): Record<string, Record<string, { expression: string; motion?: string }>> {
  return {
    cues: {
      idle: { expression: 'neutral', motion: 'Idle' },
      focus: { expression: 'neutral', motion: 'Curious' },
      thinking: { expression: 'pout', motion: 'Curious' },
      happy: { expression: 'happy', motion: 'Happy' },
      worried: { expression: 'pout_left', motion: 'Shake' },
      teasing: { expression: 'pout_left', motion: 'Nod' },
      surprised: { expression: 'surprised', motion: 'Surprised' },
      listening: { expression: 'neutral', motion: 'Nod' },
      sleepy: { expression: 'sleepy' }
    }
  }
}

describe('CUE_IDS', () => {
  it('和 @shared/types 的 CueId 一致，共 9 個且不重複', () => {
    expect(CUE_IDS).toHaveLength(9)
    expect(new Set(CUE_IDS).size).toBe(9)
    expect(CUE_IDS).toContain('idle')
    expect(CUE_IDS).toContain('sleepy')
  })
})

describe('isCueId', () => {
  it('已知 cue 回傳 true', () => {
    for (const cue of CUE_IDS) expect(isCueId(cue)).toBe(true)
  })

  it('未知字串、非字串回傳 false', () => {
    expect(isCueId('angry')).toBe(false)
    expect(isCueId('')).toBe(false)
    expect(isCueId(null)).toBe(false)
    expect(isCueId(42)).toBe(false)
  })
})

describe('parseMotionMap', () => {
  it('合法結構回傳 9 個 cue，且保留 motion 的有無', () => {
    const map = parseMotionMap(validRaw())
    expect(Object.keys(map)).toHaveLength(9)
    expect(map.idle).toEqual({ expression: 'neutral', motion: 'Idle' })
    // sleepy 只有表情、沒有動作（計畫 §1.5：靜音待機模式）。
    expect(map.sleepy).toEqual({ expression: 'sleepy' })
    expect('motion' in map.sleepy).toBe(false)
  })

  it('缺任何一個 cue 就報錯，並指出是哪一個', () => {
    const raw = validRaw()
    delete raw.cues.happy
    expect(() => parseMotionMap(raw)).toThrow(/缺少 cue：happy/)
  })

  it('多出未定義的 key 就報錯', () => {
    const raw = validRaw()
    raw.cues.angry = { expression: 'pout', motion: 'Shake' }
    expect(() => parseMotionMap(raw)).toThrow(/未定義的 cue：angry/)
  })

  it('expression 不是非空字串就報錯', () => {
    for (const expression of ['', 1, null, undefined]) {
      const raw = validRaw()
      raw.cues.idle = { expression } as unknown as { expression: string }
      expect(() => parseMotionMap(raw), `expression=${String(expression)}`).toThrow(
        /cue idle 的 expression/
      )
    }
  })

  it('motion 存在但不是字串就報錯；完全沒有 motion 欄位則合法', () => {
    const bad = validRaw()
    bad.cues.idle = { expression: 'neutral', motion: 7 } as unknown as { expression: string }
    expect(() => parseMotionMap(bad)).toThrow(/cue idle 的 motion/)

    const omitted = validRaw()
    omitted.cues.idle = { expression: 'neutral' }
    expect(() => parseMotionMap(omitted)).not.toThrow()
  })

  it('頂層或 cues 不是物件就報錯', () => {
    expect(() => parseMotionMap(null)).toThrow(/必須是物件/)
    expect(() => parseMotionMap([])).toThrow(/必須是物件/)
    expect(() => parseMotionMap({ cues: 'idle' })).toThrow(/cues 必須是物件/)
  })
})

describe('resolveCue', () => {
  const map = parseMotionMap(validRaw())

  it('已知 cue 回傳自己的對應', () => {
    expect(resolveCue(map, 'happy')).toEqual({ expression: 'happy', motion: 'Happy' })
    expect(resolveCue(map, 'sleepy')).toEqual({ expression: 'sleepy' })
  })

  it('表裡缺這個 cue 時回退 idle', () => {
    const partial = { idle: { expression: 'neutral', motion: 'Idle' } }
    expect(resolveCue(partial, 'worried')).toEqual({ expression: 'neutral', motion: 'Idle' })
  })

  it('執行期收到不在 CueId 裡的 cue 也回退 idle', () => {
    // Main 送來沒收斂過的字串時，Renderer 不能炸，也不能沒有表情。
    const unknown = 'angry' as unknown as CueId
    expect(resolveCue(map, unknown)).toEqual(map[FALLBACK_CUE])
  })

  it('連 idle 都不在表裡時回傳 undefined', () => {
    expect(resolveCue({}, 'idle')).toBeUndefined()
  })
})

describe('motions.json（實際交付的對應表）', () => {
  it('通過結構驗證', () => {
    expect(() => parseMotionMap(motionsJson)).not.toThrow()
  })

  it('內容符合計畫 §1.5 的表格', () => {
    const map = parseMotionMap(motionsJson)
    const expected: Record<CueId, CueMotion> = {
      idle: { expression: 'neutral', motion: 'Idle' },
      focus: { expression: 'neutral', motion: 'Curious' },
      thinking: { expression: 'pout', motion: 'Curious' },
      happy: { expression: 'happy', motion: 'Happy' },
      worried: { expression: 'pout_left', motion: 'Shake' },
      teasing: { expression: 'pout_left', motion: 'Nod' },
      surprised: { expression: 'surprised', motion: 'Surprised' },
      listening: { expression: 'neutral', motion: 'Nod' },
      sleepy: { expression: 'sleepy' }
    }
    expect(map).toEqual(expected)
  })
})
