# 0007 日文語音配中文泡泡的逐句管線

- 狀態：採用（第 3 條被 [0012](0012-concurrency-rules.md) 修改）
- 日期：2026-12-17
- 來源：[計畫書](../plans/completed/2026-12-17-hermes-live2d-electron.md) §1.4、§1.7；使用者 2026-12-17 的決定

## 背景

- Hermes 輸出中文；使用者要日文語音、中文聊天泡泡。irodori-tts 是整句回 wav，不串流。

## 決定

1. **逐句**：中文斷句 → OpenAI 相容端點翻成日文＋語音標籤 → irodori-tts 合成（`chunking_enabled: false`，同時最多 2 個）→ 依 `(epoch, seq)` 播放，泡泡跟著打出。
2. **翻譯關推理**（`reasoning_effort: "none"`）：推理模型會把 200 token 額度花光，翻譯全部失敗。
3. **翻譯或 TTS 超過 8 秒就放棄那一句**，泡泡照樣顯示。
4. **首音延遲目標維持 1.5 秒**，量不到不放寬，回報各段耗時由使用者決定。
5. **分工**：口頭禪、稱呼等角色內容由 Hermes 端決定；本機只負責翻譯和語音演出。

## 後果

- 守門：`rule:hl2d-translate-body-reasoning-off`、`test:tests/voice/`。
- 結案時首音延遲 R7 未過：主要耗時在 Hermes 首字與等過場音播完。「正式回覆是否打斷過場音」尚未決定。
