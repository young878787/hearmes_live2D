#!/usr/bin/env node
/**
 * 過場音產生腳本（計畫 §1.4「過場音」、§2 S6b）：用遠端 irodori-tts 把幾句日文短句合成成 wav，
 * 存到 `assets/fillers/`；執行期 800ms 沒有語音就播其中一句（FILLER_IDLE_MS）。
 *
 * 用法：
 *   node scripts/gen-fillers.mjs            合成缺少的檔案（已存在的跳過，不重新合成）
 *   node scripts/gen-fillers.mjs --dry-run  只印出要做什麼，不打伺服器、不寫檔
 *
 * 需要先 `cp .env.example .env` 並填好 TTS_BASE_URL；TTS_VOICE／TTS_STYLE_CAPTION 沒填就用
 * `src/shared/env-schema.ts` 的預設值。缺 TTS_BASE_URL 時印出提示並以非 0 結束。
 *
 * 為什麼用 jiti：請求 body 與 wav 解析直接沿用 `src/main/tts` 的函式，避免腳本裡的 body
 * 和正式管線走鐘（jiti 本來就是 devDependency，見 `scripts/eval-translate.mjs` 的用法）。
 */

import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const envPath = path.join(root, '.env')
const fillerDir = path.join(root, 'assets', 'fillers')

/**
 * 過場音清單。句子要短（1～2 秒內）、不含角色專屬稱呼，這樣任何情境播出來都不突兀。
 * 要增修直接改這裡；檔名會變成 `assets/fillers/<name>.wav`。
 */
const FILLERS = [
  { name: 'thinking', text: 'えっと…ちょっと待ってね。' },
  { name: 'hmm', text: 'うーん、そうだな。' },
  { name: 'checking', text: 'いま確認してるから、少々待ってね。' },
  { name: 'ok', text: 'はい、わかったよ。' },
  { name: 'back', text: 'ただいま戻ったよ。' }
]

const dryRun = process.argv.includes('--dry-run')

function fail(message) {
  console.error(`\n❌ ${message}\n`)
  process.exit(1)
}

// 1. 讀 .env（缺檔不報錯，後面用環境變數檢查）。
try {
  process.loadEnvFile(envPath)
} catch {
  // 沒有 .env：可能已經用環境變數帶進來了，繼續往下檢查。
}

const baseUrl = (process.env.TTS_BASE_URL ?? '').trim().replace(/\/+$/, '')
const apiKey = (process.env.TTS_API_KEY ?? '').trim()

if (baseUrl.length === 0) {
  fail(
    [
      '沒有 TTS_BASE_URL，無法合成過場音。',
      '請先 `cp .env.example .env`，填好 TTS_BASE_URL（例：http://10.8.0.2:8088）。',
      `目前讀到的 .env：${envPath}`
    ].join('\n')
  )
}

// 2. 用 jiti 載入 TypeScript 管線（含 @shared 別名），請求 body 與 wav 解析都用同一份。
const jiti = createJiti(import.meta.url, {
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { buildSpeechBody } = await jiti.import(path.join(root, 'src', 'main', 'tts', 'client.ts'))
const { parseWav } = await jiti.import(path.join(root, 'src', 'main', 'tts', 'wav.ts'))
const { TTS_TIMEOUT_MS } = await jiti.import(path.join(root, 'src', 'shared', 'constants.ts'))
const { DEFAULT_TTS_VOICE, DEFAULT_TTS_STYLE_CAPTION } = await jiti.import(
  path.join(root, 'src', 'shared', 'env-schema.ts')
)

const config = {
  baseUrl,
  apiKey: apiKey.length > 0 ? apiKey : null,
  voice: (process.env.TTS_VOICE ?? '').trim() || DEFAULT_TTS_VOICE,
  styleCaption: (process.env.TTS_STYLE_CAPTION ?? '').trim() || DEFAULT_TTS_STYLE_CAPTION
}

// 3. 先算出哪些檔已經有、哪些要合成。
const plan = FILLERS.map((filler) => {
  const file = path.join(fillerDir, `${filler.name}.wav`)
  return { ...filler, file, exists: existsSync(file) }
})
const todo = plan.filter((item) => !item.exists)

console.log(`過場音：${baseUrl}／voice=${config.voice}／輸出 ${path.relative(root, fillerDir)}/`)
for (const item of plan) {
  console.log(`  ${item.exists ? '⏭️  已存在' : '🎙️  合成'}  ${path.relative(root, item.file)}  ← ${item.text}`)
}

if (dryRun) {
  console.log(`\n--dry-run：需要做 ${todo.length} 個、跳過 ${plan.length - todo.length} 個，沒有送任何請求。`)
  process.exit(0)
}

if (todo.length === 0) {
  console.log('\n全部過場音都已經存在，不需要重新合成。')
  process.exit(0)
}

// 4. 逐個合成（一次一個就好：這是一次性腳本，不需要併行）。
mkdirSync(fillerDir, { recursive: true })
const headers = { 'Content-Type': 'application/json' }
if (config.apiKey !== null) headers.Authorization = `Bearer ${config.apiKey}`

let ok = 0
let failed = 0

/* eslint-disable no-await-in-loop -- 一次性腳本，一次合成一句，不跟正式語音搶遠端 GPU */
for (const item of todo) {
  const startedAt = Date.now()
  try {
    const response = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildSpeechBody(config, item.text)),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS)
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}${detail.length > 0 ? `：${detail.slice(0, 200)}` : ''}`)
    }

    const wav = await response.arrayBuffer()
    // 順便確認真的是可播放的 wav，並把音長印出來（過場音不宜太長）。
    const info = parseWav(wav)
    writeFileSync(item.file, Buffer.from(wav))
    ok += 1
    console.log(`  ✅ ${path.relative(root, item.file)}  ${info.durationMs}ms／${Date.now() - startedAt}ms`)
  } catch (error) {
    failed += 1
    const reason = error instanceof Error ? error.message : String(error)
    console.log(`  ❌ ${path.relative(root, item.file)}  ${reason}`)
  }
}
/* eslint-enable no-await-in-loop */

console.log(`\n結果：成功 ${ok} 個、失敗 ${failed} 個、跳過 ${plan.length - todo.length} 個。`)
if (failed > 0) process.exit(1)