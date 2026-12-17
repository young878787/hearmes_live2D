import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'
import { resolve } from 'node:path'
import { CSP, cspForDev } from './src/shared/csp'

/**
 * 把 CSP 寫進 index.html 的 `__CSP__` 佔位符。
 * build 用 production 政策；dev（vite serve）用多開 HMR websocket 的版本，
 * 否則 `__CSP__` 會留在 HTML 裡變成一份沒有內容的政策。
 */
function injectCsp(): Plugin {
  let policy = CSP
  return {
    name: 'inject-csp',
    configResolved(config) {
      policy = config.command === 'serve' ? cspForDev() : CSP
    },
    transformIndexHtml(html: string): string {
      return html.replace('__CSP__', policy)
    }
  }
}

// electron-vite：main／preload 走 CJS（sandbox preload 不能用 ESM），renderer 走 vite。
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } }
    }
  },
  renderer: {
    plugins: [injectCsp()],
    resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } }
    }
  }
})
