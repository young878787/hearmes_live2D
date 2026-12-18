#!/usr/bin/env node
/**
 * 第三方資產下載腳本（README「需要自己取得的資產」、計畫 §2 S2／S4）。
 *
 * 這些檔案**都不進版控**（見 `.gitignore`）：授權不允許隨 repo 散播，或檔太大。
 * 首次 clone 之後要跑這個腳本，程式才有模型可用。
 *
 * 用法：
 *   node scripts/fetch-assets.mjs              下載全部可自動取得的模型
 *   node scripts/fetch-assets.mjs --check      只檢查缺哪些，不下載
 *   node scripts/fetch-assets.mjs --only vad   只下載指定項目（可重複使用）
 *
 * **Cubism Core 與 Live2D 模型不自動下載**：Live2D 官方要同意授權條款後手動取得，
 * 腳本只印出放置位置與取得方式，要自己下載放過去。
 *
 * 已存在且大小對得上的檔案會跳過；下載中斷留下的 `*.part` 會從頭重下（沒有續傳）。
 */

import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const HF = 'https://huggingface.co'
const ASR_REPO = `${HF}/Luigi/x-asr-zh-tw-en-streaming-ft75m/resolve/main`

/**
 * 單個檔案的下載工作。`size` 是 2026-12-17 量到的位元組數，只當提示、不是硬性檢查
 * （上游換版時印警告就好，不要讓腳本失敗）。
 */
const ASSETS = {
  vad: [
    {
      file: 'models/vad/silero_vad.onnx',
      url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
      size: 643854,
      license: 'Silero VAD：MIT'
    }
  ],
  asr: [
    // 檔名與 `src/utility/constants.ts` 的 ASR_FILES 一致；缺一個 sherpa-onnx 建構時就 throw。
    { file: 'models/asr/encoder.int8.onnx', url: `${ASR_REPO}/encoder.int8.onnx`, size: 121039545 },
    { file: 'models/asr/decoder.onnx', url: `${ASR_REPO}/decoder.onnx`, size: 13877277 },
    { file: 'models/asr/joiner.int8.onnx', url: `${ASR_REPO}/joiner.int8.onnx`, size: 3228486 },
    { file: 'models/asr/tokens.txt', url: `${ASR_REPO}/tokens.txt`, size: 56317 }
  ],
  'smart-turn': [
    {
      file: 'models/smart-turn/smart-turn-v3.2-cpu.onnx',
      url: `${HF}/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx`,
      size: 8679182,
      license: 'Smart Turn v3：BSD 2-Clause'
    }
  ]
}

/** 要自己取得的項目：腳本只檢查與提示，不下載。 */
const MANUAL = [
  {
    name: 'Cubism Core',
    file: 'vendor/cubism/live2dcubismcore.js',
    hint:
      '到 Live2D 官方下載頁（live2d.com 的 Cubism Core for Web）同意條款後下載，解壓縮取其中的 core 腳本；' +
      '官方包內的檔名是 live2dcubismcore.min.js，改名成 live2dcubismcore.js 再放進來（本專案只認這個檔名）。' +
      '**版本要用 Cubism SDK for Web 5-r.4**（https://cubism.live2d.com/sdk-web/bin/CubismSdkForWeb-5-r.4.zip）：' +
      '6.x 的 core 把 renderOrders 之類移到 Model 而不是 Drawables，untitled-pixi-live2d-engine@1.5.3 讀不到，' +
      '模型會算繪到一半拋 "Cannot read properties of undefined (reading \'0\')"（上游 issue #11）',
    check: path.join(root, 'vendor', 'cubism', 'live2dcubismcore.js')
  },
  {
    name: 'Live2D 模型（Rushia）',
    file: 'models/live2d/Rushia/RushiaHD.model3.json',
    hint: '模型授權由模型擁有者決定，請自行向權利人取得後放到 models/live2d/Rushia/；路徑可用 .env 的 LIVE2D_MODEL_PATH 改',
    check: path.join(root, 'models', 'live2d', 'Rushia', 'RushiaHD.model3.json')
  }
]

/** 多久沒收到資料就放棄那個檔案（毫秒）；只看有沒有進度，慢慢下載的大檔不受影響。 */
const STALL_TIMEOUT_MS = 60_000

