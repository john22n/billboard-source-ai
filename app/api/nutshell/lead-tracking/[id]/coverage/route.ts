import { z } from 'zod'
import { getPgPool } from '@/db'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { createAttachmentCapture } from '@/lib/lead-attachment-capture'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const headers = { 'Cache-Control': 'no-store' }
  const session = await getSession()
  if (session?.role !== 'admin')
    return Response.json({ error: 'Forbidden' }, { status: 403, headers })
  const leadId = z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().max(2147483647))
    .safeParse((await context.params).id)
  if (!leadId.success)
    return Response.json({ error: 'Invalid lead ID' }, { status: 400, headers })
  try {
    const config = serverConfig.transcriptCapture
    const capture = createAttachmentCapture({
      pool: await getPgPool(),
      accountId: config.accountId ?? '',
      encryptionKey: Buffer.from(config.encryptionKey ?? '', 'base64'),
      // This read never calls the provider and must not require live credentials.
      credentials: 'metadata-read-only',
      allowedLeadIds: [leadId.data],
    })
    return Response.json(await capture.coverage(leadId.data), { headers })
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'Lead was not created by this platform'
    )
      return Response.json(
        { error: 'Lead not eligible' },
        { status: 404, headers },
      )
    return Response.json(
      { error: 'Lead coverage unavailable' },
      { status: 503, headers },
    )
  }
}
