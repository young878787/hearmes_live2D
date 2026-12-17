# 專案 ast-grep 規則：把紅線與踩雷紀錄變成 lint

狀態：**已結案（2026-12-17）**：新增 10 條專案 ast-grep 規則（紅線 4＋踩雷 6），決策見 [ADR 0002](../../decisions/0002-project-ast-grep-rules.md)。使用者 2026-12-17 確認：規則清單、扁平 `rules/`＋`hl2d-` 前綴、紅線 4 不做成規則。實作時與原計畫的差異：`hl2d-csp-no-quoted-scheme` 範圍從 `src/shared/csp.ts` 放大到 `src/**`＋`electron.vite.config.ts`（只比對字串內帶引號的 scheme，放大不增加誤報）；`hl2d-no-dirname-triple-climb` 範圍加上 `src/utility/**`（utility 也是同一個 `out/main` 輸出目錄）。

## 0. 問題

- `rules/` 現在只有 3 條工具箱同步的**Python** 規則（`subprocess-needs-timeout`、`httpx-client-needs-timeout`、`no-environ-write`），但本專案的程式**全部是 TypeScript**，所以 `ast-grep scan` 實際上一行程式都沒檢查到。
- `AGENTS.md` 紅線 1 寫著〔擋：`src/renderer/**` 不得 import `src/main/**`〕，但 repo 裡**沒有任何檢查在擋**；紅線 3 只靠人工 review。
- [`docs/guides/pitfalls.md`](../../guides/pitfalls.md) 的 11 條踩雷，有一半可以用語法比對擋住，目前只靠文件與部分單元測試。

## 1. 影響範圍

- 新增：`rules/hl2d-*.yml`、`rule-tests/hl2d-*-test.yml` 與 `rule-tests/__snapshots__/hl2d-*-snapshot.yml`。
- 修改：`sgconfig.yml`（註解）、`AGENTS.md`（紅線的〔擋〕）、`docs/guides/pitfalls.md`（每條附規則 id）、`docs/guides/testing.md`（L2 說明）。
- 不改：程式碼行為、CI workflow（`ast-grep test`／`scan` 已在 CI 跑，新規則自動生效）、工具箱同步檔、lint 設定的嚴格度。

## 2. 架構（建議方案）

**維持扁平的 `rules/`，專案規則用 `hl2d-` 前綴、`language: typescript`、每條用 `files:` 限定範圍。**

- 理由：工具箱 `sync-lint.sh` 只認 `rules/*.yml` 頂層——不在同步清單的就當專案自有、同 id 會覆蓋通用規則。若改成 `rules/project/` 子資料夾，sync 的「同 id 覆蓋」偵測不到子資料夾，會出現重複 id；要支援得改工具箱（紅線：本 repo 不改工具箱）。
- 前綴讓「專案規則 vs 通用規則」一眼可分，也避免和未來的通用規則撞 id。
- 測試一律排除 `tests/**`（測試裡會故意寫出違規字串，例如 CSP 測試的關鍵字清單）。
- 替代方案：子資料夾分層。較整齊，但需要先改工具箱的 `sync-lint.sh`，不推薦在本次做。

## 3. 規則清單

全部 `severity: error`（lint 必須 0 違規）。`note` 寫「為什麼＋正確做法＋連到 pitfalls.md 第幾條」。

### 3.1 紅線守門（AGENTS.md 紅線 1～3、CSP）

| id | 範圍 | 擋什麼 |
|---|---|---|
| `hl2d-renderer-no-main-import` | `src/renderer/**` | import 來源含 `main/`、`electron`、`node:*`（紅線 1） |
| `hl2d-renderer-no-network` | `src/renderer/**` | `fetch(`、`new XMLHttpRequest`、`new WebSocket`、`new EventSource`（紅線 2，CSP 之前先擋在 lint） |
| `hl2d-onnx-only-in-utility` | `src/**`，排除 `src/utility/**` | import／`require` `onnxruntime-node`、`sherpa-onnx-node`、`onnxruntime-web`（紅線 3） |
| `hl2d-csp-no-unsafe-eval` | `src/**`、`electron.vite.config.ts` | 字串含 `'unsafe-eval'`（帶引號的 CSP 關鍵字；`import 'pixi.js/unsafe-eval'` 不會誤中） |

### 3.2 踩雷守門（pitfalls.md）

| id | 範圍 | 擋什麼 | pitfalls |
|---|---|---|---|
| `hl2d-sherpa-vad-front-needs-false` | `src/utility/**` | `$V.front()` 不帶參數 | 第 1 條 |
| `hl2d-no-parentport-close` | `src/utility/**` | 物件名結尾為 `port`／`Port` 的 `.close()` | 第 5 條 |
| `hl2d-no-dirname-triple-climb` | `src/main/**` | `path.resolve`／`path.join` 搭配 `__dirname` 且字串含 `../../..` | 第 6 條 |
| `hl2d-csp-no-quoted-scheme` | `src/shared/csp.ts` | 字串含 `'blob:'`、`'data:'`、`'asset:'`、`'https:'` 等加引號的 scheme | 第 7 條 |
| `hl2d-pixi-needs-unsafe-eval-polyfill` | `src/renderer/**` | 檔案有 `new Application(` 卻沒有 `import 'pixi.js/unsafe-eval'` | 第 8 條 |
| `hl2d-translate-body-reasoning-off` | `src/main/**` | 物件字面量有 `max_tokens` 卻沒有 `reasoning_effort` | 第 9 條 |

