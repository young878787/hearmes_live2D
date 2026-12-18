# Hermes Live2D 桌面語音助手 — 系統架構與開發計畫書

> **目標**：打造一款在 **Windows 與 macOS** 上極致順暢的透明 Live2D 桌面寵物助手。本機負責低延遲收音、語意輪次判斷、中英串流語音辨識、Live2D 渲染與嘴型同步（Lip-Sync）；遠端由 **Hermes Agent** 作為唯一大腦負責複雜任務與記憶管理，搭配**雲端串流 TTS** 與**初階本機 MCP 工具**實現跨機控制。

---

## 1. 系統總覽與三層拓撲架構

本專案採用「**本機極輕量感官與雙手 ＋ 遠端常駐大腦與雲端發聲**」的分離式架構，所有跨機通訊皆走 **WireGuard 加密內網**（固定 tunnel IP），不對公網暴露任何危險連接埠。

```text
+=======================================================================+
|  本機端：Electron 跨平台桌面助手 (Windows 11 / macOS)                  |
|                                                                       |
|  [Renderer 透明視窗]                [Worker / 獨立原生子進程]          |
|   ├─ Live2D (PixiJS + WebGL)        ├─ Silero VAD (人聲偵測)          |
|   ├─ Vowel / RMS Lip-Sync           ├─ Smart Turn (語意說完偵測)      |
|   ├─ 空白像素滑鼠穿透 & 系統托盤    └─ x-asr-zh-tw-en-streaming-ft75m |
|   ├─ 輕量懸浮對話氣泡 / 詳情卡片       (sherpa-onnx INT8 串流 STT)    |
|   └─ WebAudio (AEC3 + RingBuffer)                                     |
|                                                                       |
|  [本機控制與工具層 (Main Process)]                                     |
|   ├─ Barge-in 打斷狀態機 (epoch_id)                                    |
|   ├─ Local MCP Server (初階工具：剪貼簿、開App、截圖、安全檔案讀寫)    |
|   └─ echan 風格 Cue / State 動作路由器                                 |
+===================================+===================================+
                                    |  WireGuard 加密內網
                (SSE / WS 串流)     |     (MCP HTTP/SSE 反向掛載)
+===================================v===================================+
|  遠端伺服器：Hermes Agent (常駐大腦) + TTS 服務                        |
|                                                                       |
|  [Hermes Gateway :8642 (Runs API)]                                    |
|   ├─ 專屬 Voice Profile (隔離遠端終端，優先路由本機 MCP)               |
|   ├─ 參考 shino369/echan 設計：Hook / Skill 事件驅動與動作指令         |
|   ├─ 雙軌輸出策略：後台執行複雜動作，語音軌強制輸出精簡口語            |
|   └─ 長期記憶 (Memory) / Skills / Cron 排程                            |
|                                                                       |
|  [TTS 引擎 (遠端主機合成，經 WireGuard 串流回傳)]                      |
|   └─ 接收動態斷句文字 → 即時串流回傳 PCM / Opus 音訊 Chunk             |
+=======================================================================+
```

---

## 2. 本機客戶端設計 (Electron：語音管線 + Live2D)

### 2.1 本機收音與辨識管線（零等待、防搶話）

為了在開喇叭（不戴耳機）的情況下依然順暢對話，且避免使用者停頓思考時被 AI 搶答，收音管線分為四個階段：

1. **硬體收音與回音消除 (AEC)**
   * 透過 Electron Renderer 的 `navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`，免費取得 Chromium 內建的 **WebRTC AEC3** 系統級回音消除，防止 Live2D 講話時被自己的麥克風收進去。
   * 透過 `AudioWorklet` 將 16kHz 單聲道 PCM 音訊流低延遲推送至背景 Worker。
2. **即時語音活動偵測 (Silero VAD)**
   * 在獨立執行緒運行 Silero VAD（ONNX），毫秒級判斷「是否有人聲」。
   * **雙重職責**：一是在閒置時觸發開始錄音；二是在 Live2D 講話期間偵測到人聲、而且串流 ASR 辨識出語氣詞以外的字時（[ADR 0010](decisions/0010-barge-in-needs-words.md)），立即觸發 **Barge-in 打斷**。
