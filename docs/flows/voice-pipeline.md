# 語音管線：從 Hermes 串流到嘴巴與泡泡

一輪文字訊息怎麼從 Hermes 的中文串流變成「泡泡文字＋日文語音」，以及每句失敗時退回哪裡。

## E. 一輪的語音管線

階段：Main Process 的 Node 事件迴圈（HTTP 串流、翻譯與 TTS 都是非阻塞 IO）；播放與嘴型在 Renderer。

```mermaid
flowchart TD
    Send["ipc：app:send-text"] --> Epoch["EpochGate.beginTurn：epoch 進位"]
    Epoch --> Clear["舊 epoch 作廢：清佇列＋hub.send chat:clear"]
    Clear --> User["hub.send chat:user（使用者的話）"]
    User --> Run["hermes.run：POST /v1/runs（帶 session_id）＋ SSE"]
    Run --> Event{"事件型別"}
    Event -- "message.delta／message.interim" --> Split["splitDualTrack：卡片｜口語"]
    Split --> Card["✅ hub.send chat:card"]
    Split --> Voice{"要出聲？模式 full／voice 且 translate 與 tts 都在"}
    Voice -- "否" --> Delta["✅ hub.send chat:delta（中文泡泡）"]
    Voice -- "是" --> Segment["segmenter.push 切句 → processSegment 逐句處理"]
    Event -- "tool.started" --> Focus["✅ segmenter.flush ＋ hub.send app:cue：focus"]
    Event -- "approval.request" --> HasId{"有 request_id 或 prompt_id？"}
    HasId -- "否" --> Ignore["⏭️ 記 WARN 後忽略"]
    HasId -- "是" --> Approve["✅ hub.send app:approval"]
    Approve --> Answer["ipc：app:respond-approval → hermes.approve：POST /v1/runs/{id}/approval"]
    Event -- "run.completed／run.failed" --> State["✅ hub.setRunState"]
    Segment --> Pre{"preprocessZh 後還有字，而且這一輪沒有 TTS 逾時？"}
    Pre -- "否（只剩標點）" --> Bubble["✅ hub.send chat:sentence（wav 為 null）"]
    Pre -- "否（已逾時）" --> Fallback
    Pre -- "是" --> Translate["translate.translate：中→日＋標籤"]
    Translate -- "失敗或逾時" --> Fallback["⚠️ wav 為 null、fallback true，泡泡照樣顯示"]
    Translate -- "成功" --> Tts["tts.synthesize：irodori-tts"]
    Tts -- "失敗" --> Fallback
    Tts -- "逾時，這一輪後面的句子也不再合成" --> Fallback
    Tts -- "成功" --> Queue[("播放佇列：依 seq 放連續前綴")]
    Fallback --> Queue
    Bubble --> Queue
    Queue --> Sentence["✅ hub.send chat:sentence"]
```

