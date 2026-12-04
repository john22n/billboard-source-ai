import { afterEach, expect, it, vi } from 'vitest'
const saved = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ role: 'admin' }) }))
vi.mock('@/lib/dal', () => ({ upsertNutshellLead: saved }))
import { POST } from './route'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('maps RPC Pending separately from Won and does not overwrite a lead after a failed detail fetch', async () => {
  vi.stubEnv('NUTSHELL_API_KEY', 'synthetic')
  const statuses = [1, 10, 11, 12]
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url: string, options: RequestInit) => {
      const { method, params } = JSON.parse(String(options.body))
      if (method === 'newSource') return Response.json({ result: { id: 50 } })
      if (method === 'findLeads')
        return Response.json({ result: [1, 2, 3, 4, 5].map((id) => ({ id })) })
      if (params.leadId === 5)
        return Response.json({ error: { message: 'Unavailable' } })
      return Response.json({
        result: {
          id: params.leadId,
          status: statuses[params.leadId - 1],
          value: { amount: 0, currency: 'USD' },
        },
      })
    }),
  )
  const response = await POST()
  const events = (await response.text())
    .split('\n\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)))
  expect(events.at(-1)).toMatchObject({ type: 'done', synced: 4, errors: 1 })
  expect(
    saved.mock.calls.map(([lead]) => [
      lead.nutshellLeadId,
      lead.status,
      lead.value,
    ]),
  ).toEqual([
    [1, 1, '0'],
    [2, 10, '0'],
    [3, 11, '0'],
    [4, 12, '0'],
  ])
})
