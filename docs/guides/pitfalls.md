# 踩雷紀錄：錯誤寫法 → 正確寫法

實機驗證（2026-12-17）踩過的雷，每條都是「單元測試全綠、開 GUI 才壞」。
改到相關程式前先看這裡；新增踩雷時照同樣格式補一條，並附回歸測試；能用語法比對擋的，另加 `rules/hl2d-*.yml`（慣例見 `sgconfig.yml`）。每條最後的「擋：」寫明由哪條 lint 規則或測試守住。
當時的完整盤點見 [`docs/archive/2026-12-17-field-verification.md`](../archive/2026-12-17-field-verification.md)。

## 修正紀錄

| commit | 現象 | 根因（一句話） | 回歸測試 |
|---|---|---|---|
| `952cdb8` | prompts／vendor／models 全部找不到 | dev 資產根目錄多爬一層 | [`tests/main/assets.test.ts`](../../tests/main/assets.test.ts) |
| `952cdb8` | 語音引擎 ready／asr 事件全部無聲消失 | `UtilityProcess` 'message' 多拆一層 `.data` | [`tests/voice/utility-bridge.test.ts`](../../tests/voice/utility-bridge.test.ts) |
| `952cdb8` | VAD 建立失敗 | CJS 套件的 named export 只認第一個鍵 | [`tests/utility/vad.test.ts`](../../tests/utility/vad.test.ts) |
| `952cdb8` | utility 收尾時 TypeError | `ParentPort` 沒有 `close()` | — |
| `99c1f34` | 角色不出現，建構 renderer 就拋錯 | Pixi v8 用 `new Function()`，CSP 不允許 eval | — |
| `99c1f34` | 「角色載入失敗：Network error.」 | `cspForDev()` 換掉整條 `connect-src`，丟了 `asset:` | [`tests/shared/csp.test.ts`](../../tests/shared/csp.test.ts) |
| `99c1f34` | console 警告 CSP 無效 | `'blob:'` 加了引號 | [`tests/shared/csp.test.ts`](../../tests/shared/csp.test.ts) |
| `85e5b17` | 「收音失敗」 | `script-src` 沒有 `blob:`，AudioWorklet 載不進去 | [`tests/shared/csp.test.ts`](../../tests/shared/csp.test.ts) |
| `85e5b17` | 講一句話 utility process 就退出 | `vad.front()` 預設要 external buffer | [`tests/utility/vad.test.ts`](../../tests/utility/vad.test.ts) |
| `85e5b17` | 第二句起再也辨識不到字 | `finish()` 沒復位 `finalizing` | [`tests/utility/asr.test.ts`](../../tests/utility/asr.test.ts) |
| `f31f5b6` | 翻譯 100% 失敗（回應沒有內容） | 推理模型把 `max_tokens` 花在推理，`content` 為 null | [`tests/voice/translator.test.ts`](../../tests/voice/translator.test.ts) |
| `09c389c` | 只看到裙襬 | 用 `scale = 1`（模型原始像素）沒有初始取景 | [`tests/live2d/fit.test.ts`](../../tests/live2d/fit.test.ts) |
| `d7bc496` | 長句講到一半就被送出，切成好幾輪 | 靜音起點只在開口與 VAD 出段時更新（例 13） | [`tests/utility/smart-turn.test.ts`](../../tests/utility/smart-turn.test.ts) |
| `9b6a556` | 之前的字黏在下一句前面 | ASR 聽得到 VAD 不認的聲音，沒有段可以收尾（例 14） | [`tests/utility/pipeline.test.ts`](../../tests/utility/pipeline.test.ts) |
| `68f9343` | 某一句卡住後再也沒有聲音 | 播放器只靠 `onended` 前進 | [`tests/audio/playback.test.ts`](../../tests/audio/playback.test.ts) |
| `e204d19` | 打斷後遠端 run 停不掉、佔住名額 | 打斷中止了 `POST /v1/runs`，拿不到 `run_id` | [`tests/voice/pipeline/remote-stop.test.ts`](../../tests/voice/pipeline/remote-stop.test.ts) |
| `2ed8b00` | Hermes 卡住時按停止，狀態停在「停止中」回不來 | 逾時計時器收到標頭就清掉，內容沒送完會永遠等（例 15） | [`tests/hermes/client.test.ts`](../../tests/hermes/client.test.ts) |
| （資產） | 模型算繪到一半拋 `reading '0'` | Cubism Core 6.x 與引擎不相容 | — |

