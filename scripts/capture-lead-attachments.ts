import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { Pool } from 'pg'
import { z } from 'zod'
import { createAttachmentCapture } from '../lib/lead-attachment-capture'

/** Deliberately no DATABASE_URL fallback, shared-DB migrations, or scheduling. */
export async function captureLocalAttachments(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: { scope: { type: 'string' } },
    allowPositionals: false,
  })
  const host = process.env.LEAD_CAPTURE_PG_SOCKET
  if (process.env.LEAD_CAPTURE_LOCAL !== '1' || !host || !isAbsolute(host)) {
    throw new Error(
      'Local capture requires LEAD_CAPTURE_LOCAL=1 and an absolute PostgreSQL socket directory',
    )
  }
  if (!values.scope)
    throw new Error('An explicit --scope JSON file is required')
  const accountId = z
    .string()
    .min(1)
    .parse(process.env.NUTSHELL_CAPTURE_ACCOUNT_ID)
  const email = z.string().email().parse(process.env.NUTSHELL_INTEGRATION_EMAIL)
  const apiKey = z.string().min(1).parse(process.env.NUTSHELL_API_KEY)
  const encodedKey = z
    .string()
    .regex(/^[A-Za-z0-9+/]{43}=$/)
    .parse(process.env.LEAD_CAPTURE_ENCRYPTION_KEY)
  const scope: unknown = JSON.parse(await readFile(values.scope, 'utf8'))
  const { leadId } = z
    .object({ leadId: z.number().int().positive() })
    .parse(scope)
  const pool = new Pool({
    host,
    database: 'billboard_capture_local',
    user: process.env.LEAD_CAPTURE_PG_USER || 'postgres',
    max: 2,
  })
  try {
    const capture = createAttachmentCapture({
      pool,
      accountId,
      credentials: Buffer.from(`${email}:${apiKey}`).toString('base64'),
      encryptionKey: Buffer.from(encodedKey, 'base64'),
      allowedLeadIds: [leadId],
    })
    const result = await capture.capture(scope)
    // No body, filename, credential, or original document output in terminal logs.
    console.log(JSON.stringify(result))
    if (result.state !== 'completed') process.exitCode = 1
    return result
  } finally {
    await pool.end()
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  captureLocalAttachments().catch(() => {
    console.error(
      'Local attachment capture failed. Check configuration and the local capture-run log; no secrets are logged.',
    )
    process.exitCode = 1
  })
}
