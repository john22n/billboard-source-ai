import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import {
  getLeadNoteDelivery,
  claimLeadNoteRetry,
  finishLeadNoteRetry,
} from '@/lib/dal'
import { deliverLeadNote, noteHash } from '@/lib/nutshell-notes'
import { scheduleTranscriptCapture } from '@/lib/lead-transcript-capture'

export async function POST(request: Request) {
  const session = await getSession()
  if (!session)
    return NextResponse.json(
      { error: 'Please sign in again.' },
      { status: 401 },
    )
  const input = z
    .object({
      leadId: z.number().int().positive().max(2147483647),
      text: z.string().min(1).max(2_000_000),
    })
    .strict()
    .safeParse(await request.json().catch(() => null))
  if (!input.success)
    return NextResponse.json(
      { error: 'Invalid note recovery request.' },
      { status: 400 },
    )
  const { leadId, text } = input.data
  try {
    const previous = await getLeadNoteDelivery(leadId, session.userId)
    if (!previous || previous.contentHash !== noteHash(text))
      return NextResponse.json(
        { error: 'Recover only the original note on your created lead.' },
        { status: 403 },
      )
    const credentials = Buffer.from(
      `${session.email}:${serverConfig.nutshell.requireApiKey()}`,
    ).toString('base64')
    const claim = await claimLeadNoteRetry(leadId, session.userId, previous)
    if (previous.state === 'rejected' && !claim)
      return NextResponse.json(
        { error: 'Another recovery is in progress. Check again.' },
        { status: 409 },
      )
    const noteDelivery = await deliverLeadNote(
      leadId,
      text,
      credentials,
      previous,
      !!claim,
    )
    // A read-only check must not overwrite an in-flight attempt's result.
    if (claim || noteDelivery.state === 'verified')
      await finishLeadNoteRetry(
        leadId,
        session.userId,
        claim ?? previous,
        noteDelivery,
      )
    if (noteDelivery.state === 'verified') scheduleTranscriptCapture(leadId)
    return NextResponse.json({
      success: true,
      leadId,
      noteDelivery,
      noteRecovery: noteDelivery.state === 'verified' ? undefined : input.data,
    })
  } catch {
    return NextResponse.json(
      {
        error:
          'Note recovery unavailable. The lead already exists; do not resubmit it.',
      },
      { status: 503 },
    )
  }
}
