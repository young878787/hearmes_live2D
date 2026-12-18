#!/usr/bin/env node
/**
 * 翻譯評測工具（計畫 §1.4.1「評測工具」）：用 `.env` 的真實模型跑完
 * `tests/fixtures/translate-zh.jsonl` 的 20 句，印出一張表：
 *
 *   中文｜原始輸出｜校正後｜被校正器修了哪些規則｜耗時
 *
 * 用法：`npm run eval:translate`（需要先 `cp .env.example .env` 並填好 TRANSLATE_*）。
 * 沒有設定 TRANSLATE_BASE_URL／TRANSLATE_MODEL 時印出提示並以非 0 結束。
 *
 * 為什麼用 jiti：管線原始碼是 TypeScript，且內部用 `@shared/*` 路徑別名，
 * Node 無法直接 import；jiti 可以照 tsconfig 的別名載入 .ts（jiti 本來就是 vite 的依賴，
 * 這裡直接在 package.json 列為 devDependency，避免依賴 hoisting 的運氣）。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const envPath = path.join(root, '.env')
const promptPath = path.join(root, 'prompts', 'zh-to-ja-voice.md')
const fixturePath = path.join(root, 'tests', 'fixtures', 'translate-zh.jsonl')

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

const baseUrl = (process.env.TRANSLATE_BASE_URL ?? '').trim()
const model = (process.env.TRANSLATE_MODEL ?? '').trim()
const apiKey = (process.env.TRANSLATE_API_KEY ?? '').trim()
const timeoutMs = Number.parseInt(process.env.TRANSLATE_TIMEOUT_MS ?? '', 10)

if (baseUrl.length === 0 || model.length === 0) {
  fail(
    [
      '沒有完整的翻譯模型設定，無法評測。',
      '請先 `cp .env.example .env`，至少填好 TRANSLATE_BASE_URL 與 TRANSLATE_MODEL（TRANSLATE_API_KEY 自架服務可留空）。',
      `目前讀到的 .env：${envPath}`
    ].join('\n')
  )
}

// 2. 讀提示詞與題庫。
let systemPrompt
try {
  systemPrompt = readFileSync(promptPath, 'utf8')
} catch {
  fail(`找不到提示詞檔：${promptPath}`)
}
let lines
try {
  lines = readFileSync(fixturePath, 'utf8')
} catch {
  fail(`找不到題庫：${fixturePath}`)
}
const items = lines
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.length > 0)
  .map((line, index) => {
    try {
      return JSON.parse(line)
    } catch (error) {
      fail(`題庫第 ${index + 1} 行不是合法 JSON：${error.message}`)
    }
  })

// 3. 用 jiti 載入 TypeScript 管線（含 @shared 別名）。
const jiti = createJiti(import.meta.url, {
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { preprocessZh } = await jiti.import(path.join(root, 'src', 'main', 'voice', 'preprocess.ts'))
const { sanitizeJa } = await jiti.import(path.join(root, 'src', 'main', 'voice', 'sanitize.ts'))
const { correctTags } = await jiti.import(path.join(root, 'src', 'main', 'voice', 'tags.ts'))
const { createTranslator } = await jiti.import(path.join(root, 'src', 'main', 'voice', 'translator.ts'))

/** 攔一層 fetch，把模型的原始輸出留下來（表格的「原始輸出」欄）。 */
let lastRaw = ''
async function capturingFetch(url, init) {
  const response = await fetch(url, init)
  const body = await response.clone().text()
  lastRaw = body
  return new Response(body, { status: response.status, headers: response.headers })
}

const translator = createTranslator(
  { baseUrl, apiKey: apiKey.length > 0 ? apiKey : null, model },
  { systemPrompt, fetchImpl: capturingFetch, ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}) }
)

/** 從攔下的回應本文取模型原始文字；拿不到就回傳空字串。 */
function rawOf(body) {
  if (body.length === 0) return ''
  try {
    const data = JSON.parse(body)
    const content = data?.choices?.[0]?.message?.content
    return typeof content === 'string' ? content : ''
  } catch {
    return ''
  }
}

/** 表格儲存格：把換行與直線壓成單行，避免破壞 Markdown 表格。 */
function cell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ⏎ ')
    .trim()
}

console.log(`翻譯評測：${baseUrl}／model=${model}／逾時 ${timeoutMs || 8000}ms／共 ${items.length} 句\n`)
console.log('| # | 中文 | 原始輸出 | 校正後 | 被校正器修了哪些規則 | 耗時 |')
console.log('|---|---|---|---|---|---|')

const stats = { ok: 0, failed: 0, skipped: 0, elapsed: [] }
/** 前文緩衝：維持最後 3 句「中文 → 日文」，和正式管線一致。 */
const previous = []

for (const item of items) {
  const id = item.id ?? '?'
  const pre = preprocessZh(item.zh)

  if (pre.skippable) {
    stats.skipped += 1
    console.log(`| ${id} | ${cell(item.zh)} | — | — | ⏭️ 前處理後只剩標點，不送翻譯 | — |`)
    continue
  }

  const startedAt = Date.now()
  try {
    // eslint-disable-next-line no-await-in-loop -- 有依賴：前文要帶前幾句的譯文
    const result = await translator.translate(pre.text, { emotion: pre.emotion, previous })
    const elapsed = Date.now() - startedAt
    stats.ok += 1
    stats.elapsed.push(elapsed)
    previous.push({ zh: pre.text, ja: result.ja })
    if (previous.length > 3) previous.shift()

    // 「校正後」再用乾淨的 sanitize＋correctTags 跑一次，才能列出修了哪些規則。
    const sanitized = sanitizeJa(rawOf(lastRaw))
    const corrected = sanitized.ok ? correctTags(sanitized.ja) : null
    const fixes = corrected === null ? ['（sanitize 未通過）'] : corrected.fixes

    const expectEmotion = item.expect?.emotion
    const emotionMark =
      expectEmotion === undefined || expectEmotion === pre.emotion ? '' : ` ⚠️ 情緒期待 ${expectEmotion}`
    const expectSkip = item.expect?.skippable
    const skipMark = expectSkip === true ? ' ⚠️ 期待可跳過但沒跳過' : ''

    console.log(
      `| ${id} | ${cell(item.zh)}${emotionMark}${skipMark} | ${cell(rawOf(lastRaw))} | ${cell(result.ja)} | ` +
        `${cell(fixes.length === 0 ? '沒有修正' : fixes.join('；'))} | ${elapsed}ms |`
    )
  } catch (error) {
    const elapsed = Date.now() - startedAt
    stats.failed += 1
    console.log(
      `| ${id} | ${cell(item.zh)} | ${cell(rawOf(lastRaw))} | — | ❌ ${cell(error.message)} | ${elapsed}ms |`
    )
  }
}

const average =
  stats.elapsed.length === 0
    ? 0
    : Math.round(stats.elapsed.reduce((total, value) => total + value, 0) / stats.elapsed.length)
const slowest = stats.elapsed.length === 0 ? 0 : Math.max(...stats.elapsed)
console.log(
  `\n結果：成功 ${stats.ok} 句、失敗 ${stats.failed} 句、跳過 ${stats.skipped} 句；` +
    `平均 ${average}ms、最慢 ${slowest}ms。`
)
console.log('首音延遲還要加上斷句與 TTS 合成，這個數字只作為翻譯段的參考（正式量測見計畫 R7）。')