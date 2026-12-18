# 0002 專案 ast-grep 規則：紅線與踩雷守門

- 狀態：採用（第 2 條被 [0012](0012-concurrency-rules.md) 修改）
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-project-ast-grep-rules.md) §2～§3；使用者 2026-12-17 的決定（同意規則清單、扁平 `rules/`＋`hl2d-` 前綴、紅線 4 不做成規則）

## 背景

- 工具箱同步來的 3 條 ast-grep 規則都是 Python，而本專案程式全部是 TypeScript，`ast-grep scan` 實際上沒有檢查任何程式。
- `AGENTS.md` 紅線 1 寫了〔擋：`src/renderer/**` 不得 import `src/main/**`〕，但沒有任何檢查真的在擋；紅線 3 只靠人工 review。
- 2026-12-17 實機驗證踩了 13 個「單元測試全綠、開 GUI 才壞」的雷（記在 `docs/guides/pitfalls.md`），其中一半是固定寫法，可以用語法比對擋在 commit 前。

## 決定

1. **規則放 `rules/` 頂層，檔名與 id 用 `hl2d-` 前綴**：工具箱 `sync-lint.sh` 只認 `rules/*.yml` 頂層，不在同步清單的視為專案自有、同 id 覆蓋通用規則；放子資料夾會讓同 id 覆蓋偵測失效，要支援得改工具箱（本 repo 不改工具箱）。前綴讓專案規則與通用規則一眼可分、不撞 id。
2. **每條 `language: typescript`、用 `files:` 限定範圍、排除 `tests/**`、一律 `severity: error`**：測試會故意寫出違規字串（例如 CSP 測試的關鍵字清單）；lint 必須 0 違規，所以沒有 warning 這一級。
3. **紅線守門 4 條**：`rule:hl2d-renderer-no-main-import`（紅線 1）、`rule:hl2d-renderer-no-network`（紅線 2，比 CSP 早一步擋）、`rule:hl2d-onnx-only-in-utility`（紅線 3）、`rule:hl2d-csp-no-unsafe-eval`。
4. **踩雷守門 6 條**：`rule:hl2d-sherpa-vad-front-needs-false`、`rule:hl2d-no-parentport-close`、`rule:hl2d-no-dirname-triple-climb`、`rule:hl2d-csp-no-quoted-scheme`、`rule:hl2d-pixi-needs-unsafe-eval-polyfill`、`rule:hl2d-translate-body-reasoning-off`。
5. **語法比對擋不乾淨的不做成規則，交給單元測試**：CJS named export（`test:tests/utility/vad.test.ts`）、`finalizing` 復位（`test:tests/utility/asr.test.ts`）、`UtilityProcess` 拆 `.data`（`test:tests/voice/utility-bridge.test.ts`，`MessagePortMain` 的 `event.data` 是合法寫法）、Live2D 初始取景（`test:tests/live2d/fit.test.ts`）。
6. **紅線 4「網路請求一律有逾時」不做成規則**：fetch 都經注入的 `fetchImpl`，要確認 `signal` 有沒有傳到需要資料流分析，ast-grep 會大量誤判；維持 `test:tests/voice/` 守門。
7. **新規則必須附 `rule-tests/<id>-test.yml`（valid／invalid）與 snapshot，並對真實程式做「會咬人」驗證**：暫時寫入違規或還原修正，scan 必須命中對應 id，還原後 0 命中。

## 後果

- `docs/guides/pitfalls.md` 每條踩雷都標明由哪條規則或測試守住；新增踩雷時，能用語法擋的要同時加 `hl2d-*` 規則。
- `rule:hl2d-translate-body-reasoning-off` 把「翻譯關推理」（計畫 hermes-live2d-electron §1.4.1）固化成 lint；那個決定改變時要同一個 commit 改規則。
- `rule:hl2d-no-parentport-close` 以變數名結尾 `port` 判斷、`rule:hl2d-translate-body-reasoning-off` 以欄位判斷，遇到合法的新寫法（例如物件展開）可能誤中；處理方式是修規則或加有原因的壓制註解，不放寬整條（比照 README 規則第 4 條）。
- 若日後要把規則分子資料夾，需先改工具箱 `sync-lint.sh` 的同 id 覆蓋偵測。
