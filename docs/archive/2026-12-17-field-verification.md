# 實機驗證盤點（2026-12-17）

> **已歸檔（2026-12-17）**，以下為處理結果，原文保留不改：
> - §1 的 1～8：保留並 commit；§4 的診斷碼已拆除、筆誤已修。
> - §2.A：採選項 2，翻譯 body 加 `reasoning_effort: "none"`；`eval:translate` 實測 17 成功／2 失敗／1 跳過，平均 241ms（失敗 2 句是模型品質問題，屬 R13／H7）。
> - §2.B：判定為 bug（沒有初始取景），改為載入時等比縮到全身塞進視窗，滾輪倍率乘在其上；不改 `MIN_SCALE`。
> - §2.C：已跑 `gen:fillers`，5 個過場音合成成功（不入版控）。
> - §5.1：**誤報**。建置後的 `index.html` 以 meta 帶 production CSP，多份 CSP 取交集，未打包部署實際生效的仍是嚴格政策，不需修改。

S1～S10 的實作已完成。這份文件把「實機跑出來的事實」與「尚未解的問題」整理成一頁，
作為後續處理的清單。規格仍以 [`docs/plans/completed/2026-12-17-hermes-live2d-electron.md`](../plans/completed/2026-12-17-hermes-live2d-electron.md) 為準。

分支 `feat/electron-live2d-assistant`，HEAD `99c1f34`，**26 個 commit 全部未 push**（基準 `136b2e4`）。

---

## 1. 本輪已修並通過驗證

| # | 問題 | 根因 | 修法 | 驗證方式與結果 |
|---|---|---|---|---|
| 1 | 角色完全不出現 | Cubism Core 是 **6.0.1**，引擎（`untitled-pixi-live2d-engine@1.5.3`）讀 `model.drawables.renderOrders`，6.x 已把它移到 `Model` 上 | 換成官方 **Cubism SDK for Web 5-r.4** 的 core（gitignored，不入版控）；`scripts/fetch-assets.mjs` 的提示補上版本要求與上游 issue 連結 | 重開後 core 版本 `05.01.0000`，`doDrawModel` 的 `TypeError` 消失；CDP 截圖確認角色有算繪像素（不透明像素 78%） |
| 2 | Pixi 建構 renderer 就拋錯 | Pixi v8 `UboSystem._systemCheck()` 用 `new Function()`，CSP 沒有 `unsafe-eval` 就炸 | `src/renderer/live2d/stage.ts` 加 `import 'pixi.js/unsafe-eval'`（掛的是**不用 eval 的 polyfill**，**不放寬 CSP**） | 錯誤消失，模型進到 `doDrawModel` |
| 3 | 模型 json 取不到（「角色載入失敗：Network error.」） | `cspForDev()` 把整條 `connect-src` 換掉，把 `asset:` 弄丟了 | `src/shared/csp.ts` 保留 `asset:` | XHR 載入成功 |
| 4 | console 一直警告 CSP 無效 | `"media-src 'blob:'"` 帶引號的值只能是關鍵字，整條被瀏覽器忽略 | 移除該行（我們沒有從 URL 載媒體的路徑） | 警告消失 |
| 5 | **收音失敗**：worklet 載不進去 | CSP `script-src` 沒有 `blob:`，AudioWorklet 的 Blob URL 被擋 | `script-src` 加 `blob:`，並新增 [`tests/shared/csp.test.ts`](../../tests/shared/csp.test.ts)（7 個案例） | 重開後無 CSP 違規，麥克風可用 |
| 6 | **講一句話整個語音引擎當掉** | `sherpa-onnx-node` 的 `vad.front()` 預設 `enableExternalBuffer = true`，需要建立時掛 external buffer helper；我們沒掛 → native 拋「External buffers are not allowed」→ utility process 退出（code 1） | [`src/utility/vad.ts`](../../src/utility/vad.ts) 改成 `front(false)`；[`tests/utility/vad.test.ts`](../../tests/utility/vad.test.ts) 補 2 個案例 | run4 全程 0 次 crash（先前每次都在第一句話後當掉） |
| 7 | **第二句話開始就再也聽不到字** | `AsrSession.finish()` 把 `finalizing` 設為 `true` 後**從不復位**，之後 `push()` 全部被吞、`decode()` 永遠回 `null` | [`src/utility/asr.ts`](../../src/utility/asr.ts) 收尾後復位；新增 [`tests/utility/asr.test.ts`](../../tests/utility/asr.test.ts)（4 個案例） | 連續三輪分別得到 42／19／9 字元；把修正拆掉跑測試會紅（確認是有效的迴歸測試） |
| 8 | 麥克風被 macOS 擋（`NotAllowedError`） | dev 用的 Electron 是 adhoc 簽章、無 Team ID，TCC 認 cdhash | 使用者到「系統設置→隱私權與安全性→麥克風」核准 | 收音正常；喇叭播放的參考音訊進 utility 時 RMS 0.17（與參考 wav 的 0.169 一致） |

