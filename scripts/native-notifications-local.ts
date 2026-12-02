import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { Pool } from 'pg'
import { databaseUrl, userId } from '../tests/end-to-end/environment'

const [mode, id, label] = process.argv.slice(2)
if (mode === 'serve') {
  // Reuse the credential-stripped Playwright server environment and disposable DB.
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  process.env.TMPDIR = `${process.cwd()}/.amp/in/orb-backup`
  const { default: setup } = await import('../tests/end-to-end/setup')
  const { default: config } = await import('../playwright.config')
  await setup()
  const server = config.webServer as { env: Record<string, string> }
  const child = spawn(
    'pnpm',
    ['exec', 'next', 'dev', '--webpack', '--port', '3100'],
    { env: { ...server.env, NODE_ENV: 'development' }, stdio: 'inherit' },
  )
  const stop = () => {
    child.kill('SIGTERM')
    // Attempt setup's exit cleanup without waiting on the pnpm wrapper.
    // A supervisor may terminate the group before cleanup finishes.
    process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  child.on('error', (error) => {
    console.error(error)
    process.exit(1)
  })
  child.on('exit', (code) => process.exit(code ?? 1))
} else if (mode === 'seed') {
  if (!/^\d+$/.test(id ?? '') || !/^[a-zA-Z0-9-]+$/.test(label ?? ''))
    throw new Error(
      'seed requires a numeric ID and unique letters/digits/hyphens label',
    )
  // No environment override: this port/database is owned by the local test setup.
  const pool = new Pool({ connectionString: databaseUrl })
  try {
    const title = `AMP MAC TEST — ${label}`
    await pool.query(
      `INSERT INTO lead_notifications(id, recipient_id, assignee_id, assignee_email,
        assignment_event_id, company_name, lead_url, lead_created_at)
       VALUES($1,$2,'301-users','creative-studio@example.test',$3,$4,$5,now())`,
      [
        `${id}-leads`,
        userId,
        `${id}-events`,
        title,
        `http://localhost:3100/issues?nativeClick=${id}`,
      ],
    )
    console.log(
      JSON.stringify({ id: `${id}-leads`, title, insertedAt: Date.now() }),
    )
  } finally {
    await pool.end()
  }
} else {
  console.log(
    'Usage: pnpm exec tsx scripts/native-notifications-local.ts serve|seed <numeric-id> <unique-label>',
  )
  if (mode && mode !== '--help') process.exitCode = 1
}
