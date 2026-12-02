import { NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import twilio from 'twilio'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { callTranscriptSchema } from '@/lib/call-assessment'
import {
  getCallAssessment,
  saveCallAssessment,
} from '@/lib/call-assessment-store'
import { processCallAssessments } from '@/lib/call-assessment-worker'

export const maxDuration = 120
const sid = z.string().regex(/^CA[0-9a-f]{32}$/i)
const inputSchema = z
  .object({ callSid: sid, transcript: callTranscriptSchema })
  .strict()

async function verifiedCallDates(callSid: string, email: string) {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const call = await twilio(accountSid, authToken).calls(callSid).fetch()
  // Use Twilio's server-side client leg, never a browser-supplied employee ID.
  if (
    call.to !== `client:${email}` ||
    !call.startTime ||
    !['completed', 'in-progress'].includes(call.status)
  )
    return null
  return { startedAt: call.startTime, endedAt: call.endTime ?? new Date() }
}

export async function POST(request: Request) {
  const session = await getSession()
  if (!session)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!serverConfig.callAssessments.enabled)
    return NextResponse.json({ error: 'Assessments disabled' }, { status: 404 })
  const body = await request.text()
  if (body.length > 500_000)
    return NextResponse.json({ error: 'Transcript too large' }, { status: 413 })
  let input: z.infer<typeof inputSchema>
  try {
    input = inputSchema.parse(JSON.parse(body))
  } catch {
    return NextResponse.json(
      { error: 'Invalid call transcript' },
      { status: 400 },
    )
  }
  try {
    const existing = await getCallAssessment(session.userId, input.callSid)
    if (existing)
      return NextResponse.json({ status: existing.status }, { status: 202 })
    const dates = await verifiedCallDates(input.callSid, session.email)
    if (!dates) {
      return NextResponse.json(
        { error: 'Call does not belong to this user' },
        { status: 403 },
      )
    }
    const saved = await saveCallAssessment({
      callSid: input.callSid,
      userId: session.userId,
      ...dates,
      transcript: input.transcript,
    })
    if (!saved)
      return NextResponse.json(
        { error: 'Call ownership conflict' },
        { status: 409 },
      )
    waitUntil(
      processCallAssessments(input.callSid).catch(() =>
        console.error('Call assessment processing deferred to cron'),
      ),
    )
    return NextResponse.json({ status: saved.status }, { status: 202 })
  } catch {
    return NextResponse.json(
      { error: 'Could not save call assessment' },
      { status: 503 },
    )
  }
}

export async function GET(request: Request) {
  const session = await getSession()
  if (!session)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!serverConfig.callAssessments.enabled)
    return NextResponse.json({ error: 'Assessments disabled' }, { status: 404 })
  const callSid = sid.safeParse(
    new URL(request.url).searchParams.get('callSid'),
  )
  if (!callSid.success)
    return NextResponse.json({ error: 'Invalid call' }, { status: 400 })
  const row = await getCallAssessment(session.userId, callSid.data)
  if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(row, {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}