3. **串流語音轉文字 (`Luigi/x-asr-zh-tw-en-streaming-ft75m`)**
   * 此模型為針對台灣繁體中文與英文夾雜（Code-switching）微調的 **Zipformer Streaming ASR**，提供 `int8.onnx` 權重。
   * 建議透過 `sherpa-onnx`（Node Native Addon 或輕量獨立子進程）在本機 CPU 即時串流解碼，邊講邊出字，使用者話剛說完時辨識結果幾乎同步完成（延遲 `< 100ms`）。
4. **語意輪次結束偵測 (Smart Turn)**
   * 傳統 VAD 只能靠「靜音超過 1.5 秒」判斷說完，常導致使用者講「呃…幫我查一下…」時被提前截斷。
   * 結合 **Smart Turn** 模型（分析語調與語意完整性）：當 Silero VAD 偵測到短暫停頓時，由 Smart Turn 判斷這句話「講完了沒」。若未完則繼續等；若確定講完則**瞬間送出文字給遠端 Hermes**，大幅降低對話僵硬感。

### 2.2 毫秒級打斷狀態機 (Barge-in & `epoch_id`)

為了確保「一開口就立刻閉嘴」，打斷邏輯必須**由本機主導，不等待遠端網路回應**：

* 維護一個單調遞增的對話編號 `epoch_id`。
* **觸發打斷時**：
  1. 本機 `epoch_id += 1`。
  2. 立刻清空 WebAudio 播放佇列（Ring Buffer），Live2D 嘴巴閉合並切換為 `listening` 表情。
  3. 非同步中斷正在下載的雲端 TTS 串流連線，並發送 `POST /v1/runs/{run_id}/stop` 通知遠端 Hermes 停止推論。
  4. 後續任何因網路延遲才抵達的舊 `epoch_id` 文字或音訊封包，本機一律直接丟棄。

### 2.3 Live2D 透明桌面寵物與跨平台最佳化 (Win / macOS)

參考 `shino369/echan` 的桌面寵物互動標準，打造不干擾日常工作的體驗：

* **視窗屬性**：`transparent: true`、`frame: false`、`alwaysOnTop: true`、`hasShadow: false`。
* **智慧滑鼠穿透**：監聽透明視窗內的像素 Alpha 值；當游標停在**空白透明區域**時呼叫 `win.setIgnoreMouseEvents(true, { forward: true })`，讓點擊直接穿透到下方的瀏覽器或程式碼編輯器；游標移到角色身體時才恢復互動（拖曳移動、滾輪縮放、摸頭反應、右鍵選單）。
* **Lip-Sync（嘴型同步）**：將雲端傳回的 TTS 音訊流接入本機 WebAudio `AnalyserNode`，以 60fps 計算即時音量包絡（RMS）與頻譜母音特徵，直接驅動 Live2D 的 `ParamMouthOpenY` 與 `ParamMouthForm`，確保 100% 音畫同步。
* **四種獨立切換模式（參考 echan）**：支援從系統托盤（System Tray / Menu Bar）快速切換「語音＋角色」、「僅角色（氣泡文字）」、「僅語音」、「靜音待機」。

---

## 3. 遠端大腦與雲端 TTS 設計 (Hermes + 參考 `echan`)

### 3.1 借鏡 `shino369/echan` 的事件驅動與雙層控制

`shino369/echan` 的精髓在於「**不讓 LLM 直接寫複雜的動畫腳本，而是提供極簡的 Cue / State 指令與事件 Hook**」：

1. **雙層角色控制協定**：
   * **簡易層（給 LLM 高可靠度呼叫）**：預定義一組語意化動作表（`motions.json`），例如 `cue: thinking`、`cue: happy`、`cue: worried`、`cue: teasing`，以及持續狀態 `state: focus`。
   * **自動事件反應（不佔用 LLM Token）**：本機監聽遠端 Hermes Runs API 的 SSE 事件流（`GET /v1/runs/{run_id}/events`）。當偵測到 `tool.started` 事件時，本機**自動**將 Live2D 切換為 `focus`（專注工作）表情；若工具報錯則切換為 `worried`（擔心）。（Runs 串流沒有 `tool.failed`，報錯判斷依 `tool.completed` 實測 payload 決定。）
