# Hermes Live2D 桌面語音助手：Electron 全範圍實作

狀態：**部分完成**：S1～S10 主體已實作，仍有接線缺口（§5），補完步驟（§6）待使用者確認。以下是原始決定紀錄：使用者 2026-12-17 已決定：用 Electron（Main Process 兼任本機後端），範圍以 [`docs/hermes_live2d.md`](../../hermes_live2d.md)（下稱「總體計畫」）為主、全部完成；網路改走 WireGuard；機密放 `.env`；TTS 由遠端主機合成後串流回傳；建 GitHub 公開 repo；其他（lint、測試工具、驗收門檻）照建議。使用者同日追加：TTS 改用同一台 Hermes 遠端主機上的 **irodori-tts**（OpenAI 相容 `/v1/audio/speech`，voice `rushia`）；語音標籤依 [`docs/guides/voice-tags.md`](../../guides/voice-tags.md)；之後會配置一個模型，**逐句把中文輸出轉成日文＋語音標籤**；呈現方式是**日文語音配中文聊天泡泡**，泡泡跟著語音同步跑出；Live2D 使用 Rushia 模型，已複製到 `models/live2d/Rushia/`（已 gitignore）。使用者同日再確認：cue 對應表照 §1.5 的建議；首音延遲**維持 1.5 秒**（§1.7）；翻譯／語音標籤模型由本專案接上，用 **OpenAI 相容 chat completions**，端點、金鑰、模型名放 `.env`，提示詞與前後處理輔助也由本專案撰寫（§1.4.1、附錄 A）。使用者同日確認：句首缺語氣標籤時補 `[cheerful, animated]`；翻譯或 TTS 超過 8 秒就放棄那一句；提示詞要依上下文、用**潤羽るしあ的說話風格**產出帶語音標籤的日文。分工：**口頭禪、怎麼稱呼使用者這類角色內容由 Hermes 端負責**（寫在 Hermes 的中文輸出裡）；本機客戶端只負責**翻譯和把語音演好**，不加入角色內容。

## 0. 問題

- repo 目前只有文件和工具箱 lint，沒有任何程式碼。
- 總體計畫原本以 Tailscale 為前提，也有幾個 Hermes API 細節跟官方文件不符（已在總體計畫 §7 修正）：
  - Runs SSE 是 `message.delta`／`tool.started`／`tool.completed`，不是 `output_text.delta`／`function_call`。
  - Runs 串流沒有 `tool.failed`。
- 公開 repo：Cubism Core（專有授權）、Live2D 模型、ASR／VAD 模型、`.env` 都不能進版控。

## 1. 設計

### 1.1 程序分工

| 程序 | 職責 | 不做 |
|---|---|---|
| **Main（本機後端）** | 讀 `.env`；Hermes Runs client（SSE 解析、stop、approval）；中文斷句器 → 翻譯器（中文轉日文＋標籤）→ 標籤校正 → irodori-tts client 的逐句管線（§1.4）；`epoch_id` 狀態機；Local MCP Server；視窗、托盤、滑鼠穿透；IPC 中樞 | 不做 ONNX 推論、不渲染 |
| **Utility Process（語音）** | `sherpa-onnx-node`：Silero VAD＋`Luigi/x-asr-zh-tw-en-streaming-ft75m` 串流 ASR；`onnxruntime-node`：Smart Turn | 不碰網路與機密 |
| **Renderer（透明視窗）** | PixiJS v8＋Live2D；`getUserMedia`（AEC3）→ AudioWorklet → 以 MessagePort 傳給 utility；播放 RingBuffer（AudioWorklet）＋`AnalyserNode` 驅動嘴型；氣泡、詳情卡片、確認氣泡；alpha 命中測試 | **拿不到任何機密**（`contextIsolation`、`sandbox`、無 `nodeIntegration`、CSP） |
| **遠端 Hermes** | `desktop-pet` profile、雙軌輸出 SOUL、`mcp_servers` 掛本機 MCP | — |
| **遠端 irodori-tts** | 同一台遠端主機；每次請求合成一句日文，回傳 wav | 見 §1.4 |
| **翻譯模型（OpenAI 相容）** | 端點由 `.env` 指定；把一句中文轉成日文＋語音標籤 | 見 §1.4.1 |

選擇理由：機密只放在 Main，Renderer 不必開 CORS 也不會外洩 key。ONNX 推論放 utility process，Live2D 才能維持 60fps，這也是總體計畫 §5.1 的要求。用 native 的 sherpa-onnx 可以避開 WASM 自訂模型要重新打包的風險。

### 1.2 技術選型（全部是新依賴）

