/**
 * 底部輸入框與停止按鈕。
 *
 * 輸入框有兩個用途：打字送出，以及顯示語音辨識聽到什麼（使用者要能一眼看出辨識對不對）。
 * 視窗預設滑鼠穿透，游標在這一塊上面時要收回穿透，否則點擊會落到下方的視窗。
 */

const HINT = '說話，或打字後按 Enter'

export interface InputPanel {
  /** 語音辨識的整輪文字；`final` 表示這輪講完了。 */
  showTranscript(text: string, final: boolean): void
  /** 回應中或語音播放中才顯示停止按鈕。 */
  setBusy(busy: boolean): void
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`缺少 #${id}`)
  return node as T
}

export function installInputPanel(options: { onError(message: string): void }): InputPanel {
  const panel = element<HTMLDivElement>('panel')
  const label = element<HTMLDivElement>('input-label')
  const input = element<HTMLInputElement>('input')
  const stop = element<HTMLButtonElement>('stop')
  /** 使用者打到一半的字，語音辨識不能蓋掉。 */
  let drafting = false

  const report = (error: unknown): void => {
    options.onError(`錯誤：${error instanceof Error ? error.message : String(error)}`)
  }

  label.textContent = HINT
  stop.hidden = true

  panel.addEventListener('pointermove', () => {
    void window.hermes.setPassthrough(false)
  })

  input.addEventListener('input', () => {
    drafting = input.value.length > 0
    input.dataset.listening = 'false'
    label.textContent = HINT
  })

  input.addEventListener('keydown', (event) => {
    // 中文輸入法選字時按的 Enter 不送出。
    if (event.key !== 'Enter' || event.isComposing) return
    const text = input.value.trim()
    if (text.length === 0) return
    input.value = ''
    drafting = false
    label.textContent = HINT
    window.hermes.sendText(text).catch(report)
  })

  stop.addEventListener('click', () => {
    window.hermes.stop().catch(report)
  })

  return {
    showTranscript(text, final) {
      if (drafting) return
      input.dataset.listening = String(!final)
      // 沒認到字的結算不清掉上一次的結果。
      if (text.length === 0) return
      input.value = text
      label.textContent = final ? '聽到的內容' : '聆聽中…'
    },
    setBusy(busy) {
      stop.hidden = !busy
    }
  }
}
