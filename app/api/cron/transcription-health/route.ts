import { reportTwilioSessions } from '@/packages/call-transcription/operations'

export async function GET() {
  return Response.json(reportTwilioSessions(), { status: 501 })
}
