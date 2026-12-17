import { describe, expect, it } from 'vitest'
import { CSP, cspForDev } from '@shared/csp'

/** 把 CSP 拆成 `指令名 → 來源清單`，方便逐條斷言。 */
function directives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const item of csp.split(';').map((entry) => entry.trim()).filter((entry) => entry.length > 0)) {
    const [name, ...sources] = item.split(/\s+/)
    map.set(name, sources)
  }
  return map
}

describe('CSP', () => {
  it('production 不開任何網路來源（紅線：Renderer 不打網路）', () => {
    for (const [name, sources] of directives(CSP)) {
      for (const source of sources) {
        expect(source, `${name} 出現網路來源 ${source}`).not.toMatch(/^https?:|^ws:/)
      }
    }
  })

  it('production 的 connect-src 只有 self 與本機 asset 協定', () => {
    expect(directives(CSP).get('connect-src')).toEqual(["'self'", 'asset:'])
  })

  it('script-src 要允許 blob:，否則 AudioWorklet 載不進去（收音整條失效）', () => {
    expect(directives(CSP).get('script-src')).toContain('blob:')
  })

  it(`沒有非法的引號來源（例如舊寫法 "media-src 'blob:'"，瀏覽器會整條忽略並警告）`, () => {
    const keywords = ["'self'", "'none'", "'unsafe-inline'", "'unsafe-eval'", "'strict-dynamic'"]
    for (const [name, sources] of directives(CSP)) {
      for (const source of sources) {
        if (!source.startsWith("'")) continue
        expect(keywords, `${name} 的 ${source} 不是合法關鍵字`).toContain(source)
      }
    }
  })
})

describe('cspForDev', () => {
  it('connect-src 追加 vite HMR 需要的來源', () => {
    const sources = directives(cspForDev()).get('connect-src') ?? []
    expect(sources).toContain('ws:')
    expect(sources.some((item) => item.startsWith('http://127.0.0.1:'))).toBe(true)
  })

  it('一定保留 asset:，否則 Live2D 模型 json 取不到（角色不會出現）', () => {
    expect(directives(cspForDev()).get('connect-src')).toContain('asset:')
    expect(directives(cspForDev()).get('script-src')).toContain('asset:')
  })

  it('dev 只放寬 connect-src，其他指令與 production 相同', () => {
    const prod = directives(CSP)
    const dev = directives(cspForDev())
    expect([...dev.keys()].sort()).toEqual([...prod.keys()].sort())
    for (const [name, sources] of prod) {
      if (name === 'connect-src') continue
      expect(dev.get(name), name).toEqual(sources)
    }
  })
})