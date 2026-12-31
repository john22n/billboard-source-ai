import { finalizeTwilioTranscriptions } from '@/packages/call-transcription/server'
import { runTranscriptionWorker } from '../transcription-worker'

export const maxDuration = 60

export function GET(request: Request) {
  return runTranscriptionWorker(request, finalizeTwilioTranscriptions)
}
