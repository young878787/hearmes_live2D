/**
 * Live2D 舞臺實作（計畫 §2 S2）。
 *
 * 用 `untitled-pixi-live2d-engine/cubism`（Cubism 3／4／5 執行時，選型理由見 S2 spike）：
 * - 模型更新掛在自己的 `app.ticker` 上，並把 ticker 鎖在 {@link TARGET_FPS}；
 * - 嘴型走 `InternalModel` 的 `beforeModelUpdate` 事件，時點和套件自己的 lip sync 相同
 *   （在表情、眨眼、物理之後、`coreModel.update()` 之前），所以不會被表情蓋掉；
 * - 模型沒有 HitAreas，命中測試用「低解析度 alpha 取樣＋包圍盒幾何」，幾何與判定見
 *   [`hit-test.ts`](./hit-test.ts)（純函式，有單元測試）。
 *
 * **前置需求**：`window.Live2DCubismCore` 必須在 engine 模組被載入之前就存在
 * （套件的 `/cubism` 入口在模組載入時檢查，缺了就丟錯）。因此 engine 用**動態 import**，
 * `mount()` 的順序固定是：Cubism Core 腳本 → engine → Pixi renderer → 模型。
 */

import { Application, Rectangle, extensions } from 'pixi.js'
// Pixi v8 的 UboSystem／UniformGroupSystem 預設用 `new Function()` 產生同步程式碼，
// 而我們的 CSP 沒有 `unsafe-eval`（`src/shared/csp.ts`），建構 renderer 時會直接丟
// "Current environment does not allow unsafe-eval"。這個子路徑掛上**不用 eval 的 polyfill**
// 並關掉檢查，所以不必為了跑 Live2D 而放寬 CSP。副作用 import，一定要在建立 Application 前。
import 'pixi.js/unsafe-eval'
import type { CubismIdHandle, CubismInternalModel, Live2DModel } from 'untitled-pixi-live2d-engine/cubism'
import { createLogger } from '@shared/log'
import type { CueId } from '@shared/types'
import { parseMotionMap, resolveCue } from './cues'
import { hitTarget, isInsideBox, type HitBox, type HitTarget } from './hit-test'
import motionsJson from './motions.json'
import { fitScale } from './fit'
import { HIT_SNAPSHOT_INTERVAL_MS, MAX_SCALE, MIN_SCALE, type Live2dStage } from './types'

const log = createLogger('live2d')

/** 模型更新與算繪的張數上限（計畫 §2 S2：Ticker 鎖 60fps；北極星要求 ≥55fps）。 */
const TARGET_FPS = 60

/** 嘴型參數名稱（Rushia 的 `ParamMouthOpenY`／`ParamMouthForm`，見 `.exp3.json`）。 */
const MOUTH_OPEN_PARAM = 'ParamMouthOpenY'
const MOUTH_FORM_PARAM = 'ParamMouthForm'

/**
 * 嘴型的加算權重。套件的 lip sync 也是走同一條路（`addParameterValueById`，預設權重 0.4），
 * 這裡用 1：表情已經把 `ParamMouthOpenY` 歸零，所以加算後的結果就是 `open` 本身，最好預測。
 */
const MOUTH_WEIGHT = 1

/**
 * alpha 取樣的解析度倍率。480×480 的視窗取 0.25 只剩 120×120，
 * 命中測試只需要知道「這一塊有沒有畫到東西」，不需要精確到像素。
 */
const HIT_SNAPSHOT_SCALE = 0.25

/** cue 對應表（模組載入時驗證，結構壞掉就立刻失敗，不要拖到第一次切 cue）。 */
const MOTION_MAP = parseMotionMap(motionsJson)

/** engine 的模組型別（動態 import 用）。 */
type Live2DEngine = typeof import('untitled-pixi-live2d-engine/cubism')

/**
 * Cubism 參數 ID 查詢。`InternalModel.getIdSafe()` 在型別上是 `protected`，
 * 但執行期是公開方法，也是套件自己驅動 lip sync 時用的同一個入口
 * （`CubismInternalModel.update()` 內的 `this.getIdSafe(lipSyncId)`）。
 * 型別檔沒有匯出 `CubismFramework`／`CubismIdManager`，所以這裡用最小結構型別取用。
 */
