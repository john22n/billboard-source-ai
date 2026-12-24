import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { createPendingLog } from '@/lib/dal'
import { createLiveTranscriptionToken } from '@/packages/call-transcription/server'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'
import { rateLimit } from '@/lib/rate-limit'

export async function GET(request: Request) {
  try {
    const session = await getSession()
    if (!session?.userId) {
      return NextResponse.json(
        { error: 'Unauthorized - Please log in' },
        { status: 401 },
      )
    }
    const attempt = await rateLimit('openai-token', session.userId, 10, 60)
    if (!attempt.allowed) {
      return NextResponse.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(attempt.retryAfterSeconds) },
        },
      )
    }

    const openaiApiKey = serverConfig.openai.requireApiKey()

    const speaker = new URL(request.url).searchParams.get('speaker')
    const token = await createLiveTranscriptionToken(
      openaiApiKey,
      speaker === 'caller' ? 'caller' : 'agent',
    )

    if (!token) {
      return NextResponse.json(
        { error: 'Failed to generate token' },
        { status: 502 },
      )
    }

    const logEntry = await createPendingLog(
      session.userId,
      token.sessionId,
      token.model,
    )

    return NextResponse.json({
      value: token.value,
      session_id: token.sessionId,
      logId: logEntry.id,
      model: token.model,
      expires_at: token.expiresAt,
    })
  } catch (error) {
    if (isMissingConfig(error)) {
      return NextResponse.json(configErrorResponseBody(error), { status: 500 })
    }
    console.error('Token generation failed')
    return NextResponse.json(
      { error: 'Failed to generate token' },
      { status: 500 },
    )
  }
}