- **每輪都帶同一個 `session_id`**，閒置滿 `SESSION_IDLE_MS`（6 小時）或重開 App 才換新；決策見 [0011](../decisions/0011-hermes-session-reuse.md)。
- **只有第一句廣播給 Renderer 的 `app:latency`**：R7 量的是首音延遲，其餘句子只記 log。
- 斷句器逐字吃 delta，句末（。！？；～、換行、中文字後的半形 `.!?`）一定切、停頓標點（，、）只在搶快時切；`MAX_SEGMENT_CHARS`（80）字內沒有句末，就切在最近的 `，、`；字數切點**只看切點左邊一字**，避免切斷單字，也保證「逐字餵入＝整段餵入」。
- 翻譯的 user 訊息帶**已翻譯的前文**（§1.4.1），所以後面的句子知道前面講了什麼。
- `tool.started` 時先 `segmenter.flush()`：工具可能跑很久，還沒湊成一句的字先送出去。
- `approval.request` 的 id 在 `/v1/runs` 串流裡叫 `prompt_id`；回答時放進 `request_id`，並原樣帶回 `execution_generation`，少了遠端會拒絕。
- 翻譯回 `finish_reason=length`（輸出撞到 `max_tokens`）記 WARN：那一句後半段不會有聲音。
- 事件串流結束且**每一句都送出後**，才 `hub.send app:cue`：`idle`；太早送會被晚到的情緒 cue 蓋掉。
- 距離上次用到 TTS 超過 `PREWARM_IDLE_MS`（5 分鐘）時，開新一輪會同時呼叫 `tts.warmup`；要排在清掉上一輪（`abortAll`）之後。
- 卡片（`card:` 圍籬）只進 Renderer，**永不進 TTS**。
- 逾時：翻譯與 TTS 各 `TRANSLATE_TIMEOUT_MS`／`TTS_TIMEOUT_MS`（8 秒），超過就放棄**那一句**，不放棄整輪。
- **TTS 逾時一次，這一輪後面的句子就不再合成**（`muteAfterTimeout`，2026-12-18 使用者決定）：句序在後面的、以及排隊排在它之後的都中止（翻譯完成的順序可能是亂的），還沒翻譯的也不翻了，全部直接顯示泡泡；已經合成好、在等前面那句的照播；下一輪恢復。只看逾時，HTTP 錯誤與打斷不算。TTS 同時只合成 `TTS_MAX_CONCURRENCY`（2）句，不這樣做的話，TTS 卡死時第 n 句要等 `8 × ⌈n/2⌉` 秒。

- **接話**（`hermes/continuation.ts`，規則見 H 節）：一輪被切斷時算出要帶給下一輪的東西，下一輪的說明走 `instructions`。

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
    Interrupt["使用者開口且辨識出內容"] --> Bump["EpochGate.interrupt：epoch+1"]
    Bump --> StopAll["abort 在途請求＋清佇列＋chat:clear"]
    StopAll --> Cue["✅ hub.send app:cue：listening"]
    Stop["ipc：app:stop"] --> Mute["這一輪靜音：abortAll＋清佇列＋chat:clear"]
    Mute --> Done{"事件串流已結束？"}
    Done -- "是" --> Idle["✅ hub.send app:cue：idle"]
    Done -- "否" --> Remote["✅ stopping＋hermes.stop，等 run.cancelled"]
