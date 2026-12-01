import { createHash } from 'node:crypto'
import { z } from 'zod'

const reference = z
  .object({
    eventId: z.string().regex(/^[1-9]\d{0,19}-events$/),
    leadId: z.string().regex(/^[1-9]\d{0,19}-leads$/),
  })
  .strict()
export const callbackPayload = z.discriminatedUnion('provider', [
  z
    .object({
      provider: z.literal('nutshell'),
      rows: z.array(reference).max(1000),
    })
    .strict(),
  z
    .object({
      provider: z.literal('twilio'),
      path: z.string().startsWith('/api/'),
      query: z.array(z.tuple([z.string(), z.string()])),
      body: z.string().max(1024 * 1024),
    })
    .strict(),
])
export type CallbackPayload = z.infer<typeof callbackPayload>
const record = z
  .object({
    version: z.literal(1),
    receivedAt: z.string().datetime(),
    payload: callbackPayload,
  })
  .strict()
const digest = (payload: CallbackPayload) =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex')
const bucket = 'billboard-prod-cutover-callbacks-789243463553'
const root = `https://storage.googleapis.com/storage/v1/b/${bucket}/o`

/** Append-only storage outside both application databases. No delete/update API. */
export class CallbackStore {
  private prefix: string
  constructor(
    run: string,
    private token: () => Promise<string>,
    private fetcher: typeof fetch = fetch,
  ) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/.test(run))
      throw new Error('Invalid cutover run')
    this.prefix = `cutover/${run}/`
  }

  private async request(url: string, init?: RequestInit) {
    return this.fetcher(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await this.token()}`,
      },
    })
  }

  private name(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid callback ID')
    return `${this.prefix}captures/${id}.json`
  }

  private async create(name: string, value: unknown) {
    const url = new URL(
      `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`,
    )
    url.search = new URLSearchParams({
      uploadType: 'media',
      name,
      ifGenerationMatch: '0',
    }).toString()
    const response = await this.request(url.toString(), {
      method: 'POST',
      body: JSON.stringify(value),
    })
    if (!response.ok && response.status !== 412)
      throw new Error('Callback storage unavailable')
    return response.status !== 412
  }

  async capture(input: CallbackPayload) {
    try {
      const payload = callbackPayload.parse(input)
      const id = digest(payload)
      await this.create(this.name(id), {
        version: 1,
        receivedAt: new Date().toISOString(),
        payload,
      })
      // Verify even a precondition failure represents the exact durable payload,
      // not a corrupt or foreign object. Lost upload responses remain failures.
      await this.read(id)
      return id
    } catch {
      // Storage/auth/record errors are unavailable storage, not bad sender input.
      throw new Error('Callback storage unavailable')
    }
  }

  async read(id: string) {
    const response = await this.request(
      `${root}/${encodeURIComponent(this.name(id))}?alt=media`,
    )
    if (!response.ok) throw new Error('Callback read unavailable')
    const value = record.parse(await response.json())
    if (digest(value.payload) !== id)
      throw new Error('Callback integrity mismatch')
    return value
  }

  async list(pageToken?: string) {
    const query = new URLSearchParams({
      prefix: `${this.prefix}captures/`,
      maxResults: '100',
    })
    if (pageToken) query.set('pageToken', pageToken)
    const response = await this.request(`${root}?${query}`)
    if (!response.ok) throw new Error('Callback listing unavailable')
    const page = z
      .object({
        items: z.array(z.object({ name: z.string() })).optional(),
        nextPageToken: z.string().optional(),
      })
      .parse(await response.json())
    const prefix = `${this.prefix}captures/`
    const ids = (page.items ?? []).map(({ name }) => {
      if (
        !name.startsWith(prefix) ||
        !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length))
      )
        throw new Error('Unexpected callback object')
      return name.slice(prefix.length, -5)
    })
    return { ids, nextPageToken: page.nextPageToken }
  }

  async markReplayed(id: string) {
    this.name(id)
    await this.create(`${this.prefix}replayed/${id}.json`, {
      replayedAt: new Date().toISOString(),
    })
  }
}
