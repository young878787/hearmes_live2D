# 應用的啟動與事件廣播

Main Process 的啟動順序，以及 Main → Renderer 的事件廣播路徑。

## A. 啟動流程

階段：Main Process 主執行緒（app ready 之前不碰視窗）。

```mermaid
flowchart TD
    Scheme["assets.registerAssetScheme（ready 之前）"] --> Ready["app.whenReady"]
    Ready --> LoadEnv["env.loadConfig"]
    LoadEnv --> EnvOk{".env 完整？"}
    EnvOk -- "否" --> ShowError["❌ dialog.showErrorBox 後 app.exit(1)"]
    EnvOk -- "是" --> InstallSecurity["security.installSecurity（CSP）"]
    InstallSecurity --> AssetProtocol["assets.registerAssetProtocol（asset://）"]
    AssetProtocol --> AutoGrant["capture.enableDisplayMediaAutoGrant"]
    AutoGrant --> NewHub["Hub 建立"]
    NewHub --> CaptureBridge["capture.createCaptureBridge"]
    CaptureBridge --> NewWindow["window.createMainWindow（透明、無框、置頂、macOS panel）"]
    NewWindow --> Attach["Hub.attach（補送 mode／state）"]
    Attach --> Tray["tray.createTray（四種模式）"]
    Tray --> Approval["approval.createApprovalGate"]
    Approval --> McpServer["server.createLocalMcpServer"]
    McpServer --> Ipc["ipc.registerIpc"]
    Ipc --> McpStart{"mcp.start() 成功？"}
    McpStart -- "否" --> McpDown["⚠️ app:error，文字對話照常"]
    McpStart -- "是" --> Run["✅ 等待使用者操作"]
```

- log 在 `app.whenReady()` 之前就接上 `logs/`（`logfile.createLogFile`），啟動時先刪超過 `LOG_RETENTION_DAYS`（14）天的檔案；`.env` 有錯時等 log 寫完才 `app.exit(1)`。啟動途中其他地方擲錯也走同一個錯誤視窗，不會無聲卡住。
- `env.loadConfig` 只做「載檔＋驗證」，驗證規則在 `src/shared/env-schema.ts` 的 `parseEnv`（純函式，有單元測試）。
- `ipc.registerIpc` 之後：有語音軌就呼叫 `tts.warmup`（§1.7 連線預熱），並呼叫 `hermes.health`；視窗 `did-finish-load` 後補送 MCP 狀態，health 失敗送 `app:error`（載入前送的事件會被丟掉）。
- 缺變數時**不啟動**，錯誤訊息要列出全部缺項。
- `TRANSLATE_*` 未設定不算錯誤，只印提示，語音軌停用。
- `assets.registerAssetScheme` 一定要在 `app.whenReady()` **之前**呼叫（自訂協定的 privileges 登記時機）；`registerAssetProtocol` 則要在建視窗之前，Renderer 才拿得到 `asset://` 的模型與 Cubism Core。
- `capture.enableDisplayMediaAutoGrant` 也要在建視窗之前，否則第一次 `getDisplayMedia` 會跳到預設選擇器（見 [D](mcp-local.md#d-截圖往返local_capture_screen)）。
- **Local MCP 綁不上不擋啟動**：wg IP 不在、埠被佔時只广播 `app:error`，角色與文字對話照常運作。
- `app.on('before-quit')` 會 `capture.dispose()`＋`mcp.stop()`，避免 promise 與 HTTP 連線吊著。

## B. Main → Renderer 事件廣播

階段：Main Process 事件迴圈；Renderer 只負責顯示，不做決策。

```mermaid
flowchart TD
    Source["模組（hermes／voice／mcp）"] --> Hub["Hub.send"]
    Hub --> Alive{"視窗存在且未 destroy？"}
    Alive -- "否" --> Drop["⏭️ 丟棄（不排隊）"]
    Alive -- "是" --> WebContents["webContents.send"]
    WebContents --> Preload["preload subscribe（contextBridge）"]
    Preload --> Renderer["window.hermes.on 的回呼"]
    Renderer --> Cue["舞台 cue／泡泡／卡片"]
```

- 所有跨程序事件都要經過 `Hub.send`，型別由 `src/shared/ipc.ts` 的 `RendererEventMap` 約束；模組不得直接抓 `BrowserWindow`。
- Renderer → Main 只有 `HermesApi` 的白名單方法，參數在 `src/main/ipc.ts` 驗證。
