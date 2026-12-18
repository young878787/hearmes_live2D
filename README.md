# hearmes_live2D

Hermes Live2D 桌面語音助手：Windows／macOS 上的透明 Live2D 桌面寵物。本機負責收音、串流斷句、中文→日文翻譯與語音標籤、TTS 調度、Live2D 渲染與嘴型同步、初階本機 MCP 工具；遠端 **Hermes Agent** 是大腦，**irodori-tts** 負責發聲，全部走 **WireGuard** 加密內網。

> 資料夾與 repo 名稱沿用 `hearmes_live2D`，與上游專案 Hermes 的拼法不同。

## 需求

- Node.js ≥ 22.12（開發環境用 Node 24／npm 11）
- 遠端可連的 Hermes Agent 與 irodori-tts（本專案不會主動部署或修改遠端）
- WireGuard：本機與遠端主機已互通（本專案假設 tunnel 已建好）

## 安裝與執行

```bash
npm install
cp .env.example .env             # 填入你的遠端位址與金鑰，.env 不進版控
node scripts/fetch-assets.mjs    # 下載 VAD／ASR／Smart Turn 模型（約 140MB）；--check 只檢查不下載
# Cubism Core 與 Live2D 模型涉及授權，腳本不下載，要自己取得後放好（見下方資產表）
node scripts/fetch-assets.mjs --check   # 確認還缺哪些項目
npm run gen:fillers              # 合成過場音；需要 .env 的 TTS_BASE_URL，沒設就跳過（不影響其他功能）
npm run dev                      # 開透明視窗（需要 `.env` 完整，否則啟動會列出缺哪些變數）
```

常用指令：

| 指令 | 用途 |
|---|---|
| `npm run dev` | 開發模式（electron-vite，含 HMR） |
| `npm run build` | 建置 main／preload／renderer 到 `out/` |
| `npm run typecheck` | 型別檢查（main／preload／renderer） |
| `npm run lint` | ESLint（沒處理的 Promise、迴圈逐一 `await`） |
| `npm test` | 純邏輯單元測試（vitest） |
| `node scripts/fetch-assets.mjs` | 下載語音模型（`--check` 只檢查、`--only <項目>` 只下載指定項） |
| `npm run gen:fillers` | 合成過場音到 `assets/fillers/`（需要 `.env` 的 `TTS_BASE_URL`） |
| `npm run eval:translate` | 翻譯評測（需要 `.env` 的 `TRANSLATE_*`） |

## 需要自己取得的資產（都不進版控）

公開 repo 不能放下列第三方授權內容，**首次執行前要用 `scripts/fetch-assets.mjs` 或手動取得**（`--check` 會列出還缺哪些）：

| 資產 | 內容 | 放置位置 | 授權 |
|---|---|---|---|
| Cubism Core | Live2D 官方 JavaScript runtime | `vendor/cubism/live2dcubismcore.js` | Live2D proprietary，要自己到官方下載頁同意條款後取得；官方包內的檔名是 `live2dcubismcore.min.js`，**改名成 `live2dcubismcore.js`** 再放進來 |
| Live2D 模型 | 本專案使用 Rushia 模型 | `models/live2d/Rushia/` | 模型本身的授權由模型擁有者決定，**不隨 repo 散播** |
| Silero VAD | 人聲偵測 ONNX | `models/vad/` | MIT |
| 串流 ASR | `Luigi/x-asr-zh-tw-en-streaming-ft75m`（繁中／中英夾雜） | `models/asr/` | **授權尚未確認**，使用前請自行確認 |
| Smart Turn | 語意輪次結束偵測 ONNX | `models/smart-turn/` | 依上游模型授權 |

`.env` 的 `LIVE2D_MODEL_PATH` 預設指向 `models/live2d/Rushia/RushiaHD.model3.json`。

## 設定（`.env`）

完整變數清單與預設值見 [`.env.example`](.env.example)，驗證規則在 [`src/shared/env-schema.ts`](src/shared/env-schema.ts)。**只有 Main Process 會讀 `.env`**，Renderer 拿不到任何金鑰。

`TRANSLATE_BASE_URL`／`TRANSLATE_MODEL` 沒設定時，程式照常啟動，但**語音軌停用，只顯示中文泡泡**。

## 文件

| 要找 | 看 |
|---|---|
| 模組分層、效能目標、信任邊界 | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| 產品計畫與完整設計 | [`docs/hermes_live2d.md`](docs/hermes_live2d.md) |
| 實作計畫與驗收（進行中／已結案） | [`docs/plans/`](docs/plans/) |
| 語音標籤手冊（irodori-tts） | [`docs/guides/voice-tags.md`](docs/guides/voice-tags.md) |
| 測試分層與 CI 覆蓋範圍 | [`docs/guides/testing.md`](docs/guides/testing.md) |
| AI 協作守則 | [`AGENTS.md`](AGENTS.md) |

## 已知限制

- **尚未設定打包**（`electron-builder` 已移除，2026-12-17 決定延後）：目前只能從原始碼用 `npm run dev` 跑。要產 dmg／exe 得先補 `extraResources`（`vendor/`、`models/`、`assets/`、`prompts/`）與原生 addon 的 `asarUnpack`；`src/main/assets.ts` 與 `src/main/env.ts` 已經先寫好打包後的路徑（`process.resourcesPath`、`userData/.env`）。
- **macOS／Windows 之外的平台未驗證**；Windows 透明視窗在部分驅動下可能有殘影，高刷新率螢幕建議鎖 60fps（本專案預設已鎖）。**這兩項都只在 macOS 上驗過，Windows 分支未在實機確認。**
- 程式**未簽章、未公證**，首次執行要在系統設定裡放行麥克風與螢幕錄製權限。
- 遠端 Hermes 對連線失敗的 MCP 會退避重試（30 秒起），筆電喚醒後本機工具要等一段時間才恢復。
- CI 只跑型別、單元測試與建置；**GUI、真實遠端、模型推論、日文語音聽測都要在本機實測**（見 [`docs/guides/testing.md`](docs/guides/testing.md)）。

## 授權

程式碼：MIT。第三方模型、Live2D 模型與 Cubism Core 各依其原始授權，**不隨本 repo 配發**。
