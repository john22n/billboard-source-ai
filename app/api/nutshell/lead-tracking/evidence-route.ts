import { z } from 'zod'
import { getPgPool } from '@/db'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { IneligibleLeadError } from '@/lib/lead-attachment-capture'
import { AnalysisError } from '@/lib/lead-analysis-error'

export type LeadContext = { params: Promise<{ id: string }> }
export const leadIdSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().max(2147483647))

export function json(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

export async function adminSession() {
  const session = await getSession()
  return session?.role === 'admin' ? session : null
}

export async function requireReviewerId() {
  const session = await adminSession()
  if (!session?.userId) throw new AnalysisError(403, 'Forbidden')
  return session.userId
}

export async function evidenceAccount(mode: 'analysis' | 'metadata') {
  const { accountId, encryptionKey } = serverConfig.transcriptCapture
  if (mode === 'analysis' && (!accountId || !encryptionKey))
    throw new AnalysisError(503, 'Analysis unavailable')
  return {
    pool: await getPgPool(),
    accountId: accountId ?? '',
    encryptionKey: Buffer.from(encryptionKey ?? '', 'base64'),
  }
}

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

export async function readJson(
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  validateRequest(request)
  const reader = request.body?.getReader()
  if (!reader) throw new AnalysisError(400, 'Invalid request')
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > maxBytes) {
        await reader.cancel()
        throw new AnalysisError(413, 'Request too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new AnalysisError(400, 'Invalid JSON')
  }
}

export function leadFailure(error: unknown, unavailable: string) {
  if (error instanceof IneligibleLeadError)
    return json({ error: 'Lead not eligible' }, 404)
  return json({ error: unavailable }, 503)
}

export function analysisFailure(
  error: unknown,
  route: 'analysis' | 'comparison',
) {
  if (error instanceof AnalysisError)
    return json({ error: error.message }, error.status)
  if (error instanceof z.ZodError)
    return json({ error: `Invalid ${route} request` }, 400)
  if (route === 'analysis') return leadFailure(error, 'Analysis unavailable')
  return json({ error: 'Analysis unavailable' }, 503)
}
