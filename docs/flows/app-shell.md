# 應用的啟動與事件廣播

Main Process 的啟動順序，以及 Main → Renderer 的事件廣播路徑。

## A. 啟動流程

階段：Main Process 主執行緒（app ready 之前不碰視窗）。

```mermaid
flowchart TD
    Ready["app.whenReady"] --> LoadEnv["env.loadConfig"]
    LoadEnv --> EnvOk{".env 完整？"}
    EnvOk -- "否" --> ShowError["❌ dialog.showErrorBox 後 app.exit(1)"]
    EnvOk -- "是" --> InstallSecurity["security.installSecurity（CSP）"]
    InstallSecurity --> NewHub["Hub 建立"]
    NewHub --> NewWindow["window.createMainWindow（透明、無框、置頂）"]
    NewWindow --> Attach["Hub.attach（補送 mode／state）"]
    Attach --> Tray["tray.createTray（四種模式）"]
    Tray --> Ipc["ipc.registerIpc"]
    Ipc --> Run["✅ 等待使用者操作"]
```

- `env.loadConfig` 只做「載檔＋驗證」，驗證規則在 `src/shared/env-schema.ts` 的 `parseEnv`（純函式，有單元測試）。
- 缺變數時**不啟動**，錯誤訊息要列出全部缺項。
- `TRANSLATE_*` 未設定不算錯誤，只印提示，語音軌停用。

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
