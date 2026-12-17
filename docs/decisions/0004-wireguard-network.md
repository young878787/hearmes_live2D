# 0004 跨機連線走 WireGuard

- 狀態：採用
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-hermes-live2d-electron.md) §1.6；使用者 2026-12-17 的決定

## 背景

- 總體計畫原本以 Tailscale 為前提；使用者實際用 WireGuard 連遠端主機。
- irodori-tts 本身沒有驗證機制；遠端 Hermes 要反向連回本機 MCP。

## 決定

1. **Hermes、irodori-tts、本機 MCP 只在 WireGuard 介面上開放**，不綁 `0.0.0.0`、不走公網。
2. **本機 MCP 三層守門**：只綁本機 wg IP、Bearer token、IP allowlist。
3. 遠端設定只放範本（`remote/hermes/`），由使用者部署。

## 後果

- irodori-tts 只靠 WireGuard 和遠端防火牆保護。
- 筆電喚醒後 Hermes 對 MCP 退避重試，工具恢復會延遲。
- 結案時本機 `.env` 用的是本機位址，經 WireGuard 的實際連線與遠端呼叫 MCP（R9）尚未驗收。
