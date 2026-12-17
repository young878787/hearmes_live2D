/**
 * 本機資產協定 `asset://`（計畫 §1.2、§1.5）。
 *
 * Renderer 拿不到 node，也不能打網路（CSP），但 Cubism Core 腳本與 Live2D 模型檔
 * （`vendor/cubism/`、`models/`）都在 repo／資源目錄裡，而且路徑來自只有 Main 能讀的 `.env`。
 * 所以由 Main 註冊一個只允許固定資料夾的自訂協定，Renderer 用 `asset://` 載入：
 *
 * - `asset://vendor/...` → `<root>/vendor/...`（Cubism Core）
 * - `asset://models/...` → `<root>/models/...`（Live2D 模型、語音模型）
 * - `asset://assets/...` → `<root>/assets/...`（過場音效等執行期資產）
 *
 * `root` 在開發時是專案根目錄；打包後是 `process.resourcesPath`，到時要把這三個資料夾
 * 用 electron-builder 的 `extraResources` 搬過去（**打包尚未設定**，見 README）。
 * **只有這三個資料夾讀得到**，`.env`、原始碼、版控內容都不在可存取的範圍內。
 */

import { app, net, protocol } from 'electron'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createLogger } from '@shared/log'

const log = createLogger('assets')

/** 協定名稱。要在 `app.whenReady()` **之前**呼叫 {@link registerAssetScheme}。 */
export const ASSET_SCHEME = 'asset'

/** 可存取的資料夾（白名單）。新增項目要同時更新文件與 CSP 說明。 */
export const ASSET_BUCKETS = ['vendor', 'models', 'assets'] as const

export type AssetBucket = (typeof ASSET_BUCKETS)[number]

/** Cubism Core 腳本相對於 `vendor` 的位置。**要自己取得**（Live2D 授權），見 `scripts/fetch-assets.mjs` 的提示。 */
export const CUBISM_CORE_PATH = 'cubism/live2dcubismcore.js'

let rootDir = ''

/** 註冊協定 privileges。必須在 `app.whenReady()` 之前呼叫，否則無效。 */
export function registerAssetScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ASSET_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true
      }
    }
  ])
}

/**
 * dev 時從 Main 的輸出目錄算出專案根目錄。純函式，方便離線測試。
 *
 * electron-vite 把 Main 建到 `<root>/out/main`，所以**往上兩層**才是根目錄
 * （`out/main` → `out` → `<root>`）。多一層會跳到 repo 的上一層資料夾，
 * 之後 `prompts/`、`vendor/`、`models/` 全部找不到。
 */
export function projectRootFromMainDir(mainDir: string): string {
  return path.resolve(mainDir, '../..')
}

/** 計算資產根目錄：打包後讀 `process.resourcesPath`，開發時讀專案根目錄。 */
function resolveRoot(): string {
  if (app.isPackaged) return process.resourcesPath
  return projectRootFromMainDir(__dirname)
}

/**
 * 取一個**只有 Main 會讀**的資源檔的絕對路徑（例如 `prompts/zh-to-ja-voice.md`、
 * `assets/fillers/`）。要在 `registerAssetProtocol()` 之後呼叫，否則根目錄還沒算出來。
 *
 * 與 `toAssetUrl()` 的差別：這個函式給 Node 的 `fs` 用，路徑不在白名單以內也讀得到；
 * Renderer 拿不到它，只能走 `asset://`。
 */
export function resolveResourcePath(...segments: string[]): string {
  return path.join(rootDir, ...segments)
}

/** 把相對於 `vendor`／`models`／`assets` 的路徑轉成 `asset://` URL。 */
export function toAssetUrl(bucket: AssetBucket, relativePath: string): string {
  const normalized = relativePath.replace(/^[/\\]+/, '')
  return `${ASSET_SCHEME}://${bucket}/${normalized.split(path.sep).join('/')}`
}

/**
 * 把 `.env` 的 `LIVE2D_MODEL_PATH`（相對路徑或絕對路徑）轉成 `asset://` URL。
 * 不在白名單資料夾以內時拋錯，並列出可存放的位置。
 */
export function toModelAssetUrl(modelPath: string): string {
  const relative = path.isAbsolute(modelPath) ? path.relative(rootDir, modelPath) : modelPath
  const normalized = relative.split(path.sep).join('/')
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(
      [
        `LIVE2D_MODEL_PATH 不在可存取的資產目錄以內：${modelPath}`,
        `資產根目錄：${rootDir}`,
        `可存放的位置：${ASSET_BUCKETS.map((bucket) => `${bucket}/…`).join('、')}`
      ].join('\n')
    )
  }
  const bucket = normalized.split('/')[0]
  if (!(ASSET_BUCKETS as readonly string[]).includes(bucket)) {
    throw new Error(`LIVE2D_MODEL_PATH 的資料夾不是資產白名單（${bucket}）：${modelPath}`)
  }
  return toAssetUrl(bucket as AssetBucket, normalized.slice(bucket.length + 1))
}

/** 註冊 `asset://` 的 request handler。要在 `app.whenReady()` 之後、建視窗之前呼叫。 */
export function registerAssetProtocol(): void {
  rootDir = resolveRoot()
  log.info('資產根目錄', { rootDir })

  protocol.handle(ASSET_SCHEME, async (request) => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    const bucket = decodeURIComponent(url.hostname) as AssetBucket
    if (!(ASSET_BUCKETS as readonly string[]).includes(bucket)) {
      return new Response(`未知的資產資料夾：${bucket}`, { status: 403 })
    }

    const relative = decodeURIComponent(url.pathname).replace(/^[/\\]+/, '')
    const root = path.join(rootDir, bucket)
    const target = path.resolve(root, relative)
    // 防 path traversal：解析後必須仍在這個 bucket 裡面。
    if (target !== root && !target.startsWith(root + path.sep)) {
      return new Response('Forbidden', { status: 403 })
    }

    try {
      return await net.fetch(pathToFileURL(target).toString())
    } catch (error) {
      log.warn('載入資產失敗', { target, message: error instanceof Error ? error.message : String(error) })
      return new Response('Not Found', { status: 404 })
    }
  })
}