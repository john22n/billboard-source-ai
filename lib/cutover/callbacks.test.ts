import { expect, test } from 'vitest'
import twilio from 'twilio'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { Client } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import * as schema from '@/db/schema'

// Only the remote object-store transport is replaced. Each client is stateless;
// the service retains objects across capture/replay client replacements.
function bucket() {
  const objects = new Map<string, string>()
  let fail = false
  const fetcher: typeof fetch = async (input, init) => {
    if (fail) return new Response(null, { status: 503 })
    const url = new URL(String(input))
    if (init?.method === 'POST') {
      expect(url.searchParams.get('ifGenerationMatch')).toBe('0')
      const name = url.searchParams.get('name')!
      if (objects.has(name)) return new Response(null, { status: 412 })
      objects.set(name, String(init.body))
      return Response.json({ name })
    }
    if (url.pathname.endsWith('/o')) {
      return Response.json({
        items: [...objects.keys()]
          .filter((name) => name.startsWith(url.searchParams.get('prefix')!))
          .map((name) => ({ name })),
      })
    }
    const name = decodeURIComponent(url.pathname.split('/o/')[1])
    const body = objects.get(name)
    return new Response(body ?? null, { status: body ? 200 : 404 })
  }
  return {
    fetcher,
    objects,
    fail: () => {
      fail = true
    },
  }
}

const secret = 'synthetic-nutshell-secret-'.repeat(2)
const secrets = { nutshell: secret, twilio: 'synthetic-twilio' }
function nutshell(token = secret) {
  return new Request(`https://app.test/api/webhooks/nutshell?token=${token}`, {
    method: 'POST',
    body: JSON.stringify({
      events: [
        {
          id: '81-events',
          payloadType: 'leads',
          action: 'create',
          links: { payloads: ['42-leads', '19-leads'] },
          customer: 'Do not archive this',
        },
      ],
    }),
  })
}

test('authenticates and durably captures duplicate callbacks without credentials or embedded customer data', async () => {
  const entry = './callbacks'
  const storage = './storage'
  const { captureCallback } = await import(entry)
  const { CallbackStore } = await import(storage)
  const remote = bucket()
  const store = () =>
    new CallbackStore('rehearsal-1', async () => 'synthetic', remote.fetcher)
  expect(
    (await captureCallback(nutshell('wrong'), store(), secrets)).status,
  ).toBe(401)
  expect(remote.objects.size).toBe(0)
  const responses = await Promise.all([
    captureCallback(nutshell(), store(), secrets),
    captureCallback(nutshell(), store(), secrets),
  ])
  expect(responses.map((response: Response) => response.status)).toEqual([
    202, 202,
  ])
  expect(remote.objects.size).toBe(1)
  expect([...remote.objects.values()].join()).not.toContain(secret)
  expect([...remote.objects.values()].join()).not.toContain(
    'Do not archive this',
  )
  expect((await store().list()).ids).toHaveLength(1)
  remote.fail()
  expect((await captureCallback(nutshell(), store(), secrets)).status).toBe(503)
  const empty = new Request(nutshell().url, {
    method: 'POST',
    body: '{"events":[]}',
  })
  expect((await captureCallback(empty, store(), secrets)).status).toBe(503)
})

test('refuses malformed and oversized input and never acknowledges a corrupt durable object', async () => {
  const { CallbackStore } = await import('./storage')
  const { captureCallback } = await import('./callbacks')
  const remote = bucket()
  const store = new CallbackStore(
    'rehearsal-1',
    async () => 'synthetic',
    remote.fetcher,
  )
  const url = nutshell().url
  for (const [body, status] of [
    ['{"events":', 400],
    ['x'.repeat(1024 * 1024 + 1), 413],
  ] as const) {
    expect(
      (
        await captureCallback(
          new Request(url, { method: 'POST', body }),
          store,
          secrets,
        )
      ).status,
    ).toBe(status)
  }
  expect(remote.objects.size).toBe(0)
  await captureCallback(nutshell(), store, secrets)
  const name = [...remote.objects.keys()][0]
  remote.objects.set(name, '{"invalid":true}')
  expect((await captureCallback(nutshell(), store, secrets)).status).toBe(503)
})

test('preserves authenticated Twilio callbacks but never claims a call-control request was handled', async () => {
  const entry = './callbacks'
  const storage = './storage'
  const { captureCallback } = await import(entry)
  const { CallbackStore } = await import(storage)
  const remote = bucket()
  const store = new CallbackStore(
    'rehearsal-1',
    async () => 'synthetic',
    remote.fetcher,
  )
  for (const [path, expected] of [
    ['/api/twilio-status', 204],
    ['/api/taskrouter/assignment', 503],
  ] as const) {
    const url = `https://app.test${path}?x-vercel-protection-bypass=sensitive&taskSid=WTsynthetic`
    const params = { CallSid: 'CAsynthetic', CallStatus: 'completed' }
    const request = new Request(url, {
      method: 'POST',
      body: new URLSearchParams(params),
      headers: {
        'X-Twilio-Signature': twilio.getExpectedTwilioSignature(
          secrets.twilio,
          url,
          params,
        ),
      },
    })
    expect((await captureCallback(request, store, secrets)).status).toBe(
      expected,
    )
  }
  expect(remote.objects.size).toBe(2)
  expect([...remote.objects.values()].join()).not.toContain('sensitive')
})

