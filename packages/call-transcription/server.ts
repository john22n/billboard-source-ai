import { fileOptions, liveSession } from './lib/config'
import { recordedEvidence } from './lib/integrity'

export { sellerBrands } from './lib/config'
export { sanitizeCallTranscript } from './lib/integrity'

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

export async function transcribeRecordedCall(
  file: File,
  upload: (options: typeof fileOptions & { file: File }) => Promise<Recording>,
) {
  const result = await upload({ file, ...fileOptions })
  const durationSeconds =
    (result.usage && 'seconds' in result.usage
      ? result.usage.seconds
      : undefined) ?? result.duration
  return { ...recordedEvidence(result.text), durationSeconds, segments: [] }
}
