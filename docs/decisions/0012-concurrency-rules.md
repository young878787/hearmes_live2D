# 0012 併發規則：語法的用 ast-grep，要看型別的用 ESLint，TTS 逾時後這一輪不再合成

- 狀態：採用（修改 [0002](0002-project-ast-grep-rules.md) 第 2 條、[0007](0007-japanese-voice-chinese-bubble.md) 第 3 條）
- 日期：2026-12-18
- 來源：[計畫書](../plans/completed/2026-12-18-concurrency-rules.md) §0～§3；使用者 2026-12-18 的決定（Q1～Q4）

## 背景

拿一份通用的[併發手冊](../archive/2026-12-18-concurrency-handbook.md)盤點本專案，多數項目已經做到，但沒有檢查在守；另外找到幾個真的問題：

- Hermes 回了標頭、內容卻沒送完時永遠等下去（實測逾時設 300ms，3 秒後還沒結束），違反紅線 4。
- `local_set_clipboard` 沒等寫入完成就回報成功。Electron 45 的 `clipboard.writeText` 回傳 Promise，只有看得到型別的檢查抓得到。
- TTS 同時只有 2 個名額，逾時從拿到名額才起算：TTS 卡死時第 n 句的泡泡要等 `8 × ⌈n/2⌉` 秒。

## 決定

1. **沿用 ast-grep，只有需要型別或控制流程的才用 ESLint**：新增 `rule:hl2d-no-unbounded-promise-all`、`rule:hl2d-no-sleep`、`rule:hl2d-no-set-interval`、`rule:hl2d-no-sync-io`、`rule:hl2d-pure-modules`、`rule:hl2d-script-fetch-needs-signal`；ESLint 只開 `no-floating-promises`、`no-misused-promises`、`no-await-in-loop` 三條，不管格式與風格。
2. **規則的語言不再限定 `typescript`**（修改 0002 第 2 條）：檢查 `scripts/*.mjs` 的規則用 `javascript`。0002 第 6 條不變，`src` 的逾時仍由測試守；腳本直接呼叫 `fetch`，語法就看得出來。
3. **一句 TTS 逾時，這一輪後面的句子不再合成、直接顯示泡泡，下一輪恢復**（修改 0007 第 3 條）。只看逾時，HTTP 錯誤與被打斷不算。
4. **翻譯不設同時請求上限**：平均 241ms，模擬最多同時 3 個；設了上限，端點卡死時會出現和 TTS 一樣的問題。
5. **手冊不照抄的部分**：不全面禁 `Promise.all`（固定數量的會誤擋）、不引入 `p-limit`／`piscina`／`cockatiel`／Temporal（名額控制與 CPU 隔離已經有了）、不用總耗時斷言併發、不為了 `domain/` 搬檔案（改用檔案清單守）。

## 後果

- 現行規則與例外登記在 `docs/guides/concurrency.md`。
- 多了 `eslint`、`typescript-eslint` 兩個 devDependency；工具箱的 `lint.sh` 不跑 ESLint，commit 前要另外跑 `npm run lint`，CI 也會擋。
- 偶發逾時一次，那一輪後面就都沒有聲音，這是第 3 條的代價。
- `void` 視為刻意不等，不會被擋；語法規則換寫法可以繞過，仍要靠 review。
