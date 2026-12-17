# 0003 Electron 主程序兼任本機後端

- 狀態：採用
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-hermes-live2d-electron.md) §1.1、§1.2；使用者 2026-12-17 的決定

## 背景

- 需要一個本機常駐程式：收音、串接遠端 Hermes、翻譯與 TTS 調度、渲染 Live2D、提供本機 MCP 工具。
- 金鑰不能落到可被網頁內容碰到的地方；ONNX 推論不能拖慢 Live2D 渲染。

## 決定

1. **用 Electron，Main Process 兼任本機後端**，不另起本機服務。
2. **三個程序分工**：Main 讀 `.env`、打所有網路、當 IPC 中樞；utility process 跑 VAD、ASR、Smart Turn；Renderer 只渲染、收音、播放，開 `contextIsolation`、`sandbox`、CSP。
3. **音訊與控制全部經 Main 中繼**：計畫原訂 Renderer 用 `MessagePort` 直送 utility，實作時發現 `MessagePort` 過不了 `contextBridge`。
4. **先不打包成安裝檔**（使用者決定「先保持專案能快速從 git 部署安裝」）。

## 後果

- 守門：`rule:hl2d-renderer-no-main-import`、`rule:hl2d-renderer-no-network`、`rule:hl2d-onnx-only-in-utility`、`rule:hl2d-csp-no-unsafe-eval`。
- 打包、Windows 透明殘影與高刷新率都還沒處理。
