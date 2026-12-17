# 0005 機密只放 `.env`，只有 Main 讀

- 狀態：採用
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-hermes-live2d-electron.md) §1.3；使用者 2026-12-17 的決定

## 背景

- repo 是公開的；Hermes API 可使用完整工具集，金鑰外洩等於遠端主機被操作。

## 決定

1. Hermes key、TTS key、MCP token、翻譯 key **只放 `.env`，只有 Main Process 讀**；版控只提交 `.env.example`。
2. 用 Node 內建 `process.loadEnvFile`，不加 `dotenv`。
3. 缺必要變數時啟動就明確報錯；翻譯端點沒設定不算錯誤，只停用語音軌。

## 後果

- 守門：`rule:hl2d-renderer-no-main-import`、`test:tests/shared/env-schema.test.ts`。
- 遠端 `desktop-pet` profile 一定要限制 toolset；結案前的實測仍看到 Hermes 執行 `skill_view`、`execute_code`，要在遠端確認。