interface ParameterIdLookup {
  getIdSafe(id: string): CubismIdHandle
}

/** alpha 取樣快照（單通道，長度和寬高一致，供 [`hit-test.ts`](./hit-test.ts) 使用）。 */
interface AlphaSnapshot {
  alpha: Uint8ClampedArray
  width: number
  height: number
  at: number
}

/** 舞臺的可變狀態；`mount()` 前只有預設值，`dispose()` 後全部清空。 */
interface StageState {
  app: Application | null
  model: Live2DModel | null
  internal: CubismInternalModel | null
  core: CubismInternalModel['coreModel'] | null
  mouthOpenId: CubismIdHandle | null
  mouthFormId: CubismIdHandle | null
  mouthOpen: number
  mouthForm: number
  /** 初始取景的基準縮放（模型整個塞進畫面），`mount()` 時算一次。 */
  baseScale: number
  /** 使用者的滾輪縮放倍率，乘在 `baseScale` 上。 */
  scale: number
  enabled: boolean
  /** 目前套用的 cue；`null`＝還沒套過。模型載入期間收到的 cue 會暫存在這裡。 */
  cue: CueId | null
  /** 上一次的 alpha 快照；`null`＝還沒取樣或取樣失敗。 */
  snapshot: AlphaSnapshot | null
  disposed: boolean
}

/** engine 只載入一次（動態 import 本身有模組快取，這裡只是避免重複包 promise）。 */
let enginePromise: Promise<Live2DEngine> | null = null

function loadEngine(): Promise<Live2DEngine> {
  enginePromise ??= import('untitled-pixi-live2d-engine/cubism')
  return enginePromise
}

/**
 * 注入 Cubism Core 腳本並等它載入完成。
 * 已經存在（例如同一份文件載入過第二次）就直接通過。
 */
function loadCubismCore(url: string): Promise<void> {
  const scope = window as unknown as { Live2DCubismCore?: unknown }
  if (scope.Live2DCubismCore) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.addEventListener('load', () => resolve(), { once: true })
    script.addEventListener('error', () => reject(new Error(`載入 Cubism Core 失敗：${url}`)), { once: true })
    document.head.append(script)
  })
}

/**
 * 建立一個 Live2D 舞臺（見 {@link Live2dStage}）。
 * 同一支物件只能 `mount()` 一次；`dispose()` 後不能再 mount。
 */
