# AGENTS.md

給在這個 repo 工作的 AI 程式助手：改程式前必讀的指示牌。人類使用者文件在 README.md。

## 專案與北極星

Hermes Live2D 桌面語音助手：本機 Electron（Main 兼任本機後端）負責收音、串流、斷句、翻譯、TTS 調度、Live2D 渲染與本機 MCP 工具；遠端 Hermes 是大腦，irodori-tts 負責發聲，全部走 WireGuard 內網。
主要流程：`Hermes SSE 中文串流 → 斷句 → 中文轉日文＋語音標籤 → irodori-tts 合成 → 依 (epoch, seq) 播放＋中文泡泡同步`。
**目標：首音延遲 ≤ 1.5 秒、Live2D ≥ 55fps、機密不外洩。** 任何改動都要先問：會不會讓首音變慢、讓幀率掉下去、讓 Renderer 拿到機密？衝突時「不卡渲染、不洩漏機密」優先於功能便利。

## 文件地圖

| 要找 | 看 |
|---|---|
| 模組職責、分層 | `ARCHITECTURE.md` |
| 完整流程、守門順序；圖的寫法 | `docs/flows/*.md`；規範 `docs/flows/README.md` |
| 為什麼這樣做；ADR 只記理由 | 先看索引 `docs/decisions/README.md`，再開 `docs/decisions/NNNN-*.md` |
| 守則全文（**現行規則以此為準**）、常見修改 | `docs/guides/coding-style.md` |
| 測試指令、分層節奏 | `docs/guides/testing.md` |
| 併發與排程規則、例外登記（寫 `async`、佇列、計時器、網路請求前必看） | `docs/guides/concurrency.md` |
| 踩過的雷：錯誤寫法 → 正確寫法、修正紀錄（改 VAD／ASR／CSP／Pixi／翻譯參數前必看） | `docs/guides/pitfalls.md` |
| 語音標籤寫法（翻譯提示詞的依據） | `docs/guides/voice-tags.md` |
| 系統總體計畫（產品面） | `docs/hermes_live2d.md` |
| Lint 設定與自訂規則、CI | `eslint.config.mjs`、`tsconfig.node.json`、`tsconfig.web.json`、`vitest.config.ts`、`.env.example`、`.github/workflows/lint.yml` |
| 計畫：進行中 `docs/plans/active/`，結案 `docs/plans/completed/`（不刪） | 新計畫用 `YYYY-MM-DD-slug.md` |

修改或推翻決定時先問使用者，再新增一份 ADR、在舊 ADR 的狀態行補註「被 NNNN 修改／取代」，同一個 commit 更新索引與 coding-style。

## 常用指令

```bash
npm run typecheck   # L0：tsc --noEmit（node＋web 兩份 tsconfig）
npm run lint        # L0：ESLint（沒處理的 Promise、迴圈逐一 await；lint.sh 不含這個，commit 前必跑）
npm test            # L1：vitest run，只跑純邏輯單元測試
npm run test:watch  # L0：改哪個模組就盯哪個測試
npm run build       # L1：electron-vite 建置 main／preload／renderer（utility 一起產出）
npm run dev         # 人工：開透明視窗（需要 .env 與已取得資產）
bash ../Rushia_on/scripts/lint.sh hearmes_live2D   # L2：lint 全套（commit 前必跑）
```

## 紅線（細節見 coding-style.md，理由見 ADR；〔擋：…〕是違反時會擋下的檢查）

1. 機密（Hermes key、TTS key、MCP token、翻譯 key）只在 `.env`，只有 Main Process 可讀；Renderer 一律拿不到。〔擋：人工review＋ast-grep `hl2d-renderer-no-main-import`（`src/renderer/**` 不得 import `src/main/**`、`electron`、`node:*`）〕
2. Renderer 不打任何網路：所有 HTTP（Hermes、翻譯、TTS、MCP client）都在 Main。〔擋：ast-grep `hl2d-renderer-no-network`＋CSP `connect-src 'self' asset:`（見 `src/shared/csp.ts`；CSP 不得加 `'unsafe-eval'`，擋：`hl2d-csp-no-unsafe-eval`）〕`asset:` 是 Main 註冊的本機檔案協定（`src/main/assets.ts`，只開放 `vendor/`、`models/`、`assets/` 三個資料夾），不是網路。
3. ONNX 推論（VAD、ASR、Smart Turn）只能在 utility process，不得進 Renderer 或 Main thread。〔擋：ast-grep `hl2d-onnx-only-in-utility`＋人工review（Main 經 utility-bridge 間接使用）〕
4. 網路請求一律有逾時；而且涵蓋到內容讀完；翻譯與 TTS 超過 8 秒就放棄那一句，泡泡照樣顯示；TTS 逾時一次，該輪後面的句子就不再合成。〔擋：`tests/voice/**`、`tests/hermes/client.test.ts`、ast-grep `hl2d-script-fetch-needs-signal`〕
5. `.env`、`models/`、`vendor/cubism/`、Live2D 模型不得進版控。〔擋：`git ls-files` 檢查，指令見 ADR 0006〕
6. 打斷（barge-in）後舊 `epoch` 的封包一律丟棄，不補播。〔擋：`tests/epoch/**`〕
7. commit 前 lint 全套與 `npm run lint` 0 違規；不放寬 lint 設定或自訂規則。

## 不要碰

- `models/`、`vendor/cubism/`：授權資產，只用 `scripts/fetch-assets` 下載，不入版控。
- `.env`：本機機密，只提交 `.env.example`。
- `lint-sync.sha256` 列出的檔案（`scripts/check_*.py`、`rules/*.yml`、`ruff.base.toml`、`rule-tests/**`）：由個人工具箱同步，要改就改工具箱再跑 `sync-lint.sh`。
- 遠端 Hermes 主機：本 repo 只放設定範本（`remote/hermes/`），由使用者手動部署。

## 工作流程

- 簡單任務直接做；多檔案、架構、資料流、行為變更、效能、安全性先提計畫，等確認再做。不主動新增 .md 文件。
- 只改需求必要的部分，不順手重構，不新增 dependency；產品行為與驗收標準由使用者決定。
- 新增行為要新增測試；修 bug 先寫能重現的測試；已知問題用 `xfail(strict=True)` 並寫日期。
- commit 前 lint 全套與 `npm run lint` 必須 0 違規。不得為了過關放寬 lint 設定或自訂規則；確有必要的例外才加壓制註解，並寫原因。
- CI 沒跑的測試要寫清楚（CI 綠燈 ≠ 全部測試通過）：CI 只跑 lint 全套＋typecheck＋ESLint＋vitest＋build，GUI、真實遠端、模型推論、人工聽測都要本機跑。
- 回報分開寫「已實際執行確認」與「尚未驗證」。
- 改到流程（函式、順序、退回鏈、守門）的 commit 要同時更新 `docs/flows/`。
- 計畫結案時移到 `docs/plans/completed/`，把仍然有效的決策寫成 ADR，並同步 `ARCHITECTURE.md` 與 flows。
