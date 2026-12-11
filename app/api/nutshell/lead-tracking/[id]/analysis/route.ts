import { z } from 'zod'
import { getPgPool } from '@/db'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import {
  AnalysisError,
  createEvidenceAnalysis,
} from '@/lib/lead-evidence-analysis'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
type Context = { params: Promise<{ id: string }> }
const headers = { 'Cache-Control': 'no-store' }

function validateWriteRequest(request: Request) {
  if (
    request.headers.get('origin') &&
    request.headers.get('origin') !== new URL(request.url).origin
  )
    throw new AnalysisError(403, 'Forbidden')
  if (
    request.headers.get('content-type')?.split(';')[0].trim() !==
    'application/json'
  )
    throw new AnalysisError(415, 'JSON required')
}

async function readBody(request: Request) {
  validateWriteRequest(request)
  const reader = request.body?.getReader()
  if (!reader) throw new AnalysisError(400, 'Invalid request')
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    let result = await reader.read()
    while (!result.done) {
      bytes += result.value.length
      if (bytes > 400000) {
        await reader.cancel()
        throw new AnalysisError(413, 'Request too large')
      }
      chunks.push(result.value)
      result = await reader.read()
    }
  } finally {
    reader.releaseLock()
  }
  return parseJson(Buffer.concat(chunks).toString('utf8'))
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new AnalysisError(400, 'Invalid JSON')
  }
}

function failure(error: unknown) {
  if (error instanceof AnalysisError)
    return Response.json(
      { error: error.message },
      { status: error.status, headers },
    )
  if (error instanceof z.ZodError)
    return Response.json(
      { error: 'Invalid analysis request' },
      { status: 400, headers },
    )
  return unavailable(error)
}

function unavailable(error: unknown) {
  if (
    error instanceof Error &&
    error.message === 'Lead was not created by this platform'
  )
    return Response.json(
      { error: 'Lead not eligible' },
      { status: 404, headers },
    )
  return Response.json(
    { error: 'Analysis unavailable' },
    { status: 503, headers },
  )
}

async function handle(request: Request, context: Context, write: boolean) {
  try {
    const session = await authorizedSession()
    const leadId = z
      .string()
      .regex(/^[1-9]\d*$/)
      .transform(Number)
      .pipe(z.number().int().max(2147483647))
      .parse((await context.params).id)
    const config = configuredAccount()
    const analysis = createEvidenceAnalysis({
      pool: await getPgPool(),
      accountId: config.accountId,
      encryptionKey: Buffer.from(config.encryptionKey, 'base64'),
      leadId,
      reviewerId: session.userId,
    })
    if (!write) return Response.json(await analysis.read(), { headers })
    return Response.json(await analysis.write(await readBody(request)), {
      status: 201,
      headers,
    })
  } catch (error) {
    return failure(error)
  }
}
export async function GET(request: Request, context: Context) {
  return handle(request, context, false)
}
export async function POST(request: Request, context: Context) {
  return handle(request, context, true)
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
