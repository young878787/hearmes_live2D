// ESLint：只放需要型別資訊、或 ast-grep 判斷不了的併發規則（docs/guides/concurrency.md）。
// 其他規則放 rules/hl2d-*.yml；格式與風格不在這裡管。
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

export default defineConfig(
  // 迴圈逐一 await 在測試裡是正常寫法，不掃 tests/。
  { ignores: ['out/**', 'tests/**', 'vendor/**', 'models/**'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['src/**/*.ts'],
    extends: [tseslint.configs.base],
    languageOptions: {
      parserOptions: { project: ['./tsconfig.node.json', './tsconfig.web.json'], tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error'
    }
  },
  {
    files: ['src/**/*.ts', 'scripts/**/*.mjs'],
    rules: { 'no-await-in-loop': 'error' }
  }
)
