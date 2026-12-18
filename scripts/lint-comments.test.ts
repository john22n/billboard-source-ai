import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('reports script comments without flagging quoted text or shell syntax', () => {
  const scratch = '.amp/in/orb-backup'
  mkdirSync(scratch, { recursive: true })
  const directory = mkdtempSync(join(scratch, 'lint-comments-'))
  const shell = join(directory, 'example.sh')
  const sql = join(directory, 'example.sql')
  const lint = () =>
    spawnSync(process.execPath, ['scripts/lint-comments.mjs', shell, sql], {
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
