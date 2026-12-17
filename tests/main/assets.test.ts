/**
 * `src/main/assets.ts` 的路徑計算測試。
 *
 * 這個模組 import electron 的 `protocol`／`net`，所以用 `vi.mock('electron')` 換成空的；
 * 只測不靠 electron 的純函式（`registerAssetProtocol()` 需要真正的協定登錄，留給實機驗證）。
 */

import { describe, expect, it, vi } from 'vitest'
import { ASSET_BUCKETS, projectRootFromMainDir, toAssetUrl } from '../../src/main/assets'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  net: { fetch: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() }
}))

describe('projectRootFromMainDir', () => {
  it('從 <root>/out/main 往上兩層就是專案根目錄', () => {
    expect(projectRootFromMainDir('/repo/hearmes_live2D/out/main')).toBe('/repo/hearmes_live2D')
  })

  it('多爬一層會跳到 repo 的上一層（舊版的 bug）', () => {
    // 舊寫法 `path.resolve(__dirname, '../../..')` 會得到 /repo，
    // 之後 prompts／vendor／models 全部找不到，而且錯誤訊息看起來像「資產沒下載」。
    expect(projectRootFromMainDir('/repo/hearmes_live2D/out/main')).not.toBe('/repo')
  })

  it('相對路徑也照樣解析', () => {
    expect(projectRootFromMainDir('out/main')).toBe(process.cwd())
  })
})

describe('toAssetUrl', () => {
  it('把三個白名單資料夾轉成 asset:// URL', () => {
    expect(toAssetUrl('vendor', 'cubism/live2dcubismcore.js')).toBe('asset://vendor/cubism/live2dcubismcore.js')
    expect(toAssetUrl('models', 'live2d/Rushia/RushiaHD.model3.json')).toBe(
      'asset://models/live2d/Rushia/RushiaHD.model3.json'
    )
    expect(toAssetUrl('assets', 'fillers/aawo.wav')).toBe('asset://assets/fillers/aawo.wav')
  })

  it('開頭的斜線與反斜線都清掉', () => {
    expect(toAssetUrl('vendor', '/cubism/core.js')).toBe('asset://vendor/cubism/core.js')
    expect(ASSET_BUCKETS).toEqual(['vendor', 'models', 'assets'])
  })
})