**已確認通的環節**：VAD 斷句 → Smart Turn 輪次結算 → ASR 出字 → `POST /v1/runs`（202）→ `run 完成`（有 runId）。

---

## 2. 阻塞：需要你決定

### A. 翻譯 100% 失敗（最優先）

現象：每句都 `翻譯失敗，這句只顯示泡泡 {"message":"翻譯回應沒有內容"}`。

根因：**BIRC-LLM 是推理模型**，`max_tokens: 200` 的額度被 `reasoning_content` 吃光，
`choices[0].message.content` 變成 `null`。實測（同一份 `prompts/zh-to-ja-voice.md`）：

| 設定 | finish_reason | content | completion_tokens | 耗時 |
|---|---|---|---|---|
| `max_tokens: 200`（現行） | `length` | **`null`** | 200 | 1.7s |
| `max_tokens: 200` + `chat_template_kwargs: {enable_thinking: false}` | `stop` | 正常日文 | 52 | 0.5s |
| `max_tokens: 200` + `reasoning_effort: "none"` | `stop` | 正常日文 | 27 | 0.1s |
| `max_tokens: 1024` | `stop` | 正常日文 | 503 | 0.1～4s |

**這動到計畫 §1.7 手段 6「翻譯參數：`max_tokens: 200`、不串流」**，所以停下來問你。三個選項：

1. **關推理**（`chat_template_kwargs.enable_thinking = false`）：延遲最低、token 最省，但偏離計畫寫的 body 形状，且是 vLLM 專有參數。
2. **`reasoning_effort: "none"`**：OpenAI 相容的標準寫法，效果同 1。
3. **把 `max_tokens` 拉到 1024**：最貼近計畫原意（只改一個數字），但長句會慢到 1.7～4s，**直接衝擊「首音延遲 ≤ 1.5 秒」的目標**。

我的建議是 2（標準、且延遲最好），但這三個都會改到計畫已確認的參數，**等你選**。

### B. Live2D 取景過大

角色算繪出來了，但 `scale = 1` 時只看到裙子上的蝴蝶（整個 960×960 畫面被裙襬填滿）。
[`MIN_SCALE = 0.5`](../../src/renderer/live2d/types.ts) 是滾輪縮放的下限，可能不夠縮小到全身。

計畫沒有定義「預設要看到多大」，這是產品行為，**由你決定**：要自動 fit 到視窗高度嗎？還是改 `MIN_SCALE`？

### C. 過場音缺席

`assets/fillers/` 不存在，log 一直印
`沒有過場音（先跑 npm run gen:fillers）`。TTS 現在可用（`127.0.0.1:18088` 通），
但 `gen:fillers` 會寫資產檔，**要不要現在跑由你決定**。

---

## 3. 尚未驗證的路線

以下都還沒跑過，不能算過：

- **TTS／播放／嘴型／泡泡同步**（S6b）：四輪實測裡**一次都沒走到 TTS**（都卡在翻譯失敗退回泡泡）。
  嘴型常數 `MOUTH_RMS_FLOOR = 0.02`／`MOUTH_RMS_CEILING = 0.18`／gamma 0.7／`form = open × 0.35` 是推估值，
  H5／H6 之後很可能要調。
- **MCP 工具實際呼叫**：只驗到「本機與遠端打 `127.0.0.1:8765/mcp` 都收到我們自己的 401 JSON」，
  也就是傳輸路徑通了；工具本身的呼叫、核准流程、`approval.request` 的 `choices` 實際值都未驗。
