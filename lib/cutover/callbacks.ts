import { createHash, timingSafeEqual } from 'node:crypto'
import twilio from 'twilio'
import { z } from 'zod'
import type { CallbackStore } from './storage'

const asyncTwilio = new Set([
  '/api/twilio-status',
  '/api/taskrouter/events',
  '/api/taskrouter/client-status',
  '/api/taskrouter/voicemail-transcription',
  '/api/twilio/voicemail-ai-recording',
])
const controlTwilio = new Set(
  [
    'assignment',
    'call-complete',
    'cell-screen',
    'cell-screen-accept',
    'enqueue-complete',
    'overflow',
    'retry-or-overflow',
    'simultaneous-dial',
    'simultaneous-dial-complete',
    'voicemail',
    'voicemail-complete',
    'wait',
  ].map((path) => `/api/taskrouter/${path}`),
)
controlTwilio.add('/api/twilio-inbound')
export const isCallbackPath = (path: string) =>
  path === '/api/webhooks/nutshell' ||
  asyncTwilio.has(path) ||
  controlTwilio.has(path)

export function matchesSecret(provided: string, expected?: string) {
  if (!expected || expected.length < 32) return false
  const hash = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(hash(provided), hash(expected))
}

export function replayAuthorized(request: Request) {
  if (new URL(request.url).pathname !== '/api/admin/cutover/replay')
    return false
  const config = z
    .object({
      CUTOVER_MAINTENANCE: z.literal('true'),
      CUTOVER_REPLAY_ENABLED: z.literal('true'),
      CUTOVER_REPLAY_SECRET: z.string().min(32),
    })
    .safeParse(process.env)
  return (
    config.success &&
    matchesSecret(
      request.headers.get('authorization') ?? '',
      `Bearer ${config.data.CUTOVER_REPLAY_SECRET}`,
    )
  )
}

export const maintenanceResponse = () =>
  new Response('Temporarily unavailable during database maintenance.', {
    status: 503,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' },
  })

async function boundedBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 1024 * 1024) {
        await reader.cancel()
        throw new RangeError('Body too large')
      }
      chunks.push(part.value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}

const envelope = z.object({
  events: z
    .array(
      z.object({ payloadType: z.string(), action: z.string() }).passthrough(),
    )
    .max(1000),
})
const lead = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}-events$/),
  links: z.object({
    payloads: z
      .array(z.string().regex(/^[1-9]\d{0,19}-leads$/))
      .min(1)
      .max(1000),
  }),
})
async function captureNutshell(
  request: Request,
  store: CallbackStore,
  secret?: string,
) {
  const tokens = new URL(request.url).searchParams.getAll('token')
  if (!secret || secret.length < 32) return maintenanceResponse()
  if (tokens.length !== 1 || !matchesSecret(tokens[0], secret))
    return new Response(null, { status: 401 })
  const parsed = envelope.parse(JSON.parse(await boundedBody(request)))
  const rows = parsed.events
    .filter(
      (event) => event.payloadType === 'leads' && event.action === 'create',
    )
    .flatMap((event) => {
      const value = lead.parse(event)
      return value.links.payloads.map((leadId) => ({
        eventId: value.id,
        leadId,
      }))
    })
  if (rows.length > 1000) throw new RangeError('Too many references')
  await store.capture({ provider: 'nutshell', rows })
  return Response.json(
    { captured: rows.length },
    { status: 202, headers: { 'Cache-Control': 'no-store' } },
  )
}

async function captureTwilio(
  request: Request,
  store: CallbackStore,
  secret?: string,
) {
  const signature = request.headers.get('X-Twilio-Signature')
  if (!secret) return maintenanceResponse()
  if (!signature) return new Response(null, { status: 403 })
  const body = await boundedBody(request)
  const params: Record<string, string | string[]> = Object.create(null)
  for (const [key, value] of new URLSearchParams(body)) {
    const previous = params[key]
    params[key] =
      previous === undefined
        ? value
        : [...(Array.isArray(previous) ? previous : [previous]), value]
  }
  if (!twilio.validateRequest(secret, signature, request.url, params))
    return new Response(null, { status: 403 })
  const url = new URL(request.url)
  // Retain operational callback context, never bearer/bypass query credentials.
  const query = [...url.searchParams].filter(([key]) =>
    [
      'taskSid',
      'workspaceSid',
      'reservationSid',
      'workerSid',
      'queueTime',
      'leg',
      'callSid',
      'callerFrom',
      'clientIdentity',
      'cellPhone',
    ].includes(key),
  )
  await store.capture({ provider: 'twilio', path: url.pathname, query, body })
  // A durable receipt cannot answer TwiML/TaskRouter control instructions.
  return asyncTwilio.has(url.pathname)
    ? new Response(null, { status: 204 })
    : maintenanceResponse()
}

export async function captureCallback(
  request: Request,
  store: CallbackStore,
  secrets: { nutshell?: string; twilio?: string },
) {
  const path = new URL(request.url).pathname
  if (request.method !== 'POST' || !isCallbackPath(path))
    return maintenanceResponse()
  try {
    return path === '/api/webhooks/nutshell'
      ? await captureNutshell(request, store, secrets.nutshell)
      : await captureTwilio(request, store, secrets.twilio)
  } catch (error) {
    if (error instanceof RangeError) return new Response(null, { status: 413 })
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return new Response(null, { status: 400 })
    return maintenanceResponse()
  }
}
