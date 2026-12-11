import { z } from 'zod'
import { getPgPool } from '@/db'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { AnalysisError } from '@/lib/lead-evidence-analysis'
import { createEvidenceComparison } from '@/lib/lead-evidence-comparison'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const headers = { 'Cache-Control': 'no-store' }

function validateRequest(request: Request) {
  const origin = request.headers.get('origin')
  if (origin && origin !== new URL(request.url).origin)
    throw new AnalysisError(403, 'Forbidden')
  if (
    request.headers.get('content-type')?.split(';')[0].trim() !==
    'application/json'
  )
    throw new AnalysisError(415, 'JSON required')
}

async function selectionBody(request: Request) {
  validateRequest(request)
  const reader = bodyReader(request)
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 20000) {
        await reader.cancel()
        throw new AnalysisError(413, 'Request too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return parseSelection(Buffer.concat(chunks).toString('utf8'))
}

function bodyReader(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) throw new AnalysisError(400, 'Invalid request')
  return reader
}

function parseSelection(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new AnalysisError(400, 'Invalid JSON')
  }
}

async function authorizedSession() {
  const session = await getSession()
  if (session?.role !== 'admin' || !session.userId)
    throw new AnalysisError(403, 'Forbidden')
  return session
}

function configuredAccount() {
  const { accountId, encryptionKey } = serverConfig.transcriptCapture
  if (!accountId || !encryptionKey)
    throw new AnalysisError(503, 'Analysis unavailable')
  return { accountId, encryptionKey }
}

function failure(error: unknown) {
  if (error instanceof AnalysisError)
    return Response.json(
      { error: error.message },
      { status: error.status, headers },
    )
  if (error instanceof z.ZodError)
    return Response.json(
      { error: 'Invalid comparison request' },
      { status: 400, headers },
    )
  return Response.json(
    { error: 'Analysis unavailable' },
    { status: 503, headers },
  )
}

/** POST selects a read-only report; it stores no selection or customer evidence. */
export async function POST(request: Request) {
  try {
    const session = await authorizedSession()
    const input = await selectionBody(request)
    const { accountId, encryptionKey } = configuredAccount()
    const report = await createEvidenceComparison(
      {
        pool: await getPgPool(),
        accountId,
        encryptionKey: Buffer.from(encryptionKey, 'base64'),
        reviewerId: session.userId,
      },
      input,
    )
    return Response.json(report, { headers })
  } catch (error) {
    return failure(error)
  }
}
