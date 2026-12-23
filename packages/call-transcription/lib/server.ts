import OpenAI from 'openai'
import { z } from 'zod'
import { aiModels } from '@/lib/ai-models'
import { serverConfig } from '@/lib/config'
import { fileOptions, liveSession, type Speaker } from './config'
import { recordedEvidence } from './integrity'

const clientSecret = z.object({
  value: z.string().trim().min(1),
  session: z.object({ id: z.string().optional() }).optional(),
  id: z.string().optional(),
  expires_at: z.number().optional(),
})

export async function createLiveTranscriptionToken(
  apiKey: string,
  speaker: Speaker = 'agent',
  request = fetch,
) {
  const response = await request(
    'https://api.openai.com/v1/realtime/client_secrets',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ session: liveSession(speaker) }),
    },
  ).catch(() => null)
  if (!response?.ok) return null
  const { data } = clientSecret.safeParse(
    await response.json().catch(() => null),
  )
  if (!data) return null
  return {
    value: data.value,
    sessionId: data.session?.id || data.id || 'unknown',
    expiresAt: data.expires_at,
    model: aiModels.transcription,
  }
}

type Recording = {
  text: string
  usage?: { seconds?: number } | { type: 'tokens' }
  duration?: number
}

type Upload = (
  options: typeof fileOptions & { file: File },
) => Promise<Recording>

const uploadRecording: Upload = (options) => {
  const client = new OpenAI({ apiKey: serverConfig.openai.requireApiKey() })
  return client.audio.transcriptions.create(options)
}

export async function transcribeRecordedCall(
  file: File,
  upload: Upload = uploadRecording,
) {
  const result = await upload({ file, ...fileOptions })
  const durationSeconds =
    (result.usage && 'seconds' in result.usage
      ? result.usage.seconds
      : undefined) ?? result.duration
  return { ...recordedEvidence(result.text), durationSeconds, segments: [] }
}