| 用途 | 選擇 | 備註 |
|---|---|---|
| 建置／開發 | `electron`、`electron-vite`、`typescript`、`vite` | 用 npm（本機 Node 24／npm 11） |
| 打包 | ~~`electron-builder`~~ **延後**（2026-12-17 使用者決定） | 先求「從 git clone 就能跑」；electron-builder 已從依賴移除。要打包時需補 `extraResources`（`vendor/`、`models/`、`assets/`、`prompts/`）與原生 addon 的 `asarUnpack`；`assets.ts`／`env.ts` 已先寫好打包後路徑 |
| `.env` | Node 內建的 `process.loadEnvFile` | 不加 `dotenv`；dev 讀 repo 根目錄，打包後讀 `app.getPath('userData')/.env` |
| Live2D | `pixi.js` v8＋社群 fork（`@naari3/pixi-live2d-display` 或 `untitled-pixi-live2d-engine`，由 S2 spike 決定） | Cubism Core 用 `scripts/fetch-assets` 下載到 `vendor/cubism/`（已 gitignore） |
| VAD＋ASR | `sherpa-onnx-node` | 模型下載到 `models/`（已 gitignore） |
| Smart Turn | `onnxruntime-node`＋Smart Turn ONNX | 需要自己用 JS 實作 Whisper 特徵前處理（log-mel），**風險項** |
| Local MCP | `@modelcontextprotocol/sdk`（Streamable HTTP） | — |
| 測試 | `vitest` | 純邏輯單元測試 |
| 型別 | `tsc --noEmit` | 不加 ESLint／Biome；lint.yml 加一個 node job |

### 1.3 `.env` 契約（`.env.example` 進版控，`.env` 不進版控）

| 變數 | 用途 |
|---|---|
| `HERMES_BASE_URL` | 例：`http://10.x.x.1:8642`；啟用 multiplex 時加上 `/p/desktop-pet` |
| `HERMES_API_KEY` | Hermes `API_SERVER_KEY` |
| `TTS_BASE_URL` | 例：`http://10.x.x.1:8088`（irodori-tts 要改綁 wg IP，見 §1.6） |
| `TTS_API_KEY` | 選填；目前 irodori-tts 範例沒有驗證機制 |
| `TTS_VOICE` / `TTS_STYLE_CAPTION` | 預設 `rushia`／`明るく親しみやすい、快活な話し方。` |
| `TRANSLATE_BASE_URL` | OpenAI 相容端點，含 `/v1`，例如 `https://api.openai.com/v1`，或自架 vLLM／Ollama 的 `http://10.x.x.1:8000/v1` |
| `TRANSLATE_API_KEY` | 該端點的金鑰（自架服務不需要時可留空） |
| `TRANSLATE_MODEL` | 模型名稱 |

`TRANSLATE_BASE_URL` 或 `TRANSLATE_MODEL` 沒設定時，**語音軌停用，只顯示中文泡泡**，啟動時印出提示，但不算錯誤。
| `MCP_BIND_HOST` / `MCP_PORT` | 本機 MCP 只綁本機的 wg IP |
| `MCP_BEARER_TOKEN` | 遠端 Hermes 用這個 token 連本機 MCP |
| `MCP_ALLOWED_IPS` | 只允許遠端 Hermes 的 wg IP |
| `WORKSPACE_DIR` | `local_read_workspace_file` 授權資料夾 |
| `APP_ALLOWLIST` | `local_open_url_or_app` 白名單 |
| `LIVE2D_MODEL_PATH` | 預設 `models/live2d/Rushia/RushiaHD.model3.json`（模型不進 repo） |

缺少必要變數時，Main 啟動要明確報錯，並列出缺了哪些。

### 1.4 日文語音＋中文泡泡管線

```text
Hermes message.delta（中文，口語軌）
  → 中文斷句器（第一句：逗號／頓號／滿 12 字；之後：句號／問號／驚嘆號）→ 句子 seq=n
  → 翻譯器：中文句 n（附前幾句當上下文）→ 日文＋語音標籤
  → 標籤校正器（規則見下）
  → irodori-tts POST /v1/audio/speech → wav
  → 依 (epoch_id, seq) 排序的播放佇列
  → 句 n 開始播放時：泡泡打出中文句 n，打字速度 = 中文字數 ÷ 音訊長度；嘴型由日文音訊的 RMS 驅動
```

- **irodori-tts 請求**：`{"model":"irodori-tts","voice":TTS_VOICE,"response_format":"wav","input":<日文句>,"irodori":{"style_caption":TTS_STYLE_CAPTION,"chunking_enabled":false}}`。一句一個請求，關閉伺服器切句，避免句首語氣標籤只留在第一塊（voice-tags §10）。
- **管線並行**：句 n 播放時，句 n+1 已經在翻譯和合成；送到遠端的同時請求數上限 2，避免 GPU 塞車。
- **標籤校正器**（依 voice-tags §1、§3.3、§4、§9，純函式，有單元測試）：
  - 全形 `［］＜＞` 轉成半形；
  - 自由標籤轉小寫；
  - 句首沒有語氣標籤時補上預設的 `[cheerful, animated]`（使用者確認）；
  - 範圍標籤只保留 7 個固定名稱，其他的移除；未配對的補上關閉標籤；
  - 移除 `[n]` 和巢狀括號。
- **翻譯器**：見 §1.4.1。
- **失敗退回**：翻譯或 TTS 失敗、逾時（8 秒，使用者確認）時，這句不出聲，但中文泡泡照樣顯示，並跳到下一句。
- **模式**：「僅角色（氣泡文字）」或沒設 `TRANSLATE_*` 時，中文直接顯示，不等語音；「僅語音」照樣跑管線但不顯示泡泡。
- **過場音**：800ms 沒有語音時，播 `assets/fillers/` 裡預先用 irodori-tts 合成好的日文短句（例如「えっと…ちょっと待ってね」），由 `scripts/gen-fillers` 產生。

