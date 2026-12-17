# 語音管線：從 Hermes 串流到嘴巴與泡泡

一輪文字訊息怎麼從 Hermes 的中文串流變成「泡泡文字＋日文語音」，以及每句失敗時退回哪裡。

## E. 一輪的語音管線

階段：Main Process 的 Node 事件迴圈（HTTP 串流、翻譯與 TTS 都是非阻塞 IO）；播放與嘴型在 Renderer。

```mermaid
flowchart TD
    Send["ipc：app:send-text"] --> Epoch["EpochGate.beginTurn：epoch 進位"]
    Epoch --> Clear["舊 epoch 作廢：清佇列＋hub.send chat:clear"]
    Clear --> Run["hermes.run：POST /v1/runs ＋ SSE"]
    Run --> Event{"事件型別"}
    Event -- "message.delta／message.interim" --> Split["splitDualTrack：卡片｜口語"]
    Split --> Card["✅ hub.send chat:card"]
    Split --> Voice{"要出聲？模式 full／voice 且 translate 與 tts 都在"}
    Voice -- "否" --> Delta["✅ hub.send chat:delta（中文泡泡）"]
    Voice -- "是" --> Segment["segmenter.push 切句 → processSegment 逐句處理"]
    Event -- "tool.started" --> Focus["✅ hub.send app:cue：focus"]
    Event -- "approval.request" --> Approve["✅ hub.send app:approval"]
    Event -- "run.completed／run.failed" --> State["✅ hub.setRunState"]
    Segment --> Pre{"preprocessZh 後還有字？"}
    Pre -- "否（只剩標點）" --> Bubble["✅ hub.send chat:sentence（wav 為 null）"]
    Pre -- "是" --> Translate["translate.translate：中→日＋標籤"]
    Translate -- "失敗或逾時" --> Fallback["⚠️ wav 為 null、fallback true，泡泡照樣顯示"]
    Translate -- "成功" --> Tts["tts.synthesize：irodori-tts"]
    Tts -- "失敗或逾時" --> Fallback
    Tts -- "成功" --> Queue[("播放佇列：依 seq 放連續前綴")]
    Fallback --> Queue
    Bubble --> Queue
    Queue --> Sentence["✅ hub.send chat:sentence"]
```

- **只有第一句廣播給 Renderer 的 `app:latency`**：R7 量的是首音延遲，其餘句子只記 log。
- 斷句器逐字吃 delta，句末標點（。！？）一定切、停頓標點（，、）只在搶快時切；字數切點**只看切點左邊一字**，避免切斷單字，也保證「逐字餵入＝整段餵入」。
- 翻譯的 user 訊息帶**已翻譯的前文**（§1.4.1），所以後面的句子知道前面講了什麼。
- 卡片（`card:` 圍籬）只進 Renderer，**永不進 TTS**。
- 逾時：翻譯與 TTS 各 `TRANSLATE_TIMEOUT_MS`／`TTS_TIMEOUT_MS`（8 秒），超過就放棄**那一句**，不放棄整輪。

## F. 播放順序與打斷

階段：Main 的佇列純邏輯＋Renderer 的播放（跨行程）。

```mermaid
flowchart TD
    Ready["句子處理完成（seq 已知）"] --> Gate{"epoch 還是目前這輪？"}
    Gate -- "否" --> Drop["⏭️ 丟棄（打斷後遲到的封包）"]
    Gate -- "是" --> Push["queue.push"]
    Push --> Contiguous{"nextSeq 到齊了？"}
    Contiguous -- "否" --> Hold[("扣著等前面的句子")]
    Contiguous -- "是" --> Emit["✅ 依 seq 一次放出"]
    Emit --> Play["Renderer：decodeAudioData＋播放"]
    Play --> Report["ipc：app:playback-started"]
    Report --> Stamp["補 playedMs 並廣播 app:latency"]
    Interrupt["VAD 偵測到持續人聲（S7）"] --> Bump["EpochGate.interrupt：epoch+1"]
    Bump --> StopAll["abort 在途請求＋清佇列＋chat:clear"]
    StopAll --> Cue["✅ hub.send app:cue：listening"]
```

- **為什麼要佇列**：句子是平行處理的，第 n+1 句的合成很可能比第 n 句先完成；直接送會先播後面的句子。
- **每一輪的 seq 都從 0 起算**，所以換 epoch 時起算點直接歸零，不必等第一句抵達才決定。
- 失敗的句子也算「到齊」（送一筆 `wav: null`），佇列不會因為某句失敗而永久卡住。
- 播放順序只由 Main 保證；Renderer 只照抵達順序播、不疊聲。
- 打斷後舊 epoch 的封包**一律丟棄、不補播**（紅線 6）；Renderer 收到 `chat:clear` 就停止播放並把嘴閉起來。
- 過場音：run 進行中且**尚未送出任何句子**時，每 `FILLER_IDLE_MS`（800）播一條 `assets/fillers/*.wav`；送出句子後就停。檔案不存在時靜默跳過（不進版控，要先跑 `npm run gen:fillers`）。
- **尚未接線**：圖中 `EpochGate.interrupt` 的入口是 VAD 持續人聲，但 VAD→打斷的接線屬 S7，目前只有 `pipeline.interrupt()` 這個入口，沒有東西會呼叫它。