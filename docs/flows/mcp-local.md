# Local MCP 的請求守門與截圖往返

遠端 Hermes 連進本機 MCP 時的驗證與守門順序，以及 `local_capture_screen` 的跨行程往返。

## C. MCP 請求守門與工具 dispatch

階段：Main Process 的 HTTP server（Node 事件迴圈）；工具的實際副作用在 Main 或 Renderer。

```mermaid
flowchart TD
    Request["遠端 Hermes 的 HTTP 請求"] --> Bind{"MCP_BIND_HOST 是萬位址？"}
    Bind -- "是" --> Refuse["❌ 拒絕啟動（只綁本機 wg IP）"]
    Bind -- "否" --> Auth{"auth.authenticate：IP allowlist＋Bearer"}
    Auth -- "失敗" --> Deny["❌ 401／403，不回細節"]
    Auth -- "通過" --> Route{"server.decideRoute：session 標頭"}
    Route -- "無標頭且非 POST" --> Bad["❌ 400"]
    Route -- "未知 session" --> Gone["❌ 404"]
    Route -- "新 session 但非 initialize" --> Bad
    Route -- "initialize" --> Open["openSession：transport＋McpServer"]
    Route -- "既有 session" --> Handle["transport.handleRequest"]
    Open --> Handle
    Handle --> Guard{"守門：checkAppAllowlist／resolveWithin"}
    Guard -- "拒絕" --> IsError["⚠️ isError 結果，連線不斷"]
    Guard -- "通過" --> Confirm{"是 local_capture_screen？"}
    Confirm -- "是" --> Gate["approval.confirm：DEFAULT_APPROVAL_TIMEOUT_MS（120000）"]
    Gate -- "拒絕或逾時" --> IsError
    Gate -- "同意" --> Adapters["adapters：electron 副作用"]
    Confirm -- "否" --> Adapters
    Adapters --> Ok["✅ 工具結果回遠端"]
```

- 驗證順序是**先 auth 再路由**：沒通過 Bearer／IP 的請求連路徑都不看，減少探測面。
- 只有 `local_capture_screen` 需要確認（`tools.ts` 的 `approval.confirm`）；其餘工具靠 allowlist 與 path 守門。
- 確認氣泡在 `renderer/src/approval.ts`，停留時間和 Main 的逾時同為 `APPROVAL_TIMEOUT_MS`（2 分鐘）；遠端範本的工具呼叫 `timeout` 要比它長（150 秒）。
- 任何 adapter 拋錯都包成 `isError` 結果回遠端，**不讓 MCP 連線掛掉**（`tools.ts` 的 handler 外層 try/catch）。
- POST body 上限 `MAX_BODY_BYTES`（1 MiB）；超過回 413。
- 只接受 `MCP_ENDPOINT_PATH`（`/mcp`），其他路徑一律 404。
- `stop()` 會先 `approval.cancelAll()` 再關 transport，避免確認請求永遠等下去。

## D. 截圖往返（local_capture_screen）

階段：Main 發請求後等 Renderer 回答（跨行程）；Renderer 那邊是 DOM 與影片解碼。

```mermaid
flowchart TD
    Tool["local_capture_screen（已確認）"] --> Bridge["capture.createCaptureBridge：requestPng"]
    Bridge --> Send["hub.send：app:capture"]
    Send --> Renderer["screenshot.installScreenCapture"]
    Renderer --> Media["navigator.mediaDevices.getDisplayMedia"]
    Media --> Frame{"FRAME_TIMEOUT_MS 內有第一幀？"}
    Frame -- "否" --> Fail["❌ CaptureResult.error"]
    Frame -- "是" --> Png["canvas 畫成 PNG ArrayBuffer"]
    Png --> Reply["ipcRenderer.invoke：app:capture-result"]
    Fail --> Reply
    Reply --> Pending{"requestId 還在等？"}
    Pending -- "否（已逾時）" --> Drop["⏭️ 丟棄遲到的結果"]
    Pending -- "是" --> ErrorCheck{"error 是 null？"}
    ErrorCheck -- "是" --> Ok["✅ base64 PNG 回遠端"]
    ErrorCheck -- "否" --> Err["❌ 工具收到 Renderer 的錯誤訊息"]
```

- **為什麼要繞 Renderer**：Electron 45 的 `desktopCapturer` 只剩 `getSources()`，`capture()` 已被移除，Main 沒有直接截圖的 API；官方路徑是網頁的 `getDisplayMedia()`。
- 來源由 `capture.enableDisplayMediaAutoGrant` 自動核准（拿第一塊螢幕、不要音訊），畫面上不跳選擇器；深層同意由 C 節的確認氣泡負責。
- 兩個逾時各自獨立：`CAPTURE_TIMEOUT_MS`（10 秒，Main 等 Renderer）與 `FRAME_TIMEOUT_MS`（3 秒，Renderer 等第一幀）。
- `requestId` 用 UUID，逾時後才到的回答會被丟棄（`capture.ts` 的 `resolve()` 回 false），不會讓 promise 有第二個結果。
- **已知風險**：Chromium 的 `getDisplayMedia` 在某些情況下要求 user gesture，而 MCP 觸發時沒有。能不能用要等 R9 實測；失敗時工具收到的是 Renderer 回來的錯誤訊息，不會讓程式掛掉。