- **你自己說話**：目前只用喇叭播放參考音驗證過 ASR，麥克風收音的位準偏低
  （環境音 RMS 0.02～0.03 vs 播放音 0.17），不確定是你說話輕還是距離遠，**尚未確認是否影響辨識品質**。
- **Barge-in 實際行為**：`speech:sustained` 有觸發，但「打斷後舊 epoch 的封包一律丟棄」還沒在真實情境驗過。
- **首音延遲 ≤ 1.5 秒**（R 系列驗收）：沒有 TTS 就量不了。
- **V7 CI**：分支尚未 push，remote 只有 `main`，CI 沒跑過。

---

## 4. 程式碼待清理

- [`src/utility/index.ts`](../../src/utility/index.ts) 裡我加的**暫時診斷碼**（`HERMES_DEBUG_PCM=1` 才作用的
  RMS 探針），查證完要拆掉，不能跟著 commit 進去。
- 本輪所有修正**都還沒 commit**：
  `scripts/fetch-assets.mjs`、`src/shared/csp.ts`、`src/utility/asr.ts`、`src/utility/vad.ts`、
  `src/utility/index.ts`、`tests/utility/vad.test.ts`，外加新檔 `tests/shared/csp.test.ts`、`tests/utility/asr.test.ts`。
- [`src/utility/asr.ts:140`](../../src/utility/asr.ts#L140) 註解裡有個**既有**的筆誤「有new文字」（應為「有新文字」），
  不是本輪改的，順手修掉即可。

---

## 5. 結案前仍掛著的舊問題

這些是先前就提出、還沒處理的：

1. **CSP 判據**：[`src/main/security.ts:10`](../../src/main/security.ts#L10) 用 `app.isPackaged` 選 CSP，
   所以「從 git clone 後 `npm run build && npx electron .`」這種未打包的部署會套到**較寬鬆的 dev CSP**
   （允許 `http://127.0.0.1:*`／`http://localhost:*`），與 S10「確保從 git 部署就緒」有落差。
   建議改用 electron-vite 只在 dev 設的 `process.env['ELECTRON_RENDERER_URL']` 當判據。
2. **S3 待真實 API 驗證**：`tool.completed.error` 是否涵蓋核准被拒、`approval.request` 的 `choices` 實際值、
   多 agent 的 `/p/<profile>/` URL 前綴（路徑目前寫死 `/v1/runs`）、R4 是否需要 `GET /v1/runs/{id}` 輪詢（未實作）。
3. **S5**：「mel 特徵與參考值誤差 ≤ 1e-3」未滿足，目前只有自我一致性檢查。
4. **S2**：是否加 `overrides` 鎖 `pixi.js`／`@pixi/sound`。
5. **S8**：`DEFAULT_APPROVAL_TIMEOUT_MS = 30_000` 是假設值，待確認。
6. 過場音是否需要 `FillerPayload` 加 `epoch`／`seq`（先前已提出、尚未回答）。
7. `sandbox_extension_issue_file failed … Operation not permitted`（macOS sandbox 警告）影響未確認。
8. **結案流程**：填計畫書 §5、寫 ADR、同步 `ARCHITECTURE.md`／`docs/flows/`／`docs/guides/coding-style.md`、
   移到 `docs/plans/completed/` 並更新 `docs/decisions/README.md`。

---

## 6. 本輪實際執行過的驗證

| 項目 | 結果 |
|---|---|
| `npm run typecheck` | 0 error（含本輪新增測試；修掉一處假 recognizer 的型別不符） |
| `npm test` | **36 files／642 tests 全過**（含本輪新增的 13 個案例：CSP 7＋ASR 4＋VAD 2） |
| `npm run build` | 成功 |
| lint 全套 | 0 違規 |
| 簡體字掃描 | 只剩已知誤報（`docs/guides/voice-tags.md` 的日文文本、`敲桌子`） |
| V6 機密不進版控 | `git ls-files` 無輸出 |

**尚未驗證**：GUI 人工驗收（R1～R4、R7、R12、R13、H1～H7）、真實遠端全鏈路、模型推論的品質、人工聽測。