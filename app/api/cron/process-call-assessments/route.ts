import { NextResponse } from 'next/server'
import { serverConfig } from '@/lib/config'
import { processCallAssessments } from '@/lib/call-assessment-worker'

export const maxDuration = 240

export async function GET(request: Request) {
  const secret = serverConfig.cron.requireSecret()
  if (request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return NextResponse.json({ processed: await processCallAssessments() })
}
