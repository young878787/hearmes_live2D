/**
 * Preload：用 `contextBridge` 把白名單方法掛到 `window.hermes`。
 * Renderer 拿不到 ipcRenderer、拿不到 node、也拿不到任何機密。
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { HermesApi, RendererEventMap, RendererEventName, Unsubscribe } from '@shared/ipc'

function subscribe<K extends RendererEventName>(
  event: K,
  callback: (payload: RendererEventMap[K]) => void
): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: RendererEventMap[K]): void => callback(payload)
  ipcRenderer.on(event, listener)
  return () => {
    ipcRenderer.removeListener(event, listener)
  }
}

const api: HermesApi = {
  sendText: (text) => ipcRenderer.invoke('app:send-text', text),
  stop: () => ipcRenderer.invoke('app:stop'),
  getMode: () => ipcRenderer.invoke('app:get-mode'),
  setMode: (mode) => ipcRenderer.invoke('app:set-mode', mode),
  getLive2dAssets: () => ipcRenderer.invoke('app:get-live2d-assets'),
  setPassthrough: (ignore) => ipcRenderer.invoke('app:set-passthrough', ignore),
  drag: (moveX, moveY) => ipcRenderer.invoke('app:drag', moveX, moveY),
  showMenu: () => ipcRenderer.invoke('app:show-menu'),
  respondApproval: (id, approved) => ipcRenderer.invoke('app:respond-approval', id, approved),
  resolveCapture: (result) => ipcRenderer.invoke('app:capture-result', result),
  reportPlaybackStart: (report) => ipcRenderer.invoke('app:playback-started', report),
  reportPlaybackFailure: (report) => ipcRenderer.invoke('app:playback-failed', report),
  // 收音（S4）：pcm 是高頻路徑（每秒 10 塊），用 send 不等待；控制類才用 invoke。
  listen: () => ipcRenderer.invoke('voice:listen'),
  pushPcm: (samples) => {
    ipcRenderer.send('voice:pcm', samples)
  },
  bargeIn: () => {
    ipcRenderer.send('voice:barge-in')
  },
  stopListening: () => ipcRenderer.invoke('voice:stop'),
  on: subscribe
}

contextBridge.exposeInMainWorld('hermes', api)
