# 0006 模型與授權資產不進版控

- 狀態：採用
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-hermes-live2d-electron.md) §4、V6；使用者 2026-12-17 的決定

## 背景

- repo 是公開的；Cubism Core 是專有授權，Live2D 角色模型、ASR／VAD 模型都不能散布。

## 決定

1. `.env`、`models/`、`vendor/cubism/`、Live2D 模型、過場音一律 gitignore；資產用 `scripts/fetch-assets` 下載或本機產生。
2. Renderer 經 Main 註冊的 `asset://` 協定讀本機檔案，只開放 `vendor/`、`models/`、`assets/`。
3. 檢查指令：`git ls-files | grep -E '^\.env$|cubism|\.onnx$|\.moc3$|models/live2d'` 不得有輸出。

## 後果

- 上面的檢查是人工指令，CI 沒有自動跑。
- `Luigi/x-asr-zh-tw-en-streaming-ft75m` 的授權尚未確認。
