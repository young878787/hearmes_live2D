# 測試

現行規則以此為準（[ADR 0001](../decisions/0001-docs-structure.md)）。

## 分層與指令

| 層 | 指令 | 內容 | 何時跑 |
|---|---|---|---|
| L0 | `npm run typecheck` | `tsc --noEmit`（`tsconfig.node.json`＋`tsconfig.web.json`） | 改任何 `.ts` |
| L0 | `npm run lint` | ESLint：沒處理的 Promise、迴圈逐一 `await`（`src/`、`scripts/`，規則見 [`concurrency.md`](concurrency.md)） | 每個 commit 前；`lint.sh` 不含這個 |
| L0 | `npm run test:watch` | vitest watch | 改單一模組時盯著跑 |
| L1 | `npm test` | `vitest run`：全部純邏輯單元測試 | 每個 commit 前 |
| L1 | `npm run build` | electron-vite 建置 main／preload／renderer | 每個 commit 前 |
| L2 | `bash ../Rushia_on/scripts/lint.sh hearmes_live2D` | ruff、ast-grep（含專案規則 `rules/hl2d-*.yml`：紅線、踩雷與併發守門，慣例見 `sgconfig.yml`、對照見 `docs/guides/pitfalls.md`）、行數／資料夾檔數上限、同步檔檢查 | 每個 commit 前 |
| — | `npm run dev` | 開真實視窗（需要 `.env`） | 人工驗收 |

## 測試寫在哪

- 測試檔放 `tests/<領域>/<模組>.test.ts`，領域資料夾對應 `src/` 的模組界線（`tests/shared/`、`tests/hermes/`、`tests/voice/`、`tests/mcp/`、`tests/live2d/`、`tests/audio/`、`tests/epoch/`、`tests/main/`、`tests/utility/`、`tests/renderer/`）。
- 進入點接線（`src/main/index.ts`、`src/renderer/src/main.ts`）：把各模組與 DOM 換成假物件實際執行一次（`tests/main/startup.test.ts`、`tests/renderer/main-wiring.test.ts`）。vitest 會在測試之間清掉 mock 的呼叫紀錄，啟動要放在每個測試裡重跑。
- 已知缺口用 `it.fails` 並寫日期，功能補上會轉紅，屆時改回 `it`。`it.fails` 對任何錯誤都算通過，同一檔要留至少一個正常的 `it` 確認假物件有接上。
- 只測**純函式與狀態機**：不載入 `electron`、不打網路、不讀模型檔、不依賴 GPU。需要外部服務的地方用注入的 fake（型別見被測模組的 constructor 參數）。
- 共用 fixture 放 `tests/fixtures/`（例如翻譯評測用的 `translate-zh.jsonl`）。
- 需要真實遠端、模型或人工聽測的驗收，不寫進 vitest，記入計畫書的「真實環境」與「人工」表格。

## 已知限制（CI 綠燈 ≠ 全部通過）

CI（`.github/workflows/lint.yml`）只跑：lint 全套 ＋ `npm run typecheck` ＋ `npm run lint` ＋ `npm test` ＋ `npm run build`。

**CI 不會跑**：Electron 視窗與透明穿透（H1）、麥克風與 AEC（H2）、真實 Hermes／翻譯／TTS（R1～R4、R7、R12、R13）、模型推論（R5、R6）、打包（R11、H4）、日文語音聽測（H5～H7）。這些都要在本機照計畫書的表格實測。
