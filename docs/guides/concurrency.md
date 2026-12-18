# 併發與排程

現行規則以此為準，理由見 [ADR 0012](../decisions/0012-concurrency-rules.md)。來源手冊（已歸檔）：[`2026-12-18-concurrency-handbook.md`](../archive/2026-12-18-concurrency-handbook.md)。

## 規則

| # | 規則 | 擋 |
|---|---|---|
| 1 | 迴圈裡不逐一 `await` 互不相關的 IO；真的有先後依賴，或刻意一次做一個，要寫原因 | `eslint:no-await-in-loop` |
| 2 | `Promise.all`／`allSettled` 的數量不跟著資料量走；要打遠端就經過有名額的 client（`src/main/tts/client.ts`） | `rule:hl2d-no-unbounded-promise-all` |
| 3 | 不用 sleep 等狀態改變，等事件、回呼或 Promise | `rule:hl2d-no-sleep` |
| 4 | `setInterval` 只給固定節拍（取樣、動畫、計時），停用時一定清掉 | `rule:hl2d-no-set-interval` |
| 5 | Promise 要 `await`、接 `.catch`，或用 `void` 標明刻意不等；用 `void` 時，錯誤要在那個函式裡面接住 | `eslint:@typescript-eslint/no-floating-promises`、`eslint:@typescript-eslint/no-misused-promises`（`void` 的錯誤處理靠 review） |
| 6 | 網路請求一律有逾時，而且**涵蓋到內容讀完**，不是收到標頭就算數 | `test:tests/hermes/client.test.ts`、`test:tests/voice/`、`rule:hl2d-script-fetch-needs-signal`（`scripts/`） |
| 7 | 不在 Main／utility 用同步的檔案與子程序 API；只在啟動時跑的 `env.ts`、`main/index.ts`、`utility/index.ts` 除外 | `rule:hl2d-no-sync-io` |
| 8 | 吃 CPU 的推論只在 utility process | `rule:hl2d-onnx-only-in-utility` |
| 9 | 純邏輯模組不放 `async`、計時器、IO；清單在規則的 `files`，新增純邏輯檔案時加進去 | `rule:hl2d-pure-modules` |
| 10 | Python 腳本：不用 `time.sleep`、`requests`、`asyncio.create_task`／`ensure_future`／`gather` | Ruff `ASYNC`、`TID251`、`RUF006`（`ruff.toml`） |

- 前端（`src/renderer`）與後端（`src/main`、`src/utility`）同一套規則；`tests/` 不掃。
- 現有命中都在原地寫了原因。新增例外時：ast-grep 用 `// ast-grep-ignore: <規則 id>`，原因寫在上一行；ESLint 用 `// eslint-disable-next-line <規則> -- <原因>`。
- 測併發時斷言「同時進行的最大數量」（例：`tests/tts/client.test.ts`），不要斷言總耗時，CI 忙碌時會時好時壞。

## 只能靠 review 的

- 換寫法可以繞過語法規則，例如先存成變數再 `Promise.all`。
- Python `async` 函式裡的 `threading.Lock`、沒設 `maxsize` 的 `Queue`，Ruff 抓不到。
- 新增佇列時要說明上限；沒有上限就登記在下面。

## 已登記的例外

| 項目 | 為什麼可以 |
|---|---|
| 翻譯不設同時請求上限 | 一句平均 241ms，模擬每秒 100 字、翻譯 400ms 時最多同時 3 個；設上限反而會讓端點卡死時的泡泡一句比一句晚 |
| 播放佇列、TTS 等待名額的隊伍沒有上限 | 長度最多是一輪的句數，打斷或開新一輪就清空 |
| log 佇列沒有上限 | 只記事件不記內容，量小；寫檔失敗只警告一次，不重試 |

TTS 同時最多 `TTS_MAX_CONCURRENCY`（2）個；一句逾時後這一輪就不再合成，見 [`voice-pipeline.md`](../flows/voice-pipeline.md) E 節。

## 寫多步驟流程前：依賴切分表

先列這張表，確認後再寫；沒有資料依賴的 IO 放同一個 Stage 同時執行，不影響結果的動作（log、統計）放背景。

| Stage | 任務 | 依賴（輸入） | 執行方式（依序／同時／背景） | 上限與逾時 | 失敗時（中斷／降級） |
|---|---|---|---|---|---|

檢查三件事：有沒有假依賴（B 沒用到 A 的結果卻排在後面）、最慢的那個有沒有逾時與降級、有沒有副作用擋在主流程上。