test.runIf(process.env.BILLBOARD_CUTOVER_TEST === '1')(
  'replays after a lost receipt without resetting processed or cleared state, and refuses Twilio replay',
  async () => {
    const replayEntry = './replay'
    const { replayCapturedCallback } = await import(replayEntry)
    const { CallbackStore } = await import('./storage')
    const { captureCallback } = await import('./callbacks')
    mkdirSync(resolve('.amp/in/orb-backup'), { recursive: true })
    const directory = mkdtempSync(resolve('.amp/in/orb-backup/cutover-'))
    execFileSync(
      'initdb',
      ['-D', directory, '-U', 'postgres', '-A', 'trust', '--no-locale'],
      { stdio: 'pipe' },
    )
    execFileSync(
      'pg_ctl',
      [
        '-D',
        directory,
        '-l',
        join(directory, 'server.log'),
        '-o',
        `-h '' -k ${directory}`,
        '-w',
        'start',
      ],
      { stdio: 'pipe' },
    )
    const client = new Client({
      host: directory,
      user: 'postgres',
      database: 'postgres',
    })
    try {
      await client.connect()
      await client.query(`CREATE TABLE nutshell_webhook_inbox (
      id serial primary key, event_id varchar(80), lead_id varchar(80), origin varchar(20) default 'webhook', status varchar(20) default 'pending',
      received_at timestamptz default now(), attempts int default 0, next_attempt_at timestamptz default now(), last_reason varchar(80), UNIQUE(event_id,lead_id));
      CREATE TABLE lead_notifications(id text primary key, cleared_at timestamptz);
      INSERT INTO lead_notifications VALUES ('19-leads','2026-12-01T12:00:00Z');
      INSERT INTO nutshell_webhook_inbox(event_id,lead_id,status,attempts) VALUES ('81-events','19-leads','processed',4)`)
      const db = drizzle({ client, schema, casing: 'snake_case' })
      const remote = bucket()
      const first = new CallbackStore(
        'rehearsal-1',
        async () => 'synthetic',
        remote.fetcher,
      )
      await captureCallback(nutshell(), first, secrets)
      const {
        ids: [id],
      } = await first.list()
      const interrupted = new CallbackStore(
        'rehearsal-1',
        async () => 'synthetic',
        async (url, init) => {
          if (
            new URL(String(url)).searchParams
              .get('name')
              ?.includes('/replayed/')
          )
            throw new Error('lost receipt response')
          return remote.fetcher(url, init)
        },
      )
      await expect(
        replayCapturedCallback(id, interrupted, db),
      ).rejects.toThrow()
      // A replacement process/client retries the same durable object. SQL must
      // already contain the batch despite the missing object-store receipt.
      const replacement = new CallbackStore(
        'rehearsal-1',
        async () => 'synthetic',
        remote.fetcher,
      )
      await Promise.all([
        replayCapturedCallback(id, replacement, db),
        replayCapturedCallback(id, replacement, db),
      ])
      expect(
        (
          await client.query(
            'SELECT lead_id,status,attempts,origin FROM nutshell_webhook_inbox ORDER BY lead_id',
          )
        ).rows,
      ).toEqual([
        {
          lead_id: '19-leads',
          status: 'processed',
          attempts: 4,
          origin: 'webhook',
        },
        {
          lead_id: '42-leads',
          status: 'pending',
          attempts: 0,
          origin: 'discovery',
        },
      ])
      expect(
        (
          await client.query(
            "SELECT cleared_at::text FROM lead_notifications WHERE id='19-leads'",
          )
        ).rows[0].cleared_at,
      ).toBe('2026-12-01 12:00:00+00')
      const twilioId = await replacement.capture({
        provider: 'twilio',
        path: '/api/taskrouter/events',
        query: [],
        body: 'EventType=worker.activity.update',
      })
      expect(await replayCapturedCallback(twilioId, replacement, db)).toEqual({
        outcome: 'manual-review-required',
      })
      expect(
        (
          await client.query(
            'SELECT count(*)::int AS count FROM nutshell_webhook_inbox',
          )
        ).rows[0].count,
      ).toBe(2)
    } finally {
      await client.end()
      execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
        stdio: 'pipe',
      })
    }
  },
)
