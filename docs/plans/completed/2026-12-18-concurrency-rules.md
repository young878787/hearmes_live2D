# 併發與排程規則：盤點現況並固化成 lint、測試與守則

狀態：**已結案（2026-12-18）**：S1～S6 完成，使用者指示結案（R1、R2、H1 由使用者之後測，結案時尚未驗證，見 §6），決策見 [ADR 0012](../../decisions/0012-concurrency-rules.md)。使用者 2026-12-18 確認：§3 的 Q1～Q4 全部照建議，在目前分支 `feat/turn-split-while-speaking` 上做；同日通知開工。來源：[併發手冊](../../archive/2026-12-18-concurrency-handbook.md)（原 `docs/ai-2.md`，下稱「手冊」）。

## 0. 盤點結果

基準：分支 `feat/turn-split-while-speaking`（`408a311`），typecheck 通過、788 個測試通過、個人 lint 0 違規。
「實測」＝2026-12-18 在暫存區用假伺服器或假物件重現過；「讀碼」＝只看程式推得，未重現。

### 0.1 手冊逐項對照

| 手冊項目 | 現況 | 處置 |
|---|---|---|
| 迴圈逐一 `await` | `src` 4 處、`scripts` 5 處，沒有一處在首音路徑上：SSE 讀取與翻譯評測有真依賴，其餘是啟動清 log、開 App 候選路徑、一次性腳本 | 不改成併發；加規則，現有的逐處寫原因 |
| `async` 內的阻塞呼叫 | ONNX 已隔離在 utility process。Main 有 3 處同步檔案操作，2 處只在啟動時跑，1 處是 `existsSync`（[`adapters.ts:90`](../../../src/main/mcp/adapters.ts#L90)） | 加規則擋新增 |
| `sleep` 輪詢 | 0 處。3 個 `setInterval` 都是固定節拍（泡泡打字、嘴型取樣、靜音計時），不是等狀態 | 加規則擋新增 |
| 孤兒任務 | 2 處沒處理的 Promise，其中 1 處是真 bug（§0.2 B2）；另有 34 處明寫 `void` | 修 bug、加規則 |
| 無上限併發 | TTS 上限 2，已有測試。翻譯沒有上限，決定不設（§3 Q2） | 加規則；翻譯登記為例外 |
| 無界佇列 | 播放、TTS 等待、log 佇列都沒有上限，前兩者受單輪句數限制，打斷就清空 | 寫進守則當已知例外 |
| 跨執行緒的鎖 | 不適用（沒有 thread 鎖） | 只寫進守則 |
| 逾時保護 | **有漏洞**：Hermes 只保護到收到標頭（§0.2 B1） | 修 |
| 純邏輯層 | 已經做到：`shared/` 與 16 個模組沒有 `async`、沒有 IO，但沒有檢查在守 | 加規則 |
| Python | 只有 4 支工具腳本，沒有 `async` | Ruff 規則屬預防，目前 0 命中 |

### 0.2 找到的問題

| 代號 | 問題 | 證據 |
|---|---|---|
| **B1** | Hermes 回了標頭、內容卻沒送完時永遠等下去，違反紅線 4。逾時計時器在收到標頭時就清掉，`startRun`、`stop`、`approve`、`health` 與錯誤內容的讀取都沒有保護（[`client.ts:322`](../../../src/main/hermes/client.ts#L322)） | 實測：逾時設 300ms，3 秒後四個都還沒結束；翻譯與 TTS 用同一台假伺服器都準時逾時。此時按停止鈕，狀態停在「停止中」回不來 |
| **B2** | `local_set_clipboard` 沒等寫入完成就回報成功，失敗也不會回報（[`adapters.ts:56`](../../../src/main/mcp/adapters.ts#L56)）。Electron 45 的 `clipboard.writeText` 回傳 Promise | 型別檢查規則抓到，`electron.d.ts:7496` 確認 |
| **B3** | 過場音第一次讀檔途中再被呼叫，會拿到空清單，那一輪就沒有過場音（[`filler.ts:57`](../../../src/main/voice/filler.ts#L57)） | 實測：同時呼叫兩次，分別得到 5 條與 0 條。實際視窗很短，影響小 |
| **B4** | `fetch-assets` 下載沒有逾時，違反紅線 4（[`fetch-assets.mjs:103`](../../../scripts/fetch-assets.mjs#L103)） | 讀碼 |
| **B5** | TTS 卡死時泡泡越來越慢：逾時從拿到名額才起算，排隊時間不算，第 n 句約 `8 × ⌈n/2⌉` 秒才出現 | 實測：8 句加收尾，依序在 1、1、2、2、3、3、4、4、5 倍逾時出現。處理方式見 §3 Q3 |

## 1. 設計

### 1.1 規則放在哪個工具

沿用 [ADR 0002](../../decisions/0002-project-ast-grep-rules.md)：能用語法判斷的放 ast-grep，需要型別的才用 ESLint。命中數都是試跑的結果。

| 工具 | 規則 | 範圍 | 現有命中 → 處理 |
|---|---|---|---|
| ast-grep | `hl2d-no-unbounded-promise-all`：禁 `Promise.all(x.map(…))`，`allSettled` 相同 | `src` | 2 → 寫原因（本機 5 個檔、關閉 MCP session） |
| ast-grep | `hl2d-no-sleep`：禁用 `setTimeout` 包成的 sleep | `src` | 0 |
| ast-grep | `hl2d-no-set-interval`：新增固定節拍要寫原因 | `src` | 3 → 寫原因 |
| ast-grep | `hl2d-no-sync-io`：禁 `*Sync` 檔案與子程序呼叫；啟動檔 `env.ts`、`main/index.ts`、`utility/index.ts` 除外 | `src` | 1 → 寫原因 |
| ast-grep | `hl2d-pure-modules`：純邏輯清單禁 `async`、計時器、IO、`electron` | `src/shared/**`＋16 個模組 | 0 |
| ast-grep | `hl2d-script-fetch-needs-signal`：`fetch` 的選項要有 `signal` | `scripts/*.mjs` | 1 → 由 B4 修掉 |
| ESLint | `no-floating-promises`、`no-misused-promises`（需要型別） | `src` | 2 → 修 |
| ESLint | `no-await-in-loop` | `src`、`scripts` | 9 → 寫原因 |
| Ruff | `ASYNC`、`TID251`（禁 `time.sleep`、`requests`、`asyncio.create_task`／`ensure_future`／`gather`）、`RUF006` | 全部 `.py` | 0 |

- 前端（`src/renderer`）、後端（`src/main`、`src/utility`）同一套規則。
- 測試不掃：迴圈 `await` 在測試裡是正常寫法（現有 7 處）。
- Ruff 寫在專案的 `ruff.toml`，不動工具箱同步的 `ruff.base.toml`。

### 1.2 手冊裡不照抄的部分

| 手冊寫法 | 問題 | 改成 |
|---|---|---|
| `[tool.ruff.lint] select = ["ASYNC", "TID251"]` | 實測會蓋掉現有的 `F`、`B` 規則；區段名也只適用 `pyproject.toml` | `[lint] extend-select` |
| 全面禁 `Promise.all` | 4 處裡有 2 處是固定 4 個，或等待已經開始的工作，會誤擋 | 只禁 `.map` 形式 |
| 引入 `p-limit`、`piscina`、`cockatiel`、Temporal | TTS 已有名額控制，CPU 工作已在 utility process | 不引入 |
| 用總耗時 `< 250ms` 斷言併發 | CI 忙碌時會時好時壞 | 斷言同時進行的最大數量，`tests/tts` 已經這樣做 |
| `domain/` 資料夾 | 搬檔案等於重構 | 用檔案清單守 |

### 1.3 不在範圍

順便發現、這次不修，要一起處理請說：

- 收音啟動到一半失敗時麥克風不會關（實測，[`capture.ts:409`](../../../src/renderer/audio/capture.ts#L409)：`stop()` 因為 `isRunning` 還是 false 而直接返回）。
- Smart Turn 前處理每次同步佔用 utility 75～109ms（M1 實測），而且沒算進 log 的 `turnMs`，所以該數字偏低。
- `AudioContext.resume()` 若一直不回應，播放佇列會卡住，看門狗管不到（只用假物件重現；Electron 預設允許自動播放，發生機率低）。
- PCM 送往 utility 沒有背壓、MCP session 沒有閒置回收（讀碼）。

## 2. 實作步驟

每階段：先寫會失敗的測試或違規案例 → 實作 → 跑 §4.1 V0 → 一個 commit → push 目前分支。沒過就停下回報。

1. **S1 修 B1～B4**：B1 讓計時器涵蓋到內容讀完，`POST /v1/runs` 不接打斷訊號的設計（`e204d19`）不變；B2 補 `await`；B3 快取讀檔的 Promise；B4 改成 60 秒沒收到資料就放棄。→ V1
2. **S2 ast-grep 6 條**＋`rule-tests` 與 snapshot，現有命中逐處加有原因的壓制註解。→ V2
3. **S3 ESLint**：加 devDependency `eslint`、`typescript-eslint`；`eslint.config.mjs`、`npm run lint`，CI 的 node job 加一步。`app.whenReady().then(start)` 補錯誤處理，啟動失敗會顯示既有的錯誤視窗。→ V3
4. **S4 Ruff**：`ruff.toml` 加 `extend-select` 與禁用清單。→ V4
5. **S5 修 B5**：同一輪有一句 TTS 逾時，該輪後面的句子就不再合成、直接顯示泡泡，下一輪恢復。只看逾時，HTTP 錯誤與被打斷不算。→ V5
6. **S6 文件**。→ V6
   - 新增 `docs/guides/concurrency.md`：專案版規則、例外登記（含翻譯不設上限的理由）、手冊的依賴切分表範本。
   - `docs/ai-2.md` 移到 `docs/archive/2026-12-18-concurrency-handbook.md`，同步本計畫的來源連結。
   - 新增 ADR 0012，並在 ADR 0002 狀態行補註第 2 條被修改（`scripts` 規則用 `javascript`，另加 ESLint）。
   - 同步 ADR 索引、`AGENTS.md`（文件地圖、指令、紅線 4）、`coding-style.md`、`testing.md`、`pitfalls.md`（加 B1）、`flows/voice-pipeline.md`、`ARCHITECTURE.md`。

## 3. 你已決定（2026-12-18）

| 編號 | 決定 | 理由與代價 |
|---|---|---|
| **Q1** | 加 `eslint`、`typescript-eslint` 兩個 devDependency | 連同間接依賴約 90 個套件，只用在開發與 CI，掃 `src` 約 5 秒。B2 就是靠它抓到的，ast-grep 看不到型別 |
| **Q2** | 翻譯不設同時請求上限，登記為例外 | 翻譯平均 241ms，模擬每秒 100 字、翻譯 400ms 時最多同時 3 個；設上限反而會讓端點卡死時的泡泡像 B5 一樣變慢 |
| **Q3** | 同一輪有一句 TTS 逾時，該輪後面的句子不再合成、直接顯示泡泡，下一輪恢復 | 代價是偶發逾時一次，該輪後面都沒有聲音 |
| **Q4** | `docs/ai-2.md` 移到 `docs/archive/2026-12-18-concurrency-handbook.md` 當來源 | 現行規則只留一份在 `guides/` |

## 4. 驗收計畫

### 4.1 自動化（離線）

| 項目 | 指令 | 通過標準 | 失敗時 |
|---|---|---|---|
| V0 全套（每階段） | `npm run typecheck`、`npm test`、`npm run build`、`bash ../Rushia_on/scripts/lint.sh hearmes_live2D`；S3 後加 `npm run lint` | 0 failed、0 違規，測試數 ≥ 788 | 修到通過，不放寬設定 |
| V1 修 bug | `npx vitest run tests/hermes tests/mcp tests/voice tests/main` | 新測試在修改前失敗、修改後通過，涵蓋：`startRun`／`stop`／`approve`／`health`／非 2xx 錯誤內容卡住都在各自時限內結束；`startRun` 卡住時按停止鈕，時限到後離開「停止中」；剪貼簿寫入失敗時工具回報錯誤；過場音同時載入兩次結果相同 | 修程式，不放寬測試 |
| V2 ast-grep 會咬人 | `uvx --from ast-grep-cli@0.51.2 ast-grep test`；每條規則在真實檔案暫時寫入一個違規再 `ast-grep scan` | 測試 19 條全過；每條都命中自己的 id；還原後 0 命中，`git diff` 沒有暫時修改 | 修規則 |
| V3 ESLint 會咬人 | `npm run lint`；暫時拿掉 B2 的 `await`，並在 `src/renderer` 加一個沒處理的 Promise | 兩處都報 `no-floating-promises`；還原後 0 違規 | 修設定 |
| V4 Ruff 會咬人 | `uvx ruff@0.17.5 check .`；暫時加一支違規 `.py` | `ASYNC110`、`ASYNC251`、`TID251`、`RUF006` 都報；故意放的未使用 import 仍報 `F401`；刪除後 0 違規 | 修設定 |
| V5 TTS 卡死 | `npx vitest run tests/voice/pipeline` | TTS 全部卡住、8 句時，所有泡泡在 2 倍逾時內依序出現；下一輪會重新合成；HTTP 錯誤不觸發，下一句照常合成 | 修程式 |
| V6 文件 | 檢查這次改到的文件裡的相對連結與 ADR 索引引用的規則 id | 連結目標與 `rules/` 檔案全部存在 | 修文件 |

### 4.2 真實環境

| 項目 | 操作 | 通過標準 | 失敗時 |
|---|---|---|---|
| R1 Hermes 正常路徑 | 真 Hermes 送 3 句、核准 1 次、途中停止 1 次 | 3 句都有回覆；核准後繼續執行；停止後回到待命 | 停下回報 |
| R2 首音沒變慢 | 改動前（`408a311`）後各送 10 句相同短句，比對 `logs/reply/` 的 `playedMs − firstDeltaMs`（排除 Hermes 首字波動） | 中位數增加 ≤ 50ms | 停下回報 |

### 4.3 人工（你判斷）

| 項目 | 做法 | 通過標準 |
|---|---|---|
| H1 規則嚴不嚴 | 看 S2、S3 的壓制註解清單 | 你接受每一條的原因 |

### 4.4 不驗

- Live2D 幀率：沒有改動渲染路徑。
- 真 TTS 卡死：只用假伺服器模擬，不去弄壞遠端。

## 5. 風險與假設

- 工具箱的 `lint.sh` 不會跑 ESLint，而我不改工具箱：commit 前要多跑 `npm run lint`，寫進 `AGENTS.md`，CI 也會擋。
- `void` 視為「刻意不等」，不會被擋；34 處 `void` 不逐一補錯誤處理，守則會要求新增時在函式內自己接住錯誤。
- ast-grep 用語法比對，換寫法可以繞過（例如先存成變數再 `Promise.all`），仍要靠 review。
- Ruff 抓不到 `async` 裡的 `threading.Lock` 與沒設 `maxsize` 的 `Queue`（實測），只寫進守則。
- commit 到目前分支 `feat/turn-split-while-speaking`（使用者 2026-12-18 決定）。該分支原計畫的人工驗收（U1～U10）還沒做完，之後驗收會同時包含兩份計畫的改動，出問題要靠分階段的 commit 區分。

## 6. 實作結果

2026-12-18，分支 `feat/turn-split-while-speaking`（基準 `408a311`），已實際執行確認：

| 項目 | 結果 |
|---|---|
| V0 | 每階段都通過；最後 809 個測試通過（基準 788），typecheck、build、ESLint、個人 lint 都是 0 違規 |
| V1 | 新測試 11 個先失敗、修正後通過。另用真的 `fetch` 打本機假伺服器（逾時 300ms）：`startRun`、`stop`、`approve`、`health`、非 2xx 的 `events` 都在 300～303ms 結束 |
| B4 | 腳本複本（時限改 1 秒）打本機假伺服器：沒回標頭、傳到一半停住都會放棄並刪掉 `*.part`；總時間超過時限但一直有資料的照樣下載完成 |
| V2 | 規則測試 19 條全過；6 條規則在真實檔案寫入違規都命中自己的 id，純邏輯清單的每個檔案都試過；還原後 0 命中 |
| V3 | 拿掉 B2 的 `await`、在 `src/renderer` 加沒處理的 Promise，都報 `no-floating-promises`；還原後 0 違規 |
| V4 | `ASYNC110`、`ASYNC251`、`TID251`、`RUF006`、`F401` 都報；刪除後 0 違規 |
| V5 | 8 句全部卡住時，泡泡在 2 倍逾時內依序出現，只送出 2 個請求；翻譯完成順序相反時也成立；下一輪會重新合成；HTTP 錯誤與打斷不觸發 |
| V6 | 144 個相對連結與規則、測試引用全部存在 |

和計畫不同的地方：

- **R1、R2 還沒用真的 Hermes 跑**：`.env` 指到本機轉發埠，執行當時 Hermes 與 TTS 都拒絕連線。替代驗證是用本機假伺服器（固定延遲）跑真的 client 與管線：核准後會繼續、停止後回到待命；首字到首句合成好，改動前後各兩次、每次 10 句，中位數 126.5／127.5ms 對 127.5／127.5ms。這不含 Renderer 播放，不能代替 R2。
- 純邏輯清單是 17 個模組，不是 16 個：多加 `renderer/src/transcript.ts`。
- TTS client 補了一個檢查：剛輪到名額就被中止的句子，原本仍會送出請求。S5 需要它，也有測試。
- 一句逾時後，排隊排在它之後的句子不論句序都中止；只看句序的話，翻譯完成順序亂掉時會超過 2 倍逾時。
- ADR 0007 第 3 條（放棄那一句）也被 ADR 0012 修改，狀態行與索引一併補註。

尚未驗證：R1、R2（真 Hermes）、H1（壓制註解的原因是否接受）、實際開 App 時的啟動錯誤視窗與剪貼簿寫入。
