import type { HermesApi } from '@shared/ipc'

declare global {
  interface Window {
    /** preload 用 contextBridge 掛上來的唯一橋樑。 */
    hermes: HermesApi
  }
}

export {}