2. **「複雜動作在後台，語音輸出極簡化」雙軌策略**：
   * 在遠端 Hermes 的專屬 Voice Profile 中，透過 `instructions` / `SOUL.md` 強制規範輸出格式：
     * **口語軌（Spoken）**：限制在 **1～3 句自然繁體中文口語**，禁止唸出 Markdown 符號、網址、檔案路徑與程式碼，並可在句首附帶輕量情緒標籤（如 `[happy]`）。
     * **視覺軌（Visual Card）**：程式碼、長清單、搜尋結果或複雜報告改以區塊輸出，本機客戶端攔截後**不送 TTS**，僅顯示於 Live2D 旁邊可自動收合的輕量懸浮卡片中。

### 3.2 雲端串流 TTS 管線（壓低首字延遲）

* **禁止整檔下載**：切勿等遠端合成完一整段 `.mp3` 再傳回本機，否則體感延遲會超過 3 秒。
* **動態標點斷句 + Chunked Streaming**：
  1. 遠端（或本機調度層）即時監聽 Hermes Runs SSE 的 `message.delta` 文字串流。
  2. **第一句搶快策略**：遇到第一個逗號、頓號或滿 12 個中文字就立刻切出第一段送入雲端 TTS；後續則依句號、問號、驚嘆號切分。
  3. 雲端 TTS 以 **HTTP Chunked Stream 或 WebSocket Binary Frame** 串流回傳 **24kHz PCM 或 Opus** 音訊塊。
  4. 本機收到第一塊音訊（約 300～600ms 內）即刻塞入 WebAudio Ring Buffer 開始播放並動嘴。
* **本機零延遲過場音**：若遠端呼叫工具或思考超過 `800ms` 仍無語音流抵達，本機直接播放預錄好的短音效／嘆詞（「嗯…等我一下」、「好，我幫你看看」），徹底消除等待焦慮。

---

## 4. 本機初階 MCP 工具集規劃 (Local Hands)

為避免遠端 Hermes 搞混「遠端伺服器」與「你的本機電腦」，需在遠端建立一個獨立的 **Hermes Profile（例如 `desktop-pet`）**，停用遠端本機檔案/終端工具，並透過 WireGuard 反向掛載本機 Electron 內建的 **Local MCP Server**（Hermes `config.yaml` 的 `mcp_servers.<name>.url`）。

### 第一階段（MVP）初階安全工具清單

| 工具名稱 | 功能說明 | 安全控管機制 |
| :--- | :--- | :--- |
| `local_get_clipboard` | 讀取本機目前剪貼簿文字（方便問「幫我翻譯剛複製的內容」） | 唯讀，低風險直接放行 |
| `local_set_clipboard` | 將整理好的文字寫入剪貼簿 | 低風險，完成後跳氣泡提示 |
| `local_open_url_or_app` | 開啟指定網址或白名單內的本機應用程式（如瀏覽器、筆記軟體） | 僅限白名單 App 或 `http(s)://` 協定 |
| `local_capture_screen` | 擷取目前主螢幕畫面供遠端多模態模型視覺分析 | 截圖前跳出 1 秒短提示，支援手動關閉權限 |
| `local_read_workspace_file` | 讀取使用者指定「授權資料夾」內的文字或筆記檔案 | 嚴格限制 Path Traversal，禁止讀取授權目錄外檔案 |
| `local_notify` | 發送 Windows / macOS 原生系統通知 | 低風險直接放行 |

> **權限確認互動**：未來擴充至寫檔或執行 Shell 指令時，Local MCP Server 會先暫停回傳結果，讓 Live2D 跳出「要幫你執行 XX 嗎？」的確認氣泡（支援滑鼠點擊或直接口頭說「好、執行」放行）。

---

## 5. 跨平台 (Windows + macOS) 順暢度與效能避坑清單

1. **避免主執行緒與渲染卡頓**：
   * Silero VAD、Smart Turn 與 `x-asr-zh-tw-en-streaming-ft75m` 的 ONNX 推論**絕對不可**放在 Electron 的 Renderer 或 Main Thread，必須放在獨立的 **Utility Process / Worker Thread** 或背景原生子進程，確保 Live2D 維持穩定 60fps。
