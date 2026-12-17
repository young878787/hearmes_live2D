import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

// 只跑純邏輯單元測試：不載入 electron、不打網路、不讀模型。
export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'src/shared') }
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node'
  }
})
