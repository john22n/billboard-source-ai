import { deliverTranscripts } from '@/packages/call-transcription/delivery'
import { runTranscriptionWorker } from '../transcription-worker'

export const maxDuration = 60

export function GET(request: Request) {
  return runTranscriptionWorker(request, deliverTranscripts)
}
