import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: {
    execArgv: ['--no-experimental-webstorage'],
    exclude: [...configDefaults.exclude, 'tests/end-to-end/**'],
  },
})
