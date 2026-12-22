import OpenAI from 'openai'
import { serverConfig } from '@/lib/config'
import { fileOptions, liveSession } from './config'
import { recordedEvidence } from './integrity'

export function createLiveTranscriptionToken(apiKey: string, request = fetch) {
  return request('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ session: liveSession }),
  })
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
