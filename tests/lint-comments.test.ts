import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, matchesGlob, resolve } from 'node:path'
import { expect, test } from 'vitest'

test('checks extensionless shell entry points in CI and before commit', () => {
  const scratch = '.amp/in/orb-backup'
  mkdirSync(scratch, { recursive: true })
  const directory = mkdtempSync(join(scratch, 'lint-entrypoints-'))
  const paths = ['.agents/setup', '.agents/resume', '.husky/pre-commit']
  try {
    for (const folder of ['.agents', '.husky'])
      mkdirSync(join(directory, folder))
    for (const path of paths)
      writeFileSync(join(directory, path), '#!/bin/sh\necho ready # note\n')
    const result = spawnSync(
      process.execPath,
      [resolve('tests/lint-comments.mjs')],
      { cwd: directory, encoding: 'utf8' },
    )
    expect(result.status).toBe(1)
    const staged = JSON.parse(readFileSync('.lintstagedrc', 'utf8'))
    for (const path of paths) {
      expect(result.stderr).toContain(`${path}:2:`)
      expect(
        Object.entries(staged).some(
          ([pattern, command]) =>
            matchesGlob(path, pattern) &&
            command === 'node tests/lint-comments.mjs',
        ),
      ).toBe(true)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('reports script comments without flagging quoted text or shell syntax', () => {
  const scratch = '.amp/in/orb-backup'
  mkdirSync(scratch, { recursive: true })
  const directory = mkdtempSync(join(scratch, 'lint-comments-'))
  const shell = join(directory, 'example.sh')
  const sql = join(directory, 'example.sql')
  const lint = () =>
    spawnSync(process.execPath, ['tests/lint-comments.mjs', shell, sql], {
      encoding: 'utf8',
    })
  try {
    const shellSource = '#!/bin/bash\necho "# $DOLLAR" ${name#prefix}\n'
    const sqlSource = "SELECT '--', $$/* literal */$$;\n"
    writeFileSync(shell, shellSource)
    writeFileSync(sql, sqlSource)
    expect(lint().status).toBe(0)

    writeFileSync(shell, shellSource + 'echo ok # note\n')
    writeFileSync(sql, sqlSource + 'SELECT 1; -- note\n/* block */')
    const result = lint()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`${shell}:3:`)
    expect(result.stderr).toContain(`${sql}:2:`)
    expect(result.stderr).toContain(`${sql}:3:`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