## 錯誤寫法 → 正確寫法

### 1. sherpa-onnx-node：`vad.front()` 要傳 `false`

```ts
// ❌ 預設 enableExternalBuffer = true，沒掛 helper 時 native 拋
//    "External buffers are not allowed"，整個 utility process 退出
const front = this.vad.front()

// ✅ 複製一份出來（下一行馬上 pop()，view 本來就會失效）
const front = this.vad.front(false)
```

位置：[`src/utility/vad.ts`](../../src/utility/vad.ts)。擋：ast-grep `hl2d-sherpa-vad-front-needs-false`。

### 2. sherpa-onnx-node：CJS 套件不要直接取 named export

```ts
// ❌ Node 的 named-export 分析只認第一個鍵，mod.Vad 是 undefined
const mod = await import('sherpa-onnx-node')
new mod.Vad(config, seconds)

// ✅ named export 與 default 都查（pickVadConstructor）
const VadCtor = pickVadConstructor(await import('sherpa-onnx-node'))
if (VadCtor === null) return { ok: false, reason: '找不到 Vad 建構子' }
new VadCtor(config, seconds)
```

位置：[`src/utility/vad.ts`](../../src/utility/vad.ts)。擋：`tests/utility/vad.test.ts`（寫法多變，不做成 lint 規則）。

### 3. 狀態護欄：「正在做」的旗標做完一定要復位

```ts
// ❌ finalizing 設成 true 後沒復位：之後 push() 全被吞、decode() 永遠回 null
finish() {
  this.finalizing = true
  // …收尾、開新 stream…
  return result
}

// ✅ 收尾結束就復位（測試要涵蓋「連續兩句」，只測一句看不出來）
finish() {
  this.finalizing = true
  // …收尾、開新 stream…
  this.finalizing = false
  return result
}
```

位置：[`src/utility/asr.ts`](../../src/utility/asr.ts)。收尾中途若可能拋錯，改用 `try/finally` 復位。擋：`tests/utility/asr.test.ts`（語意問題，lint 擋不住）。

### 4. Electron `UtilityProcess`：'message' 直接是訊息本體

```ts
// ❌ 照 Node child_process／MessagePortMain 的習慣拆 .data，全部變 undefined
forked.on('message', (message: { data?: unknown }) => handleMessage(message?.data))

// ✅ Electron 45 的 UtilityProcess 不包 { data }
forked.on('message', (message: unknown) => handleMessage(message))
```

位置：[`src/main/voice/utility-bridge.ts`](../../src/main/voice/utility-bridge.ts)。擋：`tests/voice/utility-bridge.test.ts`（`MessagePortMain` 的 `event.data` 合法，lint 分不出來）。

### 5. Electron `ParentPort`：沒有 `close()`

```ts
// ❌ 只有 on／off／postMessage／start，呼叫 close() 丟 TypeError
port.close()

// ✅ 不呼叫；utility process 結束時連線自然收回
```

位置：[`src/utility/index.ts`](../../src/utility/index.ts)。擋：ast-grep `hl2d-no-parentport-close`。

### 6. 路徑：dev 的專案根目錄是 `out/main` 往上兩層

```ts
// ❌ 多一層，跳到 repo 的上一層資料夾
path.resolve(__dirname, '../../..')

// ✅ out/main → out → <root>，並抽成純函式測
export function projectRootFromMainDir(mainDir: string): string {
  return path.resolve(mainDir, '../..')
}
```

位置：[`src/main/assets.ts`](../../src/main/assets.ts)。擋：ast-grep `hl2d-no-dirname-triple-climb`＋`tests/main/assets.test.ts`。

### 7. CSP：來源不要加引號、dev 只能「追加」