const ASR_LICENSE_NOTE =
  'ASR 模型 Luigi/x-asr-zh-tw-en-streaming-ft75m 是研究模型，上游聲明「未經 rights-clean 語料重訓不得用於商業部署」，使用前請自行確認授權。'

function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** 下載一個檔案：先寫 `*.part`，成功後才改名，避免中斷的檔案被當成已完成。 */
async function download(asset) {
  const target = path.join(root, asset.file)
  const part = `${target}.part`

  if (existsSync(target)) {
    const actual = statSync(target).size
    if (actual === asset.size) {
      console.log(`  ⏭️  ${asset.file} 已存在，跳過`)
      return 'skipped'
    }
    console.log(`  ⚠️  ${asset.file} 已存在但大小是 ${mib(actual)}（記錄值是 ${mib(asset.size)}），重新下載`)
  }

  mkdirSync(path.dirname(target), { recursive: true })
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`${STALL_TIMEOUT_MS / 1000} 秒沒有收到資料，放棄下載`))
  }, STALL_TIMEOUT_MS)
  try {
    const response = await fetch(asset.url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok || response.body === null) {
      console.log(`  ❌ ${asset.file}：HTTP ${response.status}`)
      return 'failed'
    }

    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > 0 && declared !== asset.size) {
      console.log(`  ⚠️  ${asset.file} 伺服器回 ${mib(declared)}，與記錄的 ${mib(asset.size)} 不同（上游可能換版）`)
    }

    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          timer.refresh()
          yield chunk
        }
      },
      createWriteStream(part)
    )
    renameSync(part, target)
    console.log(`  ✅ ${asset.file}（${mib(statSync(target).size)}）`)
    return 'downloaded'
  } catch (error) {
    if (existsSync(part)) unlinkSync(part)
    console.log(`  ❌ ${asset.file}：${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')

/** 收集所有 `--only <group>`（可重複給）。 */
const only = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--only' && args[i + 1] !== undefined) only.push(args[i + 1])
}

const all = Object.keys(ASSETS)
const unknown = only.filter((group) => !all.includes(group))
if (unknown.length > 0) {
  console.error(`\n❌ 未知的 --only 項目：${unknown.join('、')}（可用：${all.join('、')}）\n`)
  process.exit(1)
}
const groups = only.length > 0 ? only : all

console.log(`\n資產根目錄：${root}`)

// 1. 要自己取得的項目：只報告狀態。
console.log('\n【要自己取得】')
let missing = 0
for (const item of MANUAL) {
  if (existsSync(item.check)) {
    console.log(`  ✅ ${item.name}：${item.file}`)
    continue
  }
  missing += 1
  console.log(`  ⬜ ${item.name}：缺 ${item.file}`)
  console.log(`     ${item.hint}`)
}

// 2. 可自動下載的模型。
console.log('\n【自動下載】')
let failed = 0
for (const group of groups) {
  console.log(`  ${group}`)
  for (const asset of ASSETS[group]) {
    const target = path.join(root, asset.file)
    if (checkOnly) {
      const ok = existsSync(target) && statSync(target).size === asset.size
      if (ok) console.log(`  ✅ ${asset.file}`)
      else {
        console.log(`  ⬜ ${asset.file}（缺或大小不符，約 ${mib(asset.size)}）`)
        missing += 1
      }
      continue
    }
    // eslint-disable-next-line no-await-in-loop -- 檔案大，一次下載一個，進度也好讀
    if ((await download(asset)) === 'failed') failed += 1
  }
  const license = ASSETS[group][0].license
  if (license !== undefined) console.log(`     ${license}`)
}

if (!checkOnly && groups.includes('asr')) console.log(`  ${ASR_LICENSE_NOTE}`)

console.log('')
if (failed > 0) {
  console.log(`❌ 有 ${failed} 個檔案下載失敗，請重跑（已完成的會跳過）。\n`)
  process.exit(1)
}
if (checkOnly && missing > 0) {
  console.log(`⚠️  還有 ${missing} 個項目沒有就緒（見上面的 ⬜）。\n`)
  process.exit(1)
}
if (missing > 0) {
  // 下載模式：要下載的項目都完成了，但 Cubism Core／模型這類要自己拿的東西可能還缺。
  console.log(`⚠️  下載完成，但還有 ${missing} 個項目要自己取得（見上面的 ⬜）。\n`)
  process.exit(0)
}
console.log('✅ 全部就緒。\n')