import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { recoverLeadNote } from '@/lib/nutshell-notes'

export const runtime = 'nodejs'
export const maxDuration = 60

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
    const credentials = Buffer.from(
      `${session.email}:${serverConfig.nutshell.requireApiKey()}`,
    ).toString('base64')
    const outcome = await recoverLeadNote({
      leadId,
      userId: session.userId,
      text,
      credentials,
    })
    if (outcome.status === 'forbidden')
      return NextResponse.json(
        { error: 'Recover only the original note on your created lead.' },
        { status: 403 },
      )
    if (outcome.status === 'conflict')
      return NextResponse.json(
        { error: 'Another recovery is in progress. Check again.' },
        { status: 409 },
      )
    return NextResponse.json({
      success: true,
      leadId,
      noteDelivery: outcome.noteDelivery,
      noteRecovery:
        outcome.noteDelivery.state === 'verified' ? undefined : input.data,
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