2. **Electron 透明視窗跨平台差異**：
   * **macOS**：需開啟 `vibrancy` 關閉設定並正確處理 `visibleOnAllWorkspaces: true`（讓切換桌面空間時寵物跟著走），且需在 `Info.plist` 宣告麥克風與螢幕錄製權限。
   * **Windows 11**：注意 GPU 硬體加速與透明視窗在特定驅動下的殘影問題；若遇到高刷新率螢幕掉幀，將 Live2D 的 PixiJS Ticker 鎖定在 `60fps` 可大幅降低閒置 GPU 佔用。
3. **本機休眠 / 離線容錯**：
   * 當筆電闔蓋休眠導致 Local MCP 斷線時，遠端 Hermes 端需設定極短的 MCP `connect_timeout`（2 秒），避免遠端排程或手機端對話被卡死。注意 Hermes gateway 對連線失敗的 MCP 會退避重試（30 秒起、最長 10 分鐘），喚醒後工具恢復可能延遲。
4. **資安紅線**：
   * 遠端 Hermes 的 `:8642` API Server 務必綁定在 **WireGuard tunnel IP**（`API_SERVER_HOST`，服務需排在 `wg-quick@wg0` 之後啟動）並設定高強度 `API_SERVER_KEY`，防火牆僅對 `wg0` 開放；本機 Local MCP Server 亦須啟用 Bearer Token 驗證，僅接受來自遠端 Hermes WireGuard IP 的連線（本機 peer 需固定 IP 與 `PersistentKeepalive`）。
   * 本機所有機密（Hermes key、TTS key、MCP token）放 `.env`，僅 Main Process 讀取，Renderer 不可取得；`.env` 不進版控，只提交 `.env.example`。

---

## 6. 分階段開發路線圖 (Roadmap)

### Phase 1：透明寵物骨架與文字串流（第 1～2 週）
* 建立 Electron 專案（Windows / macOS 雙平台打包測試），整合 Live2D 模型渲染、透明置頂、空白像素穿透與系統托盤。
* 串接遠端 Hermes `:8642` Runs API（SSE 文字串流）與基本對話氣泡。
* 實作 `echan` 風格的 `cue` 表情切換（`idle` / `focus` / `happy` / `worried`）。

### Phase 2：全雙工語音與雲端 TTS（第 3～4 週）
* 整合 `AudioWorklet (AEC3)` + `Silero VAD` + `x-asr-zh-tw-en-streaming-ft75m`（`sherpa-onnx`）本機串流 STT。
* 加入 `Smart Turn` 語意斷句偵測，調校繁體中文對話停頓手感。
* 串接雲端串流 TTS 與本機 Ring Buffer 播放，接入 `AnalyserNode` 完成即時 Lip-Sync。
* 實作 `epoch_id` 毫秒級 Barge-in 打斷狀態機。

### Phase 3：初階本機 MCP 與雙軌輸出打磨（第 5 週）
* 在 Electron Main Process 內建 Local MCP Server，透過 WireGuard 掛載至遠端 Hermes 專屬 `desktop-pet` Profile。
* 完成 6 個初階本機工具與權限提示氣泡。
* 調校 Hermes System Prompt，落實「後台處理複雜動作、語音軌輸出 1～3 句精簡口語」的最終體驗。

---

## 7. 修訂紀錄

* **2026-12-17**：跨機網路由 Tailscale 改為 WireGuard；TTS 改為遠端主機合成後串流回傳；機密統一放 `.env`；依 Hermes 官方 API 文件修正 Runs SSE 事件名稱（`message.delta`、`tool.started`／`tool.completed`）。實作計畫見 [`docs/plans/completed/2026-12-17-hermes-live2d-electron.md`](plans/completed/2026-12-17-hermes-live2d-electron.md)。
* **2026-12-17（追加）**：TTS 採用同一台遠端主機的 irodori-tts（OpenAI 相容 `/v1/audio/speech`，voice `rushia`，一句一個請求、回傳 wav），取代 §3.2 的通用雲端串流 TTS；口語軌改為「中文 → 翻譯模型逐句轉成日文＋語音標籤（規則見 [`guides/voice-tags.md`](guides/voice-tags.md)）→ 日文語音」，中文聊天泡泡隨語音同步顯示；Live2D 使用 Rushia 模型（本機 `models/live2d/Rushia/`，不進版控）。
