# 實作守則

現行規則以此為準（[ADR 0001](../decisions/0001-docs-structure.md)）。理由看各條連到的 ADR。

## 邊界

- 依賴只允許 `renderer／preload／main／utility → shared`；`shared` 只放型別、常數、純函式。（[0003](../decisions/0003-electron-main-as-backend.md)）
- 網路請求只在 Main；Renderer 不 import `electron`、`node:*`、`src/main/**`。
- ONNX 推論只在 utility process。
- 機密只在 `.env`、只有 Main 讀；新增設定要改 `src/shared/env-schema.ts`、`.env.example` 和測試。（[0005](../decisions/0005-secrets-only-in-env.md)）
- IPC 通道集中在 `src/shared/ipc.ts`，Renderer 傳進來的參數在 `src/main/ipc.ts` 驗證。
- `.env`、`models/`、`vendor/cubism/`、Live2D 模型不進版控；動到資產路徑後跑 [0006](../decisions/0006-assets-out-of-repo.md) 的檢查指令。
- 跨機服務只開在 WireGuard 介面。（[0004](../decisions/0004-wireguard-network.md)）

## 語音管線（[0007](../decisions/0007-japanese-voice-chinese-bubble.md)）

- 網路請求一律有逾時，涵蓋到內容讀完；翻譯、TTS 各 8 秒，失敗只少那一句聲音。
- 有一句 TTS 逾時，這一輪後面的句子就不再合成、直接顯示泡泡，下一輪恢復；HTTP 錯誤與打斷不算。（[0012](../decisions/0012-concurrency-rules.md)）
- 舊 `epoch` 的封包一律丟棄。
- 過場音等上一條播完才排下一條。
- 翻譯提示詞在 `prompts/zh-to-ja-voice.md`，依 `voice-tags.md`；改完跑 `npm run eval:translate`。
- 管線數值的正本在 `src/shared/constants.ts`。
- 打斷條件是「VAD 偵測到人聲，且 ASR 有語氣詞以外的字」；整輪只有語氣詞不送 Hermes。語氣詞清單的正本在 `src/shared/spoken-text.ts`。（[0010](../decisions/0010-barge-in-needs-words.md)）
- 每輪都帶同一個 Hermes session id；只在重開 App 或閒置滿 6 小時換新（`src/main/hermes/session.ts`）。（[0011](../decisions/0011-hermes-session-reuse.md)）

## 併發與排程（[0012](../decisions/0012-concurrency-rules.md)）

- 規則、例外登記與依賴切分表在 [`concurrency.md`](concurrency.md)；寫 `async`、佇列、計時器、網路請求前先看。

## Log

- 用 `@shared/log` 的 `createLogger(scope)`；Main 會同時寫進 `logs/<分類>/YYYY-MM-DD.log`（`src/main/logfile.ts`，保留 14 天、不進版控）。scope 是 `voice`／`reply`／`playback` 時進同名資料夾，其他進 `system/`；WARN、ERROR 另外收一份到 `error/`。
- 只記事件、字數、耗時與工具名稱；**不記對話內容、工具參數與金鑰**。

## 介面行為（使用者決定）

- 輸入框常駐；語音辨識結果顯示在框裡，不覆蓋使用者打到一半的字。
- 停止按鈕只在回應中或播放中出現。
- 確認氣泡「同意／拒絕」，2 分鐘沒回答當拒絕。
- 截圖不另做 1 秒提示。
- 泡泡只顯示本輪（使用者的話、逐句累加的回覆、卡片）；歷史看收合式紀錄面板（「紀錄」鈕或 Esc），不做獨立聊天視窗。（[0009](../decisions/0009-chat-bubble-and-log.md)）
- 對話紀錄只在記憶體、不存檔；上限見 `src/renderer/src/transcript.ts` 的 `MAX_TURNS`。

## 常見修改

- 改流程（函式、順序、退回鏈、守門）：同一個 commit 更新 `docs/flows/`。
- 加 cue 或表情：改 `src/renderer/live2d/`，跑 `tests/live2d/`。
- 踩到新雷：記進 `pitfalls.md`，能用語法擋的同時加 `rules/hl2d-*.yml`。

## 不要碰

- `lint-sync.sha256` 列出的檔案由個人工具箱同步，要改就改工具箱。
- 遠端 Hermes 主機：只改 `remote/hermes/` 範本，部署由使用者做。
