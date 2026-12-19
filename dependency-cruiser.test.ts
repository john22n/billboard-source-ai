import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'vitest'

test('package tests use public entry points and type imports cannot form cycles', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'package-boundaries-'))
  const files = {
    'tsconfig.json': '{}',
    'app.ts': "import './packages/a/lib/private'",
    'packages/shared.ts': "import './a/lib/private'",
    'packages/public.ts': "import './a/index'",
    'packages/a/index.ts': "import './lib/private'",
    'packages/a/lib/private.ts': 'export const value = 1',
    'packages/a/index.test.ts': "import './lib/private'",
    'packages/a/lib/unit.spec.tsx': "import './private'",
    'packages/a/tests/fixture.ts': 'export const fixture = 1',
    'packages/a/tests/public.test.ts': "import '../index'; import './fixture'",
    'packages/b/index.ts': "import '../a/lib/private'",
    'packages/b/tests/unit.test.ts': "import '../../a/tests/fixture'",
    'packages/b/tests/root.test.ts': "import '../../a/index.test'",
    'packages/b/public.spec.ts': "import '../a/index'",
    'one.ts':
      "import type { Two } from './two'; export type One = { two: Two }",
    'two.ts':
      "import type { One } from './one'; export type Two = { one: One }",
  }
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = join(cwd, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, source)
    }
    const result = spawnSync(
      resolve('node_modules/.bin/depcruise'),
      [
        '--config',
        resolve('.dependency-cruiser.cjs'),
        '--output-type',
        'json',
        '.',
      ],
      { cwd, encoding: 'utf8' },
    )
    const { violations } = JSON.parse(result.stdout).summary
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: expect.objectContaining({ name: 'no-circular' }),
        }),
        ...[
          'app.ts',
          'packages/shared.ts',
          'packages/a/index.test.ts',
          'packages/a/lib/unit.spec.tsx',
          'packages/b/index.ts',
          'packages/b/tests/unit.test.ts',
          'packages/b/tests/root.test.ts',
        ].map((from) => expect.objectContaining({ from })),
      ]),
    )
    expect(violations).toHaveLength(8)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
