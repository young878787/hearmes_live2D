# 架構

Hermes Live2D 桌面助手：本機 Electron 客戶端 ＋ 遠端 Hermes 大腦 ＋ 遠端 irodori-tts 發聲，全部走 WireGuard 內網。
產品面的完整設計見 [`docs/hermes_live2d.md`](docs/hermes_live2d.md)；實作計畫與驗收見 `docs/plans/completed/2026-12-17-hermes-live2d-electron.md`。

## 效能目標（北極星）

| 目標 | 數值 | 量測方式 |
|---|---|---|
| 首音延遲 | 中位數 ≤ 1.5 秒（文字送出／判定講完 → 第一句正式語音開始播放） | 計畫 §1.7 的 (a)～(e) 時間戳，R7 |
| Live2D 幀率 | ≥ 55 fps（閒置與對話中） | R11 |
| ASR 即時率 | RTF ≤ 0.5 | R5（utility log） |
| 打斷反應 | 辨識出內容到停止播放 ≤ 300ms（合成短詞的首字約 400～700ms，ADR 0010） | R8 |

## 程序分層

| 程序 | 目錄 | 職責 | 禁止 |
|---|---|---|---|
| **Main**（本機後端） | `src/main/` | 讀 `.env`；Hermes Runs client（SSE）；斷句 → 翻譯 → 標籤校正 → TTS 的逐句管線；`epoch` 狀態機；Local MCP Server；視窗、托盤、穿透；IPC 中樞；log 落檔（`logs/`） | 不做 ONNX 推論、不渲染 |
| **Utility**（語音） | `src/utility/` | sherpa-onnx-node 的 Silero VAD＋串流 ASR；onnxruntime-node 的 Smart Turn | 不碰網路與機密；音訊一律經 Main 中繼 |
| **Renderer**（透明視窗） | `src/renderer/` | PixiJS＋Live2D 渲染與嘴型；`getUserMedia`（AEC3）收音；播放與泡泡同步；對話紀錄（只在記憶體）；alpha 命中測試 | 拿不到機密、不打網路（CSP `connect-src 'self' asset:`，`asset:` 是 Main 註冊的本機檔案協定） |
| **共用** | `src/shared/` | 型別、常數、`.env` 契約、IPC 契約、utility 的 MessagePort 契約、CSP、logger | 純資料與純函式，不 import `electron`、不做 IO |

依賴方向只允許：`renderer → shared`、`preload → shared`、`main → shared`、`utility → shared`。**`main` 與 `utility` 不得被 `renderer` import**；`shared` 不得 import 任何程序專屬模組。

## 主要資料流

輸出（Hermes → 嘴巴與泡泡）：

```text
Hermes SSE（中文串流）
  → 雙軌切分（口語軌／視覺卡片）
  → 中文斷句器（第一句搶快，之後依句末標點）
  → 翻譯器（中文句 → 日文＋語音標籤，OpenAI 相容 chat completions）
  → 標籤校正器（全形轉半形、小寫、補句首語氣標籤、範圍標籤白名單）
  → irodori-tts（一句一個請求，chunking 關閉）
  → 依 (epoch, seq) 排序的播放佇列
  → Renderer：wav 解碼 → AudioBufferSourceNode 播放 → RMS 驅動嘴型
              同時以「字數 ÷ 音長」打出中文泡泡
```

任何一段失敗或逾時（8 秒）：這句不出聲，中文泡泡照樣顯示，直接下一句。TTS 逾時一次，這一輪後面的句子就不再合成，下一輪恢復。

輸入（麥克風 → 一整輪文字）：

```text
Renderer：getUserMedia（AEC3）→ AudioWorklet 切 100ms 塊（16k mono float32）
  → IPC（voice:pcm）→ Main 中繼 → utility process
  → Silero VAD 斷句 → 串流 ASR（邊講邊出字）＋ Smart Turn 判定講完沒有
  → 一輪的多句文字串成整輪 → 送進上面的輸出管線
```

音訊與控制**全部經 Main 中繼**，不用 `MessagePort`：MessagePort 過不了 `contextBridge`，
而且 Main 當唯一中繼點時整條路徑都在同一個眼睛底下（見 `src/main/voice/utility-bridge.ts`、
流程圖 `docs/flows/voice-pipeline.md` 的 G 節）。

## 信任邊界

- **機密**：只在 `.env`，只有 Main 讀；Renderer 透過 `contextBridge` 的白名單方法（`src/shared/ipc.ts` 的 `HermesApi`）間接使用。
- **Renderer 輸入**：IPC 參數在 `src/main/ipc.ts` 一律驗證（型別、長度、枚舉）。
- **本機 MCP**：只綁本機 wg IP、Bearer token、IP allowlist；`local_read_workspace_file` 限制在 `WORKSPACE_DIR` 內並防 path traversal。
- **模型與授權資產**：`models/`、`vendor/cubism/` 不進版控，由 `scripts/fetch-assets` 下載。Renderer 透過 Main 註冊的 `asset://` 協定讀取（`src/main/assets.ts`），只有 `vendor/`、`models/`、`assets/` 三個資料夾讀得到，`.env` 與原始碼不在範圍內。

## 關鍵決策

索引見 [`docs/decisions/README.md`](docs/decisions/README.md)：

- [0003](docs/decisions/0003-electron-main-as-backend.md) Electron Main 兼任本機後端
- [0004](docs/decisions/0004-wireguard-network.md) 跨機連線走 WireGuard
- [0005](docs/decisions/0005-secrets-only-in-env.md) 機密只放 `.env`
- [0006](docs/decisions/0006-assets-out-of-repo.md) 模型與授權資產不進版控
- [0007](docs/decisions/0007-japanese-voice-chinese-bubble.md) 日文語音＋中文泡泡管線
- [0008](docs/decisions/0008-macos-panel-window.md) macOS 寵物視窗建成 panel
- [0009](docs/decisions/0009-chat-bubble-and-log.md) 累加泡泡＋收合式紀錄，紀錄不存檔
- [0010](docs/decisions/0010-barge-in-needs-words.md) 打斷要有人聲，而且辨識出語氣詞以外的字
- [0011](docs/decisions/0011-hermes-session-reuse.md) 沿用同一個 Hermes session，閒置 6 小時才換新
- [0012](docs/decisions/0012-concurrency-rules.md) 併發規則與 TTS 逾時後的處理
