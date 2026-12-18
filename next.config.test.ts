import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import nextConfig from './next.config'

it('omits a global root request proxy while keeping the server action upload limit', () => {
  for (const entrypoint of [
    'proxy.ts',
    'proxy.js',
    'middleware.ts',
    'middleware.js',
    'src/proxy.ts',
    'src/middleware.ts',
  ]) {
    expect(existsSync(resolve(entrypoint)), entrypoint).toBe(false)
  }
  expect(nextConfig.experimental?.proxyClientMaxBodySize).toBeUndefined()
  expect(nextConfig.experimental?.serverActions?.bodySizeLimit).toBe('35mb')
})