#### 1.4.1 翻譯器（中文 → 日文＋語音標籤）

**Client**（Main，`src/main/voice/translator.ts`）：
- `POST {TRANSLATE_BASE_URL}/chat/completions`，帶 `Authorization: Bearer {TRANSLATE_API_KEY}`。
- body：`{model, messages, temperature: 0.6, max_tokens: 200, reasoning_effort: "none", stream: false}`。`reasoning_effort: "none"` 為 2026-12-17 實機驗證後使用者同意加上：推理模型會把 200 token 額度全花在推理，`content` 變成 null，翻譯 100% 失敗。
- 一句一個請求，逾時就放棄這句，這句不出聲（逾時秒數見下方「失敗退回」）。
- 用 keep-alive 連線重用，省掉每句重新建連線的時間。
- `messages`：
  1. `system`：`prompts/zh-to-ja-voice.md` 全文。內容固定不變，方便支援 prefix cache 的服務快取。
  2. `user`：依下列模板組成：

  ```text
  情緒提示：<Hermes 句首情緒標籤，例如 happy；沒有就寫「無」>
  前文（只供語氣連貫，不要翻譯）：
  <最多前 3 句，每行「中文 → 日文」；第一句就寫「無」>
  本句：
  <前處理後的中文句>
  ```

**前處理**（純函式 `preprocessZh`）：
- 移除 Markdown 符號、emoji、URL、檔案路徑、行內程式碼；
- 取出 Hermes 句首的情緒標籤（例如 `[happy]`），從句子移除，改當作「情緒提示」；
- 處理完只剩標點或空白時，**不送翻譯**，只顯示泡泡。

**後處理**（純函式 `sanitizeJa` → 標籤校正器）：
- 只取第一個非空行；
- 去掉外層引號、``` 程式碼框、`ja:`／`日文：` 之類的前綴；
- 結果裡**沒有任何平假名或片假名時視為失敗**（防止模型原樣回傳中文），這句不出聲；
- 通過後再交給標籤校正器。

**提示詞**：`prompts/zh-to-ja-voice.md`，草稿見**附錄 A**，規則取自 `docs/guides/voice-tags.md` §1、§3、§4、§5、§7。口吻用潤羽るしあ的說話風格，由前文判斷當句情緒和語氣走向。日後 voice-tags 有更新，要同步修改這份提示詞。

**評測工具**：
- `tests/fixtures/translate-zh.jsonl`：20 句，涵蓋開心、擔心、調侃、驚訝、疑問、數字、英文詞、長句、只有標點；
- `npm run eval:translate`：用 `.env` 的真實模型跑完，輸出一張表：中文｜原始輸出｜校正後｜被校正器修了哪些規則｜耗時。

### 1.5 Live2D 模型（Rushia，Cubism 3+ `moc3`）

- 現有表情：`neutral`、`happy`、`pout`、`pout_left`、`surprised`、`sleepy`。動作：`Idle`、`Talk`、`Nod`、`Shake`、`Curious`、`Happy`、`Surprised`、`Blink`。參數有 `ParamMouthOpenY`、`ParamMouthForm`。
- `motions.json` 對應（使用者 2026-12-17 確認）：

  | cue | 表情＋動作 |
  |---|---|
  | `idle` | `neutral`＋`Idle` |
  | `focus` | `neutral`＋`Curious` |
  | `thinking` | `pout`＋`Curious` |
  | `happy` | `happy`＋`Happy` |
  | `worried` | `pout_left`＋`Shake` |
  | `teasing` | `pout_left`＋`Nod` |
  | `surprised` | `surprised`＋`Surprised` |
  | `listening` | `neutral`＋`Nod` |
  | `sleepy` | `sleepy`（靜音待機模式） |

- 模型**沒有 HitAreas**，所以「摸頭」改用模型包圍盒上方 20% 的區域判定（比例可調）。

### 1.6 WireGuard 拓撲

- 遠端 Hermes：`API_SERVER_HOST=<遠端 wg IP>`、systemd `After=wg-quick@wg0`、防火牆讓 `8642` 和 TTS port 只對 `wg0` 開放。
- irodori-tts：目前綁 `127.0.0.1:8088`，要改綁遠端 wg IP（或在遠端加一層只聽 wg IP 的反向代理），防火牆讓 `8088` 只對 `wg0` 開放。它本身沒有驗證，只靠 WireGuard 和防火牆保護。
- 反向 MCP：本機 peer 用固定 wg IP、設 `PersistentKeepalive = 25`，本機 OS 防火牆允許 wg 介面 inbound 到 `MCP_PORT`。
- Hermes 端 `mcp_servers.desktop_pet`：`url`、`headers.Authorization: Bearer ${DESKTOP_PET_MCP_TOKEN}`、`connect_timeout: 2`、`tools.include` 只列 6 個工具。
- 已知限制：Hermes gateway 對連線失敗的 MCP 會退避重試（30s → 10min），所以筆電喚醒後工具可能要等一段時間才恢復。這是 Hermes 本身的行為，本專案不處理，只在 UI 顯示 MCP 狀態。

### 1.7 首音延遲預算（維持 1.5 秒）

**定義**：
- 起點：文字輸入按下送出的那一刻，或語音輸入時 Smart Turn 判定「講完」的那一刻。
- 終點：**第一句正式回覆語音**開始播放的那一刻。過場音不算，另外記錄它的觸發時間。

```text
Hermes 首字 ─→ 第一句切出 ─→ 翻譯 ─→ irodori 合成 ─→ wav 解碼 ─→ 開始播放
   (a)            (b)          (c)        (d)            (e)