### 3.3 不做成規則（理由）

| 踩雷 | 理由 |
|---|---|
| 第 2 條 CJS named export | 寫法多變，規則易誤判；`pickVadConstructor` 已有單元測試 |
| 第 3 條 `finalizing` 復位 | 語意問題，語法比對擋不住；`asr.test.ts` 已擋 |
| 第 4 條 `UtilityProcess` 拆 `.data` | `MessagePortMain` 的 `event.data` 是合法寫法，規則分不出來；`utility-bridge.test.ts` 已擋 |
| 第 10 條 Live2D 縮放 | 規則只能比對字面，價值低；`fit.test.ts` 已擋 |
| 第 11 條 Cubism Core 版本 | 是資產不是程式碼，ast-grep 看不到 |

## 4. 實作步驟（每階段：驗證 → commit → push 分支 `feat/electron-live2d-assistant`）

1. **P1 架構**：`sgconfig.yml` 註解寫明專案規則慣例（`hl2d-` 前綴、TS、`files` 限定、排除 tests）。→ `ast-grep test`、`ast-grep scan` 照舊通過。
2. **P2 紅線規則**（§3.1 四條＋各自 rule-test 的 valid／invalid 案例，`ast-grep test -U` 產生 snapshot）。→ 驗收 A1～A4。
3. **P3 踩雷規則**（§3.2 六條＋rule-test）。→ 驗收 A1～A4。
4. **P4 文件**：`AGENTS.md` 紅線 1～3 的〔擋〕改成實際規則 id；`pitfalls.md` 每條附規則 id 或「測試擋」；`testing.md` L2 補一句專案規則慣例。→ 驗收 A5。

## 5. 驗收計畫

### 5.1 自動化

| # | 項目 | 指令／操作 | 通過標準 | 失敗時 |
|---|---|---|---|---|
| A1 | 規則測試 | `uvx --from ast-grep-cli@0.51.2 ast-grep test` | 每條新規則的 valid 全部不命中、invalid 全部命中；snapshot 無差異；0 fail | 修規則，不刪案例 |
| A2 | 現有程式 0 誤報 | `uvx --from ast-grep-cli@0.51.2 ast-grep scan` | 0 命中 | 先判斷是真違規（停下回報）還是規則誤判（修規則）；**不加壓制註解過關** |
| A3 | 規則會咬人（對真實程式） | 每條規則各暫時還原一個真實修正或寫一行違規，例：`front(false)`→`front()`、刪掉 `reasoning_effort`、刪掉 `import 'pixi.js/unsafe-eval'`、`blob:`→`'blob:'`、renderer 加 `import … from '../../main/env'` | 每次 scan 都命中對應的規則 id；還原後 0 命中；`git diff` 不留暫時修改 | 修規則 |
| A4 | lint 全套 | `bash ../Rushia_on/scripts/lint.sh hearmes_live2D`＋`npm test` | 0 違規、測試全過 | 停下回報 |
| A5 | 文件 | 檢查 pitfalls／AGENTS 的連結與規則 id | 連結全部存在；文件中的 id 與 `rules/` 一致 | 修文件 |
| A6 | CI | push 後 `gh run list --branch feat/electron-live2d-assistant` | lint workflow 全綠（含 ast-grep job） | 修 |

### 5.2 不在本次範圍

- 紅線 4「網路請求一律有逾時」的規則：fetch 都經注入的 `fetchImpl`，要追蹤 `signal` 是否傳到需要資料流分析，ast-grep 做不乾淨；維持現有 `tests/voice/**`。
- Cubism Core 版本的執行期檢查（屬功能變更）。
- 改工具箱（`sync-lint.sh`、通用規則）或 CI workflow。

## 6. 風險與假設

- **假設**：ast-grep 0.51.2 的 TypeScript 解析器能處理本 repo 的語法（已實測 `$V.front()` 可命中）。
- **誤報風險**：`hl2d-no-parentport-close`、`hl2d-translate-body-reasoning-off` 以命名或欄位判斷，未來新增合法寫法時可能誤中；遇到時改規則或依 AGENTS.md 加有原因的壓制註解，不放寬整條。
- 規則把 2026-12-17 的決定（如 `reasoning_effort: "none"`）固化；決定改變時要同步改規則。

## 7. 實作結果

2026-12-17，分支 `feat/electron-live2d-assistant`（基準 `2f7b816`；P1 `5db6e24`、P2 `0b59382`、P3 `1418e2e`、P4 `3e19579`），已實際執行確認：

| 項目 | 結果 |
|---|---|
| A1 規則測試 | `ast-grep test`：13 passed、0 failed（新規則 10 條的 valid 全不命中、invalid 全命中） |
| A2 現有程式 | `ast-grep scan`：0 命中，未加任何壓制註解 |
| A3 會咬人 | 10 條逐一在真實程式寫入違規或還原修正，scan 都命中對應 id 與行號；還原後 0 命中、`git diff` 無殘留 |
| A4 全套 | lint 全套 0 違規；`npm run typecheck` 通過；`npm test` 645 passed |
| A5 文件 | 連結全部存在；AGENTS／pitfalls 引用的 id 與 `rules/` 一致 |
| A6 CI | `3e19579`：lint-sync、file-limits、node、ruff、ast-grep 全綠 |
