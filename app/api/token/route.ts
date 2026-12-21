import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { createPendingLog } from '@/lib/dal'
import { aiModels } from '@/lib/ai-models'
import { createLiveTranscriptionToken } from '@/packages/call-transcription/server'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'
import { rateLimit } from '@/lib/rate-limit'

export async function GET() {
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

    const response = await createLiveTranscriptionToken(openaiApiKey)

    if (!response.ok) {
      console.error('OpenAI token request failed with status:', response.status)
      return NextResponse.json(
        { error: 'Failed to generate token' },
        { status: 502 },
      )
    }

    const data = await response.json()
    const sessionId = data.session?.id || data.id || 'unknown'

    const logEntry = await createPendingLog(
      session.userId,
      sessionId,
      aiModels.transcription,
    )

    return NextResponse.json({
      value: data.value,
      session_id: sessionId,
      logId: logEntry.id,
      model: aiModels.transcription,
      expires_at: data.expires_at,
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