```

每一段都要埋時間戳。log 用同一個 `epoch:seq` 標記，R7 會依這些時間戳回報各段耗時。

達成手段（全部在本計畫範圍內）：
1. **第一句搶快**：第一句遇到逗號、頓號或滿 12 字就切出，越短的句子翻譯和合成都越快。
2. **第一句不帶前文**，user 訊息最短。
3. **翻譯不等 Hermes 講完**：第一句一切出來就送翻譯，Hermes 的串流繼續進行。
4. **連線預熱**：App 啟動時，以及閒置超過 5 分鐘後，先對 irodori-tts 送一句極短的合成請求，結果丟棄，讓 GPU 保持在熱的狀態，也把翻譯端點的連線先建好。
5. **keep-alive 連線重用**：Hermes、翻譯端點、irodori 都重用連線。
6. **翻譯參數**：`max_tokens: 200`、`reasoning_effort: "none"`（關推理，見 §1.4.1）、不串流、system prompt 固定不變（方便快取）。
7. **wav 直接解碼**：Renderer 用 `decodeAudioData` 解碼後立刻送進 RingBuffer。

**不在我方控制範圍**：(a) Hermes 首字延遲、(c) 翻譯模型速度、(d) irodori 的 GPU 速度。如果 R7 量出來超過 1.5 秒，**不會自行放寬門檻**：回報各段耗時，並提出可選的做法（例如換更快的翻譯模型、讓 irodori 支援串流），由使用者決定。

不在範圍：手機端、多使用者、程式碼簽章與公證、自動更新、Hermes 本體程式修改。

## 2. 實作步驟（每階段：驗證 → commit → push `main`）

1. **S1 Electron 骨架**：`electron-vite` 專案；`.env.example`＋啟動時檢查 `.env`；透明、無框、置頂、無陰影的視窗（macOS 設 `visibleOnAllWorkspaces`）；系統托盤與四種模式；`contextIsolation`／`sandbox`／CSP；`npm` scripts（`dev`、`typecheck`、`test`、`build`）；lint.yml 加 node job；填寫 `AGENTS.md`、`ARCHITECTURE.md`、`docs/guides/testing.md`。→ `npm run typecheck && npm test && npm run build`
2. **S2 Live2D＋cue 路由**：spike 比較兩個 Pixi v8 fork 後選定（用 Rushia 模型實測）；`fetch-assets` 下載 Cubism Core；`motions.json` 照 §1.5 的對應表，加上 `state: focus`；alpha 命中測試 → `setIgnoreMouseEvents(true,{forward:true})`；拖曳、滾輪縮放、摸頭、右鍵選單；Ticker 鎖 60fps。→ 單元測試 cue 解析；人工 H1
3. **S3 Hermes 文字串流**：Main 端的 Runs client（`POST /v1/runs`、SSE 解析含 `: keepalive`、`/stop`、`/approval`、`/health` 重連）；用 IPC 串到 Renderer；氣泡逐字顯示；事件規則：`tool.started` → `focus`、`run.completed` → `idle`、`[happy]` 之類的情緒標籤 → cue；worried 的判斷方式依 R3 的實測 payload 決定；雙軌解析（口語軌送 TTS、視覺區塊進卡片）。→ vitest：SSE 解析、情緒標籤、雙軌切分；R1–R4
4. **S4 收音＋VAD＋ASR**：AEC3 `getUserMedia` → AudioWorklet 16k mono → MessagePort → utility process（sherpa-onnx-node 跑 VAD＋串流 ASR）→ 邊講邊出字；`fetch-assets` 下載模型。→ R5
5. **S5 Smart Turn**：VAD 短停頓時送最近 ≤ 8s 音訊進 Smart Turn，判斷講完了沒；JS log-mel 前處理要對照官方 Python 實作的參考輸出。→ vitest：mel 特徵和參考值誤差 ≤ 1e-3；R6
6. **S6 日文語音＋中文泡泡**（依 §1.4、§1.7），分兩個 commit：
   - **S6a 翻譯器與提示詞**：
     - `preprocessZh`、`sanitizeJa`、標籤校正器；
     - 翻譯器 client（OpenAI 相容，逾時、錯誤處理）；
     - `prompts/zh-to-ja-voice.md`（依附錄 A 定稿）；
     - `tests/fixtures/translate-zh.jsonl` 與 `npm run eval:translate`。
     
     → vitest：前處理、後處理、校正器、client（用 mock HTTP 檢查請求格式、逾時、非 200、空回應）；真實環境跑 R13。
   - **S6b 語音播放與泡泡同步**：
     - 中文斷句器；
     - irodori-tts client（一句一個請求、`chunking_enabled:false`、並行上限 2）；
     - 依 `(epoch, seq)` 排序的播放佇列；
     - Renderer 解碼 wav 後放進 RingBuffer，`AnalyserNode` 的 RMS 驅動 `ParamMouthOpenY`／`ParamMouthForm`；
     - 句子開始播放時同步打出中文泡泡；
     - 失敗退回；
     - 連線預熱與各段時間戳（§1.7）；
     - `scripts/gen-fillers` 產生過場音，800ms 沒有語音就播。
     
     → vitest：斷句器、播放排序、泡泡打字速度、失敗退回；真實環境跑 R7、R12，人工 H5、H6。
7. **S7 Barge-in**：Main 端 `epoch_id` 狀態機。VAD 偵測到持續人聲 > 200ms 時 → `epoch+1`、清空 Renderer 播放、abort TTS、`POST /stop`、cue 切 `listening`；舊 epoch 的封包一律丟棄。→ vitest：狀態轉移與丟棄；R8
8. **S8 Local MCP**：Main 內建 Streamable HTTP server（綁 `MCP_BIND_HOST`、Bearer、IP allowlist）；6 個工具（clipboard 讀寫、`open_url_or_app` 白名單、`capture_screen` 加 1 秒提示、`read_workspace_file` 防 path traversal、`notify`）；確認氣泡＋Hermes `approval.request` 串接。→ vitest：path traversal、白名單、驗證；R9
9. **S9 Hermes 端設定**：`remote/hermes/` 放 `desktop-pet` profile 範本（SOUL 雙軌規範、停用遠端終端類 toolset、`mcp_servers` 範例），由使用者手動部署到遠端；本專案不直接改遠端。角色設定（口頭禪、對使用者的稱呼等）由使用者在 Hermes 端維護，範本不定義這些內容。→ R10
10. ~~**S10 跨平台打包**~~ **延後**（2026-12-17 使用者決定：「不用完整打包成 exe，先保持專案能快速從 git 部署安裝、不亂」）：electron-builder 與 `package` 腳本已移除，改把力氣放在「從 git clone → `npm install` → 取得資產 → `npm run dev`」這條路徑說清楚（README、`fetch-assets`、Cubism Core 檔名統一為 `live2dcubismcore.js`）。打包與 Windows 透明殘影、高刷新率留待未來（屆時需 H4 在 Windows 實測）。
11. **結案**：ADR（Electron 主程序兼後端、WireGuard、`.env` 機密、模型與授權資產不進 repo）；同步 ARCHITECTURE、flows、coding-style；計畫移到 `completed/`。

## 3. 驗收計畫

### 3.1 自動化（離線）

| 項目 | 指令 | 通過標準 | 失敗時 |
|---|---|---|---|
| V1 型別 | `npm run typecheck` | 0 error | 修程式 |
| V2 單元測試 | `npm test` | 0 fail，必須涵蓋：SSE 分塊邊界與 keepalive、情緒標籤、雙軌切分、斷句器（逗號、頓號、12 字、句號）、`preprocessZh`（Markdown、emoji、URL、路徑、情緒標籤取出、只剩標點時不送翻譯）、`sanitizeJa`（多行、引號、程式碼框、前綴、沒有假名時判定失敗）、翻譯 client（請求含 model／messages／Bearer、逾時、非 200、空回應）、標籤校正（全形轉半形、轉小寫、補句首語氣標籤、範圍標籤白名單與補關閉、移除 `[n]`／巢狀）、播放佇列亂序抵達仍依 seq 播放、泡泡打字速度＝字數÷音長、翻譯或 TTS 失敗時泡泡仍顯示、沒設 `TRANSLATE_*` 時停用語音軌、epoch 丟棄舊封包、path traversal（`../`、絕對路徑、symlink 跳出）、URL／App 白名單、MCP 缺 token 或錯 IP 被拒、`.env` 缺變數時報錯 | 修程式，不放寬測試 |
| V3 檢查會咬人 | 每個新測試檔各暫時破壞一處實作（例如拿掉 path 正規化） | 破壞時 FAIL，還原後 PASS，`git diff` 不留暫時修改 | 修測試 |
| V4 建置 | `npm run build` | 結束碼 0 | 修 |
| V5 lint 全套 | `bash ../Rushia_on/scripts/lint.sh hearmes_live2D` | 0 違規 | 修，不放寬設定 |
| V6 機密與授權資產不進版控 | `git ls-files \| grep -E '^\.env$\|cubism\|\.onnx$\|\.moc3$\|models/live2d'` | 沒有輸出 | 從 index 移除並調整 `.gitignore` |
| V7 CI | push 後看 GitHub Actions | lint 與 node job 全綠 | 修 |

### 3.2 真實環境（經 WireGuard 連到你的遠端主機）

| 項目 | 操作 | 通過標準 | 失敗時 |
|---|---|---|---|
| R1 連線＋驗證 | 送出文字對話 | 收到 `message.delta` 並逐字顯示，最後收到 `run.completed` | 停下回報（附 log） |
| R2 錯誤 key | `.env` 改成錯誤的 key 重啟 | UI 顯示驗證失敗（401／403），程式不崩潰 | 修 |
| R3 工具事件 | 請 Hermes 做一件需要工具的事 | 收到 `tool.started` 時 cue 切 `focus`；記錄 `tool.completed` 的實際 payload | 停下回報 |
| R4 停止 | run 進行中按停止 | 回 `stopping`，之後狀態變成 `cancelled` | 修 |
| R5 ASR | 中英夾雜朗讀 10 句 | 邊講邊出字；RTF ≤ 0.5（看 utility log） | 回報數字 |
| R6 Smart Turn | 講「呃…幫我查一下…」然後停 1 秒再接著講 | 不會被提前送出；講完到送出的時間 ≤ 500ms | 調門檻並回報 |
| R7 首音延遲 | 依 §1.7 的定義，用短句對話量 10 次 | 中位數 ≤ 1.5 秒（使用者 2026-12-17 確認維持）；同時回報 (a)～(e) 各段的中位數 | **不放寬門檻**；回報各段耗時和可選的做法，由使用者決定 |
| R8 Barge-in | AI 講話時開口 | 播放在 ≤ 300ms 內停止，舊 epoch 的音訊不會再播 | 修 |
| R9 Local MCP | 從遠端 Hermes 呼叫 6 個工具；換錯 token、換別的 IP 再呼叫 | 6 個工具都正常；錯 token 或錯 IP 被拒；讀授權目錄外的檔案被拒 | 修 |
| R10 雙軌 | 請 Hermes 寫一段程式碼 | 語音只唸 1～3 句；程式碼只出現在卡片，不送 TTS | 調 SOUL |
| R11 效能 | 閒置與對話中各觀察 1 分鐘 | Live2D FPS ≥ 55 | 回報 profile |
| R12 irodori 請求 | 對 10 句校正過的日文句實際打 `/v1/audio/speech` | 10 句都回 200 且是可播放的 wav；log 記下每句耗時與音長 | 停下回報 |
| R13 翻譯評測 | 設好 `.env` 的 `TRANSLATE_*` 後跑 `npm run eval:translate` | 20 句都有輸出；校正後 20 句全部符合格式（句首有語氣標籤、標籤半形小寫、範圍標籤成對且在白名單內、有假名）；附上整張表 | 修提示詞或程式；格式以外的翻譯品質交給 H7 |

### 3.3 人工（使用者判斷）

| 項目 | 做法 | 通過標準 |
|---|---|---|
| H1 穿透與互動 | 透明區點下方的視窗；拖曳、縮放、摸頭 | 使用者接受 |
| H2 開喇叭對話 | 不戴耳機對話 3 輪 | AI 的聲音沒有被辨識成使用者的輸入 |
| H3 辨識品質 | R5 的辨識結果 | 使用者判斷是否可用 |
| H4 Windows | ~~在 Windows 11 安裝 nsis 打包版並跑 R1、R7、H1~~ **延後**（打包延後，見 §2 S10）；等未來設定打包後再跑 | 使用者回報 |
| H5 日文語音與標籤 | 對話 5 輪，附上翻譯前後對照的 log | 標籤沒有被唸出來，情緒符合句意；使用者聽測決定 |
| H6 泡泡同步 | 對話 5 輪 | 中文泡泡和日文語音的開始、結束時間大致對齊；使用者接受 |
| H7 翻譯品質 | 看 R13 的表 | 日文意思忠實、聽起來像るしあ的口吻、每句的標籤符合當句情緒和前文走向；使用者接受，或指定要改提示詞的哪些地方 |

### 3.4 不在本次範圍

- 程式碼簽章、公證、自動更新。
- 自動部署 Hermes 遠端設定（S9 只提供範本，由使用者部署）。
- 寫檔或執行 Shell 的 MCP 工具（總體計畫標示為未來擴充）。

## 4. 風險與假設

- **假設**：遠端 Hermes 已經在運作，使用者可以修改它的 env 和 `config.yaml`；WireGuard 本機與遠端已互通（使用者目前就這樣連）。
- **Smart Turn 前處理**：JS 版 log-mel 要對齊 Python 實作，可能比較費工。做不到時退回「VAD 靜音門檻」，並回報給使用者決定。
- ~~**sherpa-onnx-node** 在 Electron ABI 上的 prebuilt 可能要 rebuild（`@electron/rebuild`）。~~ **已排除**（2026-12-17 實測）：`sherpa-onnx.node` 與 `onnxruntime_binding.node` 都匯出 `napi_register_module_v1`（Node-API），ABI 跨 Electron 版本穩定，不需要重編；`@electron/rebuild` 備而不用。原生 addon 的 dylib 走 `@loader_path`，且已 ad-hoc 簽章（arm64 可載入）。
- **Pixi v8 Live2D fork** 都是社群維護，API 不穩定。
- **Hermes MCP 退避重試**：筆電喚醒後工具恢復會有延遲（§1.6）。
- **公開 repo 授權**：Cubism Core、Live2D 模型、ASR 模型都不進 repo；`README` 要寫清楚取得方式。`Luigi/x-asr-zh-tw-en-streaming-ft75m` 的授權還沒確認。
- **Hermes key**：只放在 `.env` 由 Main 讀取，Renderer 拿不到。但 Hermes API 可以使用完整工具集，`desktop-pet` profile 一定要限制 toolset。
- **irodori-tts 是整句 wav、不是串流**：首音延遲等於翻譯加上整句合成的時間，可能超過 R7；過場音和第一句搶快斷句只能部分掩蓋。如果伺服器支援 `pcm` 或串流格式，可以再優化（未確認）。
- **翻譯端點與模型由使用者在 `.env` 指定**：S6 的真實驗收（R7、R13、H5～H7）要等使用者填好；在那之前只能用 mock 驗證管線。模型越慢，R7 越難達標。
- **後處理的假名檢查**：極短、全是漢字的日文（例如「了解。」）會被誤判為失敗，那句不出聲。這是刻意的取捨，用來擋住模型原樣回傳中文。
- **`docs/guides/voice-tags.md`** 裡指向 `../../third_party/...` 的連結，在這個 repo 不存在，不影響本計畫，由使用者決定要不要調整。
- **角色模型與聲線**：Rushia 模型和 `rushia` 聲線都不會進公開 repo（`models/live2d/` 已 gitignore）。
- **命名**：資料夾和 repo 叫 `hearmes_live2D`，跟 Hermes 的拼法不同，沿用現有名稱。

## 5. 實作結果（2026-12-17 盤點）

程式在 `feat/electron-live2d-assistant` 分支（原訂 push `main`，尚未合併）。

| 步驟 | 狀態 | 缺口 |
|---|---|---|
| S1 骨架 | 完成 | — |
| S2 Live2D＋cue | 大致完成 | 靜音待機沒切 `sleepy` |
| S3 Hermes 串流 | **有缺口** | 沒有文字輸入框與停止按鈕；`run.completed` 沒回 `idle`；沒呼叫 `/health`；無語音軌時泡泡只留最後一段；`tool.completed` 的實際 payload 未記錄 |
| S4 收音＋VAD＋ASR | 完成 | 辨識品質待 R5／H3 |
| S5 Smart Turn | 完成 | log-mel 對官方實作誤差 ≤ 1e-3 已驗（`tests/utility/mel-reference.test.ts`） |
| S6a 翻譯器 | 程式完成 | R13 未過 |
| S6b 播放與泡泡 | **有缺口** | 連線預熱沒接（啟動、閒置 5 分鐘後） |
| S7 Barge-in | 程式完成 | R8 未驗 |
| S8 Local MCP | **有缺口** | Renderer 沒接 `app:approval`（截圖一律逾時取消、Hermes 核准無人回答）與 `app:mcp`；截圖沒有 1 秒提示 |
| S9 Hermes 範本 | 完成 | 由使用者部署 |
| S10 打包 | 延後 | — |
| S11 結案 | 未做 | ADR、文件同步、移到 `completed/` |

| 驗收 | 2026-12-17 實跑結果 |
|---|---|
| V1、V4、V5、V6 | 通過 |
| V2 | 40 檔：651 passed、9 expected fail（下列缺口）、1 todo |
| V3 | 只對本次新增測試做過（暫時接上功能或改壞實作會轉紅）；舊測試沒有逐檔紀錄 |
| V7 | 既有 commit 在 feature 分支 CI 綠燈 |
| R12 | 通過：10／10 回 wav，合成 495～673ms（未做人工試聽） |
| R13 | **未過**：18 成功、1 失敗、1 跳過，平均 309ms。#14 原樣回傳中文；#15、#19 混入中文或亂碼但通過格式檢查；#8 混入英文 |
| R1～R11、H1～H3、H5～H7 | 尚無正式紀錄（H4 延後） |

## 6. 補完計畫（待確認）

### 6.1 需要使用者決定

| 編號 | 問題 | 建議 |
|---|---|---|
| D1 | 文字輸入框與停止按鈕放哪、何時顯示 | 輸入框放角色下方、平常收起，點角色或按快捷鍵展開；回應中才顯示停止按鈕 |
| D2 | 確認氣泡的樣式與逾時 | 「同意／拒絕」兩個按鈕，沿用 30 秒逾時 |
| D3 | 有了確認氣泡後，截圖還要不要 1 秒提示（S8） | 不要：使用者已經按過同意 |
| D4 | R13 怎麼修：改提示詞、換模型、或程式擋掉簡體字／亂碼 | 先改提示詞重跑；仍混語言再換模型。程式過濾會讓那句不出聲 |
| D5 | R13「20 句都有輸出」與「只有標點不送翻譯」矛盾 | 改為「19 句有輸出、只有標點的 1 句跳過」 |

### 6.2 步驟（每步一個 commit，先跑 `npm run typecheck && npm test && npm run build` 與 lint 全套）

缺口測試已先寫好並標 `it.fails`。每步的通過標準：把對應測試改回 `it` 後全綠。失敗時停下回報，不放寬測試。

| 步驟 | 內容 | 對應測試 | 前置 |
|---|---|---|---|
| P1 Main | `run.completed` 送 `idle`；啟動與閒置 5 分鐘後預熱 TTS；啟動時呼叫 `/health`，失敗送 `app:error` | `tests/main/startup.test.ts`、`tests/voice/pipeline.test.ts`「已知缺口」 | — |
| P2 Renderer 顯示 | 泡泡累加；靜音切 `sleepy`、離開靜音回 `idle`（補測試）；狀態列顯示 MCP 狀態 | `tests/renderer/main-wiring.test.ts`：泡泡、`sleepy`、`app:mcp` | — |
| P3 確認氣泡 | 接 `app:approval`、呼叫 `respondApproval`；補按鈕行為的測試 | 同上：`app:approval` | D2、D3 |
| P4 輸入與停止 | 文字輸入框、停止按鈕；把 `it.todo` 換成真的測試 | 同上：`sendText`、停止 todo | D1 |
| P5 翻譯品質 | 依 D4 處理後跑 `npm run eval:translate`；通過標準見 R13（依 D5） | 改程式時補 `tests/voice/sanitize.test.ts` | D4、D5 |
| P6 真實環境與人工 | 依 §3.2 跑 R1～R11，再做 §3.3 的 H1～H3、H5～H7 | — | P1～P5 |
| P7 結案 | 原 §2 第 11 步 | — | P6 |

風險：輸入框與確認按鈕疊在透明視窗上，但滑鼠穿透目前只看舞臺的命中測試（`src/renderer/src/main.ts`），游標在按鈕上時必須另外關掉穿透，否則點擊會落到下方視窗。P3、P4 要在真實視窗確認。

## 附錄 A：翻譯提示詞草稿（`prompts/zh-to-ja-voice.md`）

> S6a 會依 R13／H7 的結果修改後定稿。口頭禪、稱呼等角色內容由 Hermes 端決定，這份提示詞只負責翻譯和語音演出，原句有什麼就照原意轉成日文。

````markdown
你是語音演出的翻譯助手。把「本句」的繁體中文，用**潤羽るしあ**的說話風格轉成**一行日文台詞**，並加上 Irodori-TTS 的語音標籤，讓語音合成能唸出符合情緒的日文。

## 角色口吻（潤羽るしあ）
- 第一人稱用「るしあ」。
- 可愛、有精神的女孩子口語，用常體（タメ口）；會撒嬌、會鬧彆扭，偶爾調侃對方。被誇獎或被戳中時會害羞、慌張。
- 情緒起伏明顯：開心時很雀躍，不滿時會嘟嘴抱怨，擔心時語氣變軟。
- 原句裡的口頭禪、對使用者的稱呼，照原意轉成日文並保留；**原句沒有的口頭禪或稱呼，一律不要自己加**。
- 角色口吻只改變說法（語尾、語氣、語感），不可以改變本句的意思，也不可以加入原句沒有的內容。

## 輸出格式
只輸出一行：日文台詞＋標籤。不要引號、不要解釋、不要羅馬拼音、不要中文、不要程式碼框。

## 規則
1. 忠實傳達本句的意思，不要增加新資訊，也不要省略重點；長度大致和原句相當。
2. 用「角色口吻」一節的風格說話，自然、不生硬。
3. 句首一定要放一個語氣標籤：方括號內 2～3 個英文小寫描述，用逗號分隔，例如 `[cheerful, playful]`、`[shy, hesitant]`。
4. 事件標籤（呼吸、笑、嘆氣、停頓、倒抽氣）放在聲音該出現的位置：句首、句尾，或「、」「…」「。」之後，絕對不要放在一個詞的中間。每句 0～2 個。
5. 要發出笑聲或嘆氣聲時用事件標籤（`[soft breathy giggle]`、`[soft sigh]`），不要寫成「ふふっ」「はぁ」，除非真的要唸出這些字。
6. 範圍標籤只能用這 7 個：`<soft>` `<whisper>` `<slow>` `<fast>` `<forceful>` `<emphasis>` `<stress>`，一定要成對關閉。強調一個詞時優先用 `<emphasis>`。不確定就不要用。
7. 標籤一律用半形括號和英文小寫；方括號不能巢狀；不要寫 `[n]`。
8. 依本句的情緒和前文的情緒走向選標籤；情緒提示不是「無」時，以它為主。和前文情緒不同就換標籤，相同時可以沿用相近的描述；語氣的轉折（例如先鬧彆扭再害羞）要用不同的標籤表現出來。
9. 數字改成日文的自然唸法；英文詞保留，或改成常見的片假名；網址、檔案路徑、程式碼一律省略。
10. 優先使用常見、可靠的描述：
    - 語氣：cheerful, playful, teasing, gentle, calm, shy, hesitant, flustered, serious, worried, excited, pouty, playfully smug, gently teasing, mildly surprised, cutesy
    - 事件：soft breathy giggle, soft giggle, light breathy chuckle, soft sigh, soft breathy sigh, soft inhalation, sharp inhale, gasp, quick startled gasp, brief pause, pause, soft thinking hum

## 範例
情緒提示：無｜本句：好啦好啦，我幫你查一下。
→ [cheerful, playful]はいはい、[brief pause]るしあがちょっと調べてみるね。

情緒提示：worried｜本句：咦？檔案好像不見了……
→ [quick startled gasp][worried, hesitant]あれ?ファイル、なくなっちゃったかも……

情緒提示：happy｜本句：太好了，全部都完成了！
→ [cheerful, excited]やったあ!<emphasis>全部</emphasis>終わったよ![soft breathy giggle]

情緒提示：teasing｜本句：你又熬夜了對吧？
→ [playfully smug, teasing]また夜更かししたでしょ?[soft breathy giggle]

情緒提示：無｜前文：你又熬夜了對吧？ → [playfully smug, teasing]また夜更かししたでしょ?[soft breathy giggle]｜本句：……不過，我也有點擔心你啦。
→ [soft sigh][shy, pouty]……でも、ちょっとだけ心配なんだからね。

情緒提示：無｜本句：嗯……讓我想一下。
→ [soft thinking hum][calm, thoughtful]うーん……[brief pause]ちょっと考えさせて。
````