```ts
// ❌ 帶引號的值只能是關鍵字（'self'、'none'…），整條被瀏覽器忽略
"media-src 'blob:'"
// ✅ scheme 來源不加引號
"worker-src 'self' blob:"

// ❌ dev 整條換掉 connect-src，丟了 asset:，模型 json 取不到
"connect-src 'self' ws: http://127.0.0.1:*"
// ✅ 在 production 的來源上追加
"connect-src 'self' asset: ws: http://127.0.0.1:* http://localhost:*"

// ❌ AudioWorklet 用 Blob URL，script-src 沒有 blob: 就「收音失敗」
"script-src 'self' asset:"
// ✅
"script-src 'self' asset: blob:"
```

位置：[`src/shared/csp.ts`](../../src/shared/csp.ts)。CSP 會同時來自 `index.html` 的 meta 與 Main 的 header，**兩份取交集**：只改 header 放寬不了 meta，反之亦然。擋：ast-grep `hl2d-csp-no-quoted-scheme`＋`tests/shared/csp.test.ts`。

### 8. Pixi v8：不放寬 CSP，改掛 unsafe-eval polyfill

```ts
// ❌ 為了 Pixi 在 CSP 加 'unsafe-eval'（違反安全紅線）
"script-src 'self' 'unsafe-eval'"

// ✅ 副作用 import，一定要在建立 Application 之前
import 'pixi.js/unsafe-eval'
```

位置：[`src/renderer/live2d/stage.ts`](../../src/renderer/live2d/stage.ts)。dev 第一次啟動若 vite 剛預打包這個子路徑會自動 reload，那一次可能仍報錯，再重新載入即可。擋：ast-grep `hl2d-pixi-needs-unsafe-eval-polyfill`、`hl2d-csp-no-unsafe-eval`。

### 9. 翻譯：推理模型要關推理，不要靠拉高 `max_tokens`

```ts
// ❌ 推理模型把 200 token 全花在 reasoning_content，content 變 null
{ model, messages, temperature: 0.6, max_tokens: 200, stream: false }

// ❌ 拉到 1024 雖然有內容，但長句 1.7～4 秒，直接破壞首音 1.5 秒目標
{ ..., max_tokens: 1024 }

// ✅ OpenAI 相容標準欄位（不用 vLLM 專有的 chat_template_kwargs）
{ model, messages, temperature: 0.6, max_tokens: 200, reasoning_effort: 'none', stream: false }
```

位置：[`src/main/voice/translator.ts`](../../src/main/voice/translator.ts)。換翻譯端點時若回 400，先查它認不認得 `reasoning_effort: 'none'`。擋：ast-grep `hl2d-translate-body-reasoning-off`＋`tests/voice/translator.test.ts`。

### 10. Live2D：縮放要乘在「初始取景」上

```ts
// ❌ scale = 1 是模型原始像素（好幾千 px），480×480 視窗只看到裙襬；
//    改 MIN_SCALE 治標不治本，換模型就不對
model.scale.set(state.scale)

// ✅ 載入時算 contain 基準，滾輪倍率乘在上面
state.baseScale = fitScale(app.screen.width, app.screen.height, model.width, model.height)
model.scale.set(state.baseScale * state.scale)
```

位置：[`src/renderer/live2d/stage.ts`](../../src/renderer/live2d/stage.ts)、[`fit.ts`](../../src/renderer/live2d/fit.ts)。擋：`tests/live2d/fit.test.ts`。

### 11. Cubism Core：用 SDK for Web 5-r.4，不要用 6.x

- ❌ Core 6.x 把 `renderOrders` 等移到 `Model`，`untitled-pixi-live2d-engine@1.5.3` 讀 `model.drawables.renderOrders` 會拋 `Cannot read properties of undefined (reading '0')`。
- ✅ 用 Cubism SDK for Web **5-r.4** 的 core（載入後版本顯示 `05.01.0000`），檔名改成 `vendor/cubism/live2dcubismcore.js`。下載說明見 [`scripts/fetch-assets.mjs`](../../scripts/fetch-assets.mjs)。擋：無（資產不在版控，靠 `fetch-assets` 提示）。