```

- **為什麼要佇列**：句子是平行處理的，第 n+1 句的合成很可能比第 n 句先完成；直接送會先播後面的句子。
- **每一輪的 seq 都從 0 起算**，所以換 epoch 時起算點直接歸零，不必等第一句抵達才決定。
- 失敗的句子也算「到齊」（送一筆 `wav: null`），佇列不會因為某句失敗而永久卡住。
- 播放順序只由 Main 保證；Renderer 只照抵達順序播、不疊聲。
- **泡泡與對話紀錄**（`renderer/src/transcript.ts`、`chat-view.ts`）：`chat:user` 開一輪；有聲音的句子在 `onPlayStart` 才記入並逐字打出，同一輪逐句累加；`chat:clear` 時正在打的那句只留已打出的部分，排隊中的句子不記。紀錄只在記憶體、最多 `MAX_TURNS`（50）輪。
- 無聲的句子（`wav: null`）若前面還有有聲音的句子沒播完，先暫存，等下一句開始播放（seq 較大）或播放器 `onIdle` 時依 seq 補上，避免插隊。
- Renderer 收到 `idle` cue 時若播放器還 `busy`（解碼、播放或排隊中），等 `onIdle` 才套用。
- **播放看門狗**（`renderer/audio/playback.ts`）：超過音訊長度＋`PLAYBACK_STALL_MS`（3s）沒收到 `onended`，就停掉這句、播下一句。解碼失敗與卡住都經 `app:playback-failed` 回報 Main，記到 `logs/playback/`。
- 打斷原因（開口、停止鈕、新的一輪）與聽到幾句記到 `logs/voice/`。
- **作廢的輪次一定請遠端停**（`requestStop`，打斷、停止鈕、被新的一輪取代都算，每輪只請一次）：打斷不中止 `POST /v1/runs`，拿到 `run_id` 後（`onStarted`）發現已作廢就補呼叫 `hermes.stop`。
- 打斷（`interrupt`）同時把 run 狀態設回 `idle`：舊串流的終止事件不會再被處理。
- 打斷後舊 epoch 的封包**一律丟棄、不補播**（紅線 6）；Renderer 收到 `chat:clear` 就停止播放並把嘴閉起來。
- 過場音：run 進行中且**尚未斷出任何句子**時，安靜滿 `FILLER_IDLE_MS`（800）播一條 `assets/fillers/*.wav`；播過一條就冷卻 `FILLER_COOLDOWN_MS`（20s，從那條播完起算，**跨輪共用**），冷卻中不播；不連續播同一條；斷出第一句（文字到了、語音還在翻譯／合成）就停。檔案不存在時靜默跳過（不進版控，要先跑 `npm run gen:fillers`）。
- 圖中 `EpochGate.interrupt` 的入口是 G 節的 `speech:sustained`（VAD 偵測到人聲，且 ASR 有語氣詞以外的字）；閒置時開口說話不會有任何副作用，因為 `interrupt()` 在沒有進行中的輪次時直接返回。

## G. 收音與輪次判定

階段：Renderer 的音訊執行緒（AudioWorklet）→ Main 中繼 → utility process（ONNX 推論）。

```mermaid
flowchart TD
    Mic["Renderer：getUserMedia（AEC3）"] --> Worklet["AudioWorklet hermes-pcm：折單聲道＋切 1600 取樣塊"]
    Worklet --> Ipc["ipcRenderer.send：voice:pcm"]
    Ipc --> Valid{"ipc：readPcmChunk 驗證通過？"}
    Valid -- "否" --> BadPcm["⏭️ 丟棄該塊"]
    Valid -- "是" --> Mode{"模式不是 muted？"}
    Mode -- "否" --> Standby["⏭️ 靜音待機：不收音"]
    Mode -- "是" --> Relay["utilityBridge.feed → utilityProcess.postMessage"]
    Relay --> Vad["utility process：Silero VAD"]
    Vad -- "首次偵測到人聲" --> Start["speech:start"]
    Asr -- "人聲中有語氣詞以外的字" --> Sustain["speech:sustained（每段只發一次）"]
    Sustain --> Barge["speech.interrupt：epoch+1 → F 節"]
    Vad --> Asr["串流 ASR：asr:partial → asr:final"]
    Asr --> Transcript["TurnTranscript：串成整輪文字"]
    Transcript --> Show["✅ hub.send app:asr（狀態列邊講邊出字）"]
    Vad -- "Smart Turn 判定講完" --> Reason{"結算原因可送？"}
    Reason -- "cancelled" --> Discard["⏭️ 丟棄本輪文字"]
    Reason -- "model／silence-timeout／fallback-silence／too-short" --> Submit["speech.sendText：整輪送 Hermes"]
```

- **為什麼全部走 Main 中繼**：MessagePort 過不了 `contextBridge`，所以不把端口交給 Renderer。音訊與控制都走 `utilityProcess.postMessage()` ↔ utility 的 `process.parentPort`，整條路徑都在 Main 眼前。
- **pcm 是高頻路徑**（16k mono float32、`PCM_CHUNK_SAMPLES` 1600 取樣＝100ms、每秒 10 塊），走 `ipcMain.on` 不等回音；起停類（`voice:listen`／`voice:stop`）才用 `ipcMain.handle`。
- **模型根目錄用 `HERMES_MODELS_ROOT` 環境變數傳**：utility 在模組載入階段就要解析路徑，不能等第一封訊息。
- **一輪可能有好幾句** `asr:final`，`TurnTranscript` 串成整輪才送 Hermes；中文相連不補空白，摻到英數才補一個空白。
- **講話途中不結算**：VAD 仍偵測到人聲的每一塊都呼叫 `detector.markSpeechActive`，靜音從最後一塊起算；Smart Turn 探測等結果時又開口或已換輪，結果作廢。
- 靜音門檻：累計語音 < `TURN_MIN_SPEECH_MS`（400）不探測，靜音 `FALLBACK_SILENCE_MS`（1500）以 `too-short` 結算；其他情況最久等 `TURN_HARD_TIMEOUT_MS`（6000）。只有語氣詞（嗯、呃、啊、喔、哦、欸、唔）或沒有字的段（`spoken-text.hasWords`）不累計、也不重新起算靜音。
- `cancelled`（打斷或停止）的輪次**不送 Hermes**，對齊紅線 6「打斷後舊 epoch 的封包一律丟棄」。
- **Barge-in 只打斷輸出、不重置收音**：`speech:sustained` 只呼叫 `speech.interrupt()`，
  不送 `barge-in` 給 utility——否則會把使用者正在講的這句話一起丟掉。
  要辨識出內容才打斷是為了濾掉「嗯」、清喉嚨與敲桌子（[0010](../decisions/0010-barge-in-needs-words.md)），
  不是濾掉角色自己的聲音（那靠 `getUserMedia` 的 AEC3）。短詞到出段才有字時，出段當下補發。
- 整輪只有語氣詞：`turn:complete` 時清掉畫面上的字，不送 Hermes。
- VAD 沒有確認過的辨識文字，`UNCONFIRMED_TEXT_MS`（2000）沒變化就 `asr.discard()`，不會黏到下一句。
- 權限：`installPermissionHandler()` 只核准 `media` 與 `display-capture`，其他權限一律拒絕。
- 缺模型不炸：utility 載不到 VAD／ASR／Smart Turn 時發 `error`（`fatal: false`），Main 轉成 `app:error`，其他階段照常降級運行。
- `app:asr` 顯示在底部輸入框（`renderer/src/panel.ts`），邊講邊出字；使用者打到一半的字不會被蓋掉。
- 輸入框按 Enter 走 `app:send-text`（中文輸入法選字中的 Enter 不送）；停止按鈕走 `app:stop`，回應中或語音播放中才顯示。

## H. 一輪被切斷後，下一輪帶什麼

階段：Main 的純邏輯（`src/main/hermes/continuation.ts`）。

```mermaid
flowchart TD
    Cut["打斷／停止／被新的一輪取代"] --> Finished{"整段都播完了？"}
    Finished -- "是" --> None["⏭️ 不帶任何說明"]
    Finished -- "否" --> Voiced{"已出聲？"}
    Voiced -- "是" --> Heard["✅ instructions：使用者只聽到哪幾句"]
    Voiced -- "否" --> Merge{"前後都是語音，而且沒按停止？"}
    Merge -- "是" --> Join["✅ 文字＝前段＋後段；instructions：同一個要求＋工具狀態"]
    Merge -- "否" --> Only["⏭️ 只送新的文字"]
```

- **已出聲**：Renderer 回報開始播放本輪任一句，或畫面上已顯示沒有聲音的回覆（過場音不算；已送出但還沒開始播的也不算）。
- **播完**：串流結束、每句都處理完，而且最後一句的開始時間＋音長已過。按停止鈕時以按下的時間為準。
- 聽到的句子以「開始播放」為準，最後一句標「可能沒聽完」；只帶一次。帶著說明的那一輪還沒出聲又被切斷時，說明往後帶。
- 工具狀態：`tool.started` 記為結果不明，`tool.completed` 依 `error` 改成成功或失敗，附 Hermes 給的參數預覽。
- session 換新時不帶（新的 session 沒有那段歷史）。