export function createLive2dStage(): Live2dStage {
  const state: StageState = {
    app: null,
    model: null,
    internal: null,
    core: null,
    mouthOpenId: null,
    mouthFormId: null,
    mouthOpen: 0,
    mouthForm: 0,
    baseScale: 1,
    scale: 1,
    enabled: true,
    cue: null,
    snapshot: null,
    disposed: false
  }

  return {
    async mount(host: HTMLElement, options: { cubismCoreUrl: string; modelUrl: string }): Promise<void> {
      if (state.app) throw new Error('Live2D 舞臺已經 mount，請先 dispose')
      if (state.disposed) throw new Error('Live2D 舞臺已經 dispose，不能重新 mount')

      // 1. Cubism Core → 2. engine → 3. renderer：順序不能換。
      await loadCubismCore(options.cubismCoreUrl)
      const engine = await loadEngine()
      // Pixi v8 的 Live2D 算繪管線要在建立 renderer 之前註冊。
      extensions.add(engine.Live2DPlugin)

      const app = new Application()
      await app.init({
        // 宿主沒排版好時 clientWidth 可能是 0，先用 1×1 避免建立失敗的 GL context。
        // 之後宿主尺寸變動不會自動跟隨（視窗固定 480×480，見 src/main/window.ts）。
        width: Math.max(1, host.clientWidth),
        height: Math.max(1, host.clientHeight),
        // 透明背景：模型以外的地方要讓透明視窗露出底層（Pixi v8 沒有 `alpha` 選項，
        // 視窗內容的 alpha 由瀏覽器的 WebGL context 預設提供，這裡只要把清空色設成全透明）。
        backgroundAlpha: 0,
        antialias: true,
        autoDensity: true,
        preference: 'webgl',
        resolution: window.devicePixelRatio || 1
      })
      // 鎖 60fps：Ticker 不設上限時會跟著 displaysync 跑到 120Hz，白燒 GPU。
      app.ticker.maxFPS = TARGET_FPS
      host.appendChild(app.canvas)

      let model: Live2DModel
      try {
        model = await engine.Live2DModel.from(options.modelUrl, {
          // 綁自己的 ticker（已鎖 60fps），不要用全域 shared ticker。
          ticker: app.ticker,
          autoUpdate: true,
          // 模型沒有 HitAreas，互動由 alpha 命中測試處理；
          // 游標注視（autoFocus）不在 S2 範圍，要開由接線層改這裡。
          autoHitTest: false,
          autoFocus: false
        })
      } catch (error) {
        // 模型載入失敗不要把 GL context 和 canvas 留在畫面上。
        app.destroy({ removeView: true })
        throw error
      }
      model.anchor.set(0.5)
      model.position.set(app.screen.width / 2, app.screen.height / 2)
      // 剛載入時 scale 是 1，寬高就是模型原始尺寸；除以 scale 只是保險。
      state.baseScale = fitScale(
        app.screen.width,
        app.screen.height,
        model.width / model.scale.x,
        model.height / model.scale.y
      )
      model.scale.set(state.baseScale * state.scale)
      app.stage.addChild(model)

      const internal = resolveInternalModel(model, engine)
      internal.on('beforeModelUpdate', applyMouth)

      state.app = app
      state.model = model
      state.internal = internal
      state.core = internal.coreModel
      state.mouthOpenId = lookupParameter(internal, MOUTH_OPEN_PARAM)
      state.mouthFormId = lookupParameter(internal, MOUTH_FORM_PARAM)

      // 載入期間收到的 cue 在這裡補播。
      const pending = state.cue
      state.cue = null
      if (pending) await playCue(pending)
    },

    setCue(cue: CueId): void {
      if (state.disposed) return
      // 同一個 cue 不重播：Main 每個工具事件都會送 cue，重播會讓 Idle 一直從頭跳。
      if (state.cue === cue) return
      state.cue = cue
      if (!state.model) return
      void playCue(cue)
    },

    setMouth(open: number, form: number): void {
      if (state.disposed || !state.enabled) return
      state.mouthOpen = clamp01(open)
      state.mouthForm = clamp01(form)
    },

    setScale(scale: number): void {
      if (state.disposed) return
      state.scale = Number.isFinite(scale) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale)) : 1
      state.model?.scale.set(state.baseScale * state.scale)
    },

    setEnabled(enabled: boolean): void {
      if (state.disposed) return
      state.enabled = enabled
      if (!enabled) {
        // 靜音待機：停止注入嘴型，下一幀表情／動作會把嘴巴收回閉合。
        state.mouthOpen = 0
        state.mouthForm = 0
      }
    },

    hitTest(x: number, y: number): HitTarget {
      if (state.disposed) return 'none'
      const app = state.app
      const model = state.model
      if (!app || !model) return 'none'

      const snapshot = refreshSnapshot(app)
      // 游標座標是 canvas 的 CSS 像素；快照是低解析度，兩者只差一個等比縮放。
      const scaleX = snapshot ? snapshot.width / Math.max(1, app.canvas.clientWidth) : 1
      const scaleY = snapshot ? snapshot.height / Math.max(1, app.canvas.clientHeight) : 1
      const point = { x: x * scaleX, y: y * scaleY }
      const box = toBox(model, scaleX, scaleY, snapshot !== null)
      if (!snapshot) {
        // 取樣失敗（例如 GL 不允許讀回像素）：退回純包圍盒幾何，最壞情況是整塊可互動。
        return isInsideBox(box, point) ? 'body' : 'none'
      }
      return hitTarget(snapshot.alpha, snapshot.width, snapshot.height, box, point)
    },

    dispose(): void {
      if (state.disposed) return
      state.disposed = true
      const { app, model } = state
      state.internal?.off('beforeModelUpdate', applyMouth)
      // 先釋放模型的 GL 資源與貼圖，再拆 renderer。
      model?.destroy({ children: true, texture: true })
      app?.destroy({ removeView: true })
      state.app = null
      state.model = null
      state.internal = null
      state.core = null
      state.mouthOpenId = null
      state.mouthFormId = null
      state.cue = null
      state.snapshot = null
    }
  }

  /** 把目前嘴型加算到核心參數上；每一幀由 `beforeModelUpdate` 呼叫。 */
  function applyMouth(): void {
    if (!state.enabled) return
    const core = state.core
    if (!core) return
    if (state.mouthOpenId) core.addParameterValueById(state.mouthOpenId, state.mouthOpen, MOUTH_WEIGHT)
    if (state.mouthFormId) core.addParameterValueById(state.mouthFormId, state.mouthForm, MOUTH_WEIGHT)
  }

  async function playCue(cue: CueId): Promise<void> {
    const motion = resolveCue(MOTION_MAP, cue)
    const model = state.model
    if (!model) return
    if (!motion) {
      // `parseMotionMap()` 已保證 `idle` 在表裡，理論上到不了這裡。
      log.warn('找不到 cue 對應', { cue })
      return
    }
    await model.expression(motion.expression)
    if (motion.motion) await model.motion(motion.motion)
  }

  /**
   * 必要時重取 alpha 快照（快取 {@link HIT_SNAPSHOT_INTERVAL_MS} ms）。
   * 回傳 `null` 代表這個環境讀不回像素，呼叫端要退回幾何判定。
   */
  function refreshSnapshot(app: Application): AlphaSnapshot | null {
    const now = performance.now()
    if (state.snapshot && now - state.snapshot.at < HIT_SNAPSHOT_INTERVAL_MS) return state.snapshot
    const captured = captureAlpha(app)
    // 取樣失敗時也記下時間，避免每次滑鼠移動都重試拖慢幀率。
    state.snapshot = captured ?? { alpha: new Uint8ClampedArray(0), width: 0, height: 0, at: now }
    return captured
  }

  /** 把整個視窗算繪成一張低解析度的單通道 alpha；讀不回像素時回傳 `null`。 */
  function captureAlpha(app: Application): AlphaSnapshot | null {
    try {
      const { pixels, width, height } = app.renderer.extract.pixels({
        target: app.stage,
        frame: new Rectangle(0, 0, app.screen.width, app.screen.height),
        resolution: HIT_SNAPSHOT_SCALE
      })
      if (width <= 0 || height <= 0) return null
      const alpha = new Uint8ClampedArray(width * height)
      for (let i = 0, offset = 3; i < alpha.length; i += 1, offset += 4) {
        alpha[i] = pixels[offset]
      }
      return { alpha, width, height, at: performance.now() }
    } catch (error) {
      log.warn('alpha 取樣失敗，命中測試退回包圍盒幾何', {
        message: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }
}

/** 取出 Cubism 3／4／5 的內部模型；型別不是這個 class 代表載入了不支援的模型版本。 */
function resolveInternalModel(model: Live2DModel, engine: Live2DEngine): CubismInternalModel {
  const internal = model.internalModel
  if (!(internal instanceof engine.CubismInternalModel)) {
    throw new Error('Live2D 模型不是 Cubism 3／4／5（缺少 CubismInternalModel）')
  }
  return internal as CubismInternalModel
}

/**
 * 取參數 ID；模型沒有這個參數時回傳 `null`（例如某些模型沒有 `ParamMouthForm`）。
 * `getParameterIndex` 回傳 -1 就是找不到。
 */
function lookupParameter(internal: CubismInternalModel, id: string): CubismIdHandle | null {
  const handle = (internal as unknown as ParameterIdLookup).getIdSafe(id)
  if (!handle) return null
  return internal.coreModel.getParameterIndex(handle) === -1 ? null : handle
}

/** 夾到 0～1；NaN／非有限值視為 0（RMS 計算出錯時不要讓嘴巴抖）。 */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

/**
 * 模型包圍盒換算到 **alpha 快照座標系**（等比縮放，摸頭區比例的相對關係維持不變）。
 * 沒有快照時 `scaleX`／`scaleY` 傳 1，直接用 canvas 的 CSS 像素座標。
 */
function toBox(model: Live2DModel, scaleX: number, scaleY: number, hasSnapshot: boolean): HitBox {
  const bounds = model.getBounds()
  if (!hasSnapshot) {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }
  return {
    x: bounds.x * scaleX,
    y: bounds.y * scaleY,
    width: bounds.width * scaleX,
    height: bounds.height * scaleY
  }
}