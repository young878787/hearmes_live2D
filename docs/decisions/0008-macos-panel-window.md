# 0008 macOS 寵物視窗建成 panel

- 狀態：採用
- 日期：2026-12-18
- 來源：[計畫書](../plans/completed/2026-12-17-follow-current-space.md) §3、§7；使用者 2026-12-17 確認情境、2026-12-18 指示結案

## 背景

使用者回報：開著角色、三指滑動切到全螢幕 App 那一頁，角色沒有跟過來。視窗已設 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` 與 `screen-saver` 層級，`isVisibleOnAllWorkspaces()` 也回 `true`，但實測（Electron 45.8.1）切到 Orca 全螢幕空間時，`CGWindowListCopyWindowInfo(OnScreenOnly)` 列不出角色視窗；加上 `type: 'panel'` 後來回兩輪都在場、位置不變。

## 決定

1. **macOS 建視窗時加 `type: 'panel'`**，保留既有的 `visibleOnAllWorkspaces` 與 `screen-saver` 層級；其他平台不加。
2. **不採**「監聽空間切換再搬視窗」（Electron 沒有對應事件，要輪詢或原生模組，會閃）與「原生 addon 改 `collectionBehavior`」（多建置鏈與 dependency）。

## 後果

- panel 是不搶焦點的視窗：點角色不會把 App 拉到前景，鍵盤焦點要點到輸入框才會過來。
- vitest 沒有 BrowserWindow，這條沒有自動化回歸測試，只靠實機在場檢查（見 `docs/guides/pitfalls.md` 第 12 條）。
- 輸入框（含注音選字窗）、托盤、幀率在 panel 下的人工驗收結案時未逐項回報；多螢幕、Windows、打包後的 `.app` 未驗。