### 12. Electron 視窗：只設 `visibleOnAllWorkspaces` 浮不上全螢幕 App

```ts
// ❌ isVisibleOnAllWorkspaces() 回 true，切一般桌面會跟，
//    但三指切到別人的全螢幕 App 那一頁，角色不在
new BrowserWindow({ ...opts })
win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

// ✅ macOS 另外建成 panel（NonactivatingPanel），才浮得上全螢幕 App 的空間
new BrowserWindow({ ...opts, ...(process.platform === 'darwin' ? { type: 'panel' } : {}) })
win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
```

位置：[`src/main/window.ts`](../../src/main/window.ts)。`electron.d.ts` 的 `type` 只標成 `string`，要以實測為準：開著角色切到全螢幕 App，用 `CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly)` 確認 480×480 視窗在目前這一頁（完整指令見計畫 `2026-12-17-follow-current-space.md` §4）。擋：無（vitest 沒有 BrowserWindow，靠實機在場檢查）。

### 13. 輪次判定：講話中要一直更新「最後在講話」的時間

```ts
// ❌ 只在開口與 VAD 出段時更新：長句沒有停頓就沒有段，
//    講到一半靜音計時已經「超時」，11.6 秒的一句話被送出 3 次
markSpeechStart(t) { if (this.listening) return; this.lastSpeechMs = t }

// ✅ VAD 仍偵測到人聲的每一塊都更新；非同步探測回來時先確認沒有又開口、沒有換輪
if (vad.isDetected()) detector.markSpeechActive(atMs)
if (turn !== this.turn || activity !== this.activity) return
```

位置：[`src/utility/smart-turn.ts`](../../src/utility/smart-turn.ts)、[`src/utility/pipeline.ts`](../../src/utility/pipeline.ts)。擋：`tests/utility/smart-turn.test.ts`（A1～A5）。

### 14. 串流 ASR 會聽到 VAD 不認的聲音，那些字要自己過期

```ts
// ❌ 只在 VAD 出段時收尾：音量小的「好」沒有段，8 秒後黏在下一句前面變成「好我想要…」
for (const segment of segments) this.handleSegment(segment)

// ✅ VAD 沒確認、2 秒沒變化就丟掉，並發一筆空的 asr:partial 清畫面
if (!this.speaking && atMs - this.partialChangedAtMs >= UNCONFIRMED_TEXT_MS) asr.discard()
```

位置：[`src/utility/pipeline.ts`](../../src/utility/pipeline.ts)。擋：`tests/utility/pipeline.test.ts`（VAD 沒確認的文字會過期）。

### 15. 網路請求的逾時要涵蓋到內容讀完

```ts
// ❌ fetch 在收到標頭時就 resolve，計時器跟著清掉；伺服器不送完內容就永遠等下去
try {
  response = await fetch(url, { signal: controller.signal })
} finally {
  clearTimeout(timer)
}
const data = await response.json()

// ✅ 內容讀完才清計時器；中止同一個 signal，讀到一半也會停
try {
  const response = await fetch(url, { signal: controller.signal })
  return await response.json()
} finally {
  clearTimeout(timer)
}
```

位置：[`src/main/hermes/client.ts`](../../src/main/hermes/client.ts) 的 `send`。測逾時要有「標頭到了、內容卡住」的案例，只測「完全沒回應」看不出來。擋：`tests/hermes/client.test.ts`。

## 共通教訓

- **原生 addon／Electron API 的預設值與型別宣告不可信**：以實測為準，並把「取值」抽成純函式寫回歸測試（例 2、4、6）。
- **狀態機至少測兩輪**：只跑一句話的測試抓不到「第二輪壞掉」（例 3）。
- **CSP 問題的徵狀通常不像 CSP**（「收音失敗」「Network error.」）：遇到 Renderer 載入失敗先看 console 的 CSP 違規（例 7、8）。
- **為了過關而放寬安全設定或延遲預算都不是修法**（例 8、9）。
