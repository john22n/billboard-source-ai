import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createAttachmentCapture } from './lead-attachment-capture'

// Public importer/read boundary, synthetic provider responses, real disposable DB.
const enabled = process.env.BILLBOARD_ATTACHMENT_TEST === '1'
let directory: string
let pool: Pool
let started = false
const session = vi.hoisted(() => ({
  role: 'admin' as string | null,
  userId: 'synthetic-admin',
}))
vi.mock('@/lib/auth', () => ({
  getSession: async () => (session.role ? session : null),
}))
vi.mock('@/db', () => ({ getPgPool: async () => pool }))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    transcriptCapture: {
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    },
  },
}))
const pdf = Buffer.from('%PDF-1.7\nsynthetic contract A\n%%EOF')
const origin = 'https://app.nutshell.com'
const approval = {
  accountId: 'synthetic-account',
  approvedBy: 'synthetic-operator',
  approvedAt: '2026-01-01T00:00:00Z',
  capacity: 'https://example.test/capacity',
  retentionPolicy: 'https://example.test/retention',
  permittedReaders: 'https://example.test/readers',
  deletionHandling: 'https://example.test/deletion',
  keyRecoveryRotation: 'https://example.test/keys',
}
const comparisonPath = '../app/api/nutshell/lead-tracking/comparison/route'
async function seedOutcome(
  id: number,
  status: string,
  complete: boolean,
  value: string | null = null,
  currency: string | null = null,
) {
  await pool.query(
    "INSERT INTO lead_tracking_state (lead_id, version, snapshot, synced_at) VALUES ($1, 'baseline', $2, '2026-12-01T12:00:00Z')",
    [
      id,
      JSON.stringify({
        rev: 'baseline',
        description: null,
        stageId: complete ? 19 : 18,
        stageName: null,
        pipelineId: 7,
        pipelineName: null,
        status,
        isComplete: complete,
        completePipelineId: 7,
        completeStageId: 19,
        assigneeId: null,
        assigneeEmail: null,
        value,
        currency,
        sourceIds: [],
        createdAt: null,
        closedAt: null,
      }),
    ],
  )
}

it.runIf(enabled)(
  'shows admins the baseline, latest observed close and current lead value without using a closed baseline as a transition',
  async () => {
    const { GET } =
      await import('../app/api/nutshell/lead-tracking/[id]/analysis/route')
    const read = (id: string) =>
      GET(new Request('http://example.test/analysis'), {
        params: Promise.resolve({ id }),
      })
    await seedOutcome(101, 'won', true, '118.55', 'USD')
    await seedOutcome(102, 'lost', false, '50', 'CAD')
    await pool.query(`INSERT INTO lead_tracking_history (lead_id,kind,current,observed_at)
    SELECT lead_id,'baseline',snapshot || '{"value":"80"}','2026-11-01T00:00:00Z' FROM lead_tracking_state;
    INSERT INTO lead_tracking_history (lead_id,kind,previous,current,observed_at)
    SELECT lead_id,'status',snapshot || '{"status":"won","value":"80"}',snapshot || '{"status":"open","value":"99"}','2026-11-02T00:00:00Z' FROM lead_tracking_state WHERE lead_id=101;
    INSERT INTO lead_tracking_history (lead_id,kind,previous,current,observed_at)
    SELECT lead_id,'status',snapshot || '{"status":"open","value":"99"}',snapshot || '{"value":"110.25"}','2026-11-03T00:00:00Z' FROM lead_tracking_state WHERE lead_id=101`)
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    session.role = 'user'
    expect((await read('101')).status).toBe(403)
    session.role = 'admin'
    const response = await read('101')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect((await response.json()).leadValue).toMatchObject({
      initial: {
        amount: '80',
        currency: 'USD',
        observedAt: '2026-11-01T00:00:00.000Z',
      },
      atClose: {
        amount: '110.25',
        currency: 'USD',
        observedAt: '2026-11-03T00:00:00.000Z',
        status: 'won',
      },
      current: {
        amount: '118.55',
        currency: 'USD',
        observedAt: '2026-12-01T12:00:00.000Z',
      },
    })
    expect((await (await read('102')).json()).leadValue.atClose).toBeNull()
    vi.unstubAllEnvs()
  },
)

it.runIf(enabled)(
  'summarizes unique in-window lead values by currency, including zero and disclosing missing amounts',
  async () => {
    const { POST } = await import(comparisonPath)
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    session.role = 'admin'
    await seedOutcome(101, 'won', true, '0', 'USD')
    await seedOutcome(102, 'won', false, '0.10', 'USD')
    await seedOutcome(103, 'won', false, '0.20', 'USD')
    await seedOutcome(104, 'won', false, '100', 'CAD')
    await seedOutcome(105, 'won', false)
    await seedOutcome(106, 'won', false, '100.01', 'USD')
    const compare = async (leadIds: number[]) =>
      (
        await POST(
          new Request('http://example.test/comparison', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              leadIds,
              question: 'Lead values?',
              selectionKind: 'cohort',
              selectionRules: 'All synthetic leads',
              gapPolicy: 'disclose',
              observationWindow: {
                start: '2026-12-01T12:00:00Z',
                end: '2026-12-02T00:00:00Z',
              },
            }),
          }),
        )
      ).json()
    const report = await compare([101, 102, 103, 104, 105, 106, 106])
    expect(report.groups[0].leadValue).toEqual({
      unknown: 1,
      byCurrency: [
        {
          currency: 'CAD',
          leads: 1,
          total: '100',
          average: '100',
          median: '100',
          minimum: '100',
          maximum: '100',
        },
        {
          currency: 'USD',
          leads: 4,
          total: '100.31',
          average: '25.08',
          median: '0.15',
          minimum: '0',
          maximum: '100.01',
        },
      ],
    })
    expect(report.leads[0].leadValue).toMatchObject({
      amount: '0',
      currency: 'USD',
    })
    expect(report.leads[4].leadValue).toBeNull()
    const odd = await compare([101, 102, 103])
    expect(odd.groups[0].leadValue.byCurrency[0]).toMatchObject({
      median: '0.1',
      total: '0.3',
    })
    vi.unstubAllEnvs()
  },
)

it.runIf(enabled)(
  'compares unique selected leads with independent outcomes, coverage and explicit exclusions through the admin boundary',
  async () => {
    const { POST } = await import(comparisonPath)
    const selection = {
      leadIds: [101, 101, 102, 103, 104, 105, 106, 999, 888],
      question: 'Which reviewed conditions are documented by outcome?',
      selectionRules:
        'Synthetic outcome-enriched convenience sample; not a population cohort',
      selectionKind: 'outcome_enriched',
      observationWindow: {
        start: '2026-01-01T00:00:00Z',
        end: '2099-01-01T00:00:00Z',
      },
      gapPolicy: 'disclose',
    }
    const request = (body: unknown = selection) =>
      new Request('http://example.test/comparison', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', '')
    session.role = 'admin'
    expect((await POST(request())).status).toBe(503)
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    for (const role of [null, 'user']) {
      session.role = role
      expect((await POST(request())).status).toBe(403)
    }
    session.role = 'admin'
    await seedOutcome(101, 'won', true, '250.10', 'USD')
    await seedOutcome(102, 'won', false, '600', 'USD')
    await seedOutcome(103, 'lost', true, '300', 'USD')
    await seedOutcome(104, 'cancelled', false)
    await seedOutcome(105, 'pending', false)
    await pool.query(`INSERT INTO lead_tracking_history (lead_id, kind, previous, current, observed_at)
      SELECT lead_id, 'baseline', NULL, snapshot, synced_at FROM lead_tracking_state;
      INSERT INTO lead_tracking_history (lead_id, kind, previous, current, observed_at)
      SELECT lead_id, 'status', jsonb_set(snapshot, '{status}', '"open"'), snapshot, synced_at FROM lead_tracking_state CROSS JOIN generate_series(1,3) WHERE lead_id=101`)
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const report = await response.json()
    expect(report.selection).toMatchObject({
      ...selection,
      leadIds: [101, 102, 103, 104, 105, 106, 999, 888],
    })
    expect(report.counts).toEqual({
      requested: 9,
      selected: 8,
      included: 6,
      excluded: 2,
    })
    expect(report.exclusions).toEqual([
      { leadId: 999, reasons: ['ineligible_or_unknown_lead'] },
      { leadId: 888, reasons: ['ineligible_or_unknown_lead'] },
    ])
    expect(
      report.groups.map((group: { outcome: string; leads: number }) => [
        group.outcome,
        group.leads,
      ]),
    ).toEqual([
      ['won', 2],
      ['lost', 1],
      ['cancelled', 1],
      ['unresolved', 1],
      ['unknown', 1],
    ])
    expect(report.groups[0].complete).toEqual({ yes: 1, no: 1, unknown: 0 })
    expect(report.groups[1].complete.yes).toBe(1)
    expect(report.groups[4].complete.unknown).toBe(1)
    expect(report.groups[0].coverage.leadsWithGaps).toBe(2)
    expect(report.groups[0].dimensions['starting_condition.budget']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(report.groups[0].dimensions['customer_response.response']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(JSON.stringify(report)).not.toMatch(/conversionRate|conversion_rate/)
    const excluded = await (
      await POST(request({ ...selection, gapPolicy: 'exclude' }))
    ).json()
    expect(excluded.counts).toEqual({
      requested: 9,
      selected: 8,
      included: 0,
      excluded: 8,
    })
    const outside = await (
      await POST(
        request({
          ...selection,
          observationWindow: {
            start: '2025-01-01T00:00:00Z',
            end: '2026-01-01T00:00:00Z',
          },
        }),
      )
    ).json()
    expect(outside.groups[4].leads).toBe(6)
    expect(outside.groups[4].complete.unknown).toBe(6)
    expect((await POST(request({ ...selection, question: '' }))).status).toBe(
      400,
    )
    expect(
      (
        await POST(
          request({
            ...selection,
            observationWindow: {
              start: '2027-01-01T00:00:00Z',
              end: '2026-01-01T00:00:00Z',
            },
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await POST(
          new Request('http://example.test/comparison', {
            method: 'POST',
            headers: {
              origin: 'https://other.test',
              'content-type': 'application/json',
            },
            body: JSON.stringify(selection),
          }),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await POST(
          new Request('http://example.test/comparison', {
            method: 'POST',
            body: '{}',
          }),
        )
      ).status,
    ).toBe(415)
    expect(
      (
        await POST(
          new Request('http://example.test/comparison', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{',
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (await POST(request({ ...selection, question: 'x'.repeat(21000) })))
        .status,
    ).toBe(413)
    expect((await POST(request({ ...selection, approval: {} }))).status).toBe(
      400,
    )
    expect((await POST(request({ ...selection, leadIds: [] }))).status).toBe(
      400,
    )
    const { createEvidenceAnalysis } = await import('./lead-evidence-analysis')
    let body =
      'On 2026-12-01 the customer rejected A at 09:00 UTC. Seller offered a replacement at 11:00 UTC; payment at 11:00 UTC; signatures reported at 09:00, 10:00 and 11:00 UTC.'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [{ id: '201-emails', body, links: { files: [] } }],
        }),
      ),
    )
    const capture = await importer()
    await capture.capture(scope)
    await capture.capture(scope)
    const version = (await capture.read(101)).emails[0]
    const reference = {
      kind: 'email',
      versionId: version.id,
      field: 'body',
      start: 0,
      end: body.length,
      passage: body,
    }
    const analysis = createEvidenceAnalysis({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7),
      leadId: 101,
      reviewerId: 'synthetic-admin',
    })
    const base = {
      statement: 'Synthetic reviewed evidence',
      knowledge: 'supported',
      claimantRole: 'customer',
      reviewStatus: 'reviewed',
      location: 'A',
      offer: null,
      definitionVersion: 'comparison-v1',
      references: [reference],
      eventTime: { at: '2026-12-01T09:00:00Z', referenceIndex: 0 },
    }
    await analysis.write({
      ...base,
      category: 'exchange',
      dimension: 'exchange',
      exchange: { classification: 'personal', basis: 'human_content' },
    })
    await analysis.write({
      ...base,
      category: 'reply_relationship',
      dimension: 'reply_relationship',
      knowledge: 'unknown',
      references: [],
      eventTime: null,
      reply: {
        status: 'unavailable',
        basis: 'unavailable',
        from: null,
        to: null,
      },
    })
    const budget = {
      ...base,
      category: 'starting_condition',
      dimension: 'budget',
    }
    await analysis.write(budget)
    await analysis.write(budget)
    const action = (
      await analysis.write({
        ...base,
        category: 'salesperson_action',
        dimension: 'action',
        claimantRole: 'salesperson',
        eventTime: { at: '2026-12-01T11:00:00Z', referenceIndex: 0 },
      })
    ).fact
    const obstacle = (
      await analysis.write({
        ...base,
        category: 'customer_obstacle',
        dimension: 'obstacle',
      })
    ).fact
    const responseFact = {
      ...base,
      category: 'customer_response',
      dimension: 'response',
      response: 'accepts',
    }
    const accepted = (await analysis.write(responseFact)).fact
    const rejected = (
      await analysis.write({
        ...responseFact,
        response: 'rejects',
        factId: accepted.factId,
        expectedRevisionId: accepted.revisionId,
      })
    ).fact
    const link = (f: { factId: string; revisionId: string }) => ({
      factId: f.factId,
      revisionId: f.revisionId,
    })
    await analysis.write({
      ...base,
      category: 'constraint',
      dimension: 'resolution',
      claimantRole: 'analyst_inference',
      eventTime: null,
      references: [],
      constraint: {
        state: 'action_documented',
        obstacle: link(obstacle),
        action: link(action),
        response: null,
      },
    })
    await analysis.write({
      ...base,
      category: 'constraint',
      dimension: 'resolution',
      claimantRole: 'analyst_inference',
      eventTime: null,
      references: [],
      constraint: {
        state: 'explicitly_unresolved',
        obstacle: link(obstacle),
        action: link(action),
        response: link(rejected),
      },
    })
    for (const [kind, at] of [
      ['payment', '2026-12-01T09:00:00Z'],
      ['payment', '2026-12-01T11:00:00Z'],
      ['installation', '2099-01-01T00:00:00Z'],
      ['signature', null],
      ['signature', '2026-12-01T09:00:00Z'],
      ['signature', '2026-12-01T10:00:00Z'],
      ['signature', '2026-12-01T11:00:00Z'],
    ]) {
      await analysis.write({
        ...base,
        category: 'milestone',
        dimension: 'milestone',
        milestone: { kind, status: 'reported', basis: 'event_report' },
        eventTime: at ? { at, referenceIndex: 0 } : null,
      })
    }
    const baseline = await (await POST(request())).json()
    expect(baseline.groups[0].dimensions['milestone.signature']).toEqual([
      { state: 'reported', phase: 'unknown', window: 'unknown', leads: 1 },
      { state: 'reported', phase: 'unknown', window: 'within', leads: 1 },
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    expect(
      baseline.groups[0].dimensions['starting_condition.budget'],
    ).toContainEqual({
      state: 'documented',
      phase: 'unknown',
      window: 'within',
      leads: 1,
    })
    await pool.query(
      `UPDATE lead_tracking_state SET snapshot = jsonb_set(snapshot, '{closedAt}', '"2026-12-01T10:00:00Z"') WHERE lead_id=101`,
    )
    const rich = await (await POST(request())).json()
    expect(rich.groups[0].leads).toBe(2)
    for (const [dimension, state] of [
      ['starting_condition.budget', 'documented'],
      ['customer_obstacle.obstacle', 'documented'],
      ['salesperson_action.action', 'documented'],
      ['customer_response.response', 'rejects'],
      ['constraint.resolution', 'explicitly_unresolved'],
      ['milestone.payment', 'reported'],
    ]) {
      expect(rich.groups[0].valueByDimension[dimension]).toContainEqual(
        expect.objectContaining({
          state,
          leadValue: {
            unknown: 0,
            byCurrency: [
              expect.objectContaining({
                currency: 'USD',
                leads: 1,
                total: '250.1',
              }),
            ],
          },
        }),
      )
    }
    expect(rich.groups[0].coverage.categories.emails).toMatchObject({
      leadsWithRetainedSources: 1,
      leadsWithMissingSources: 0,
    })
    expect(
      rich.groups[1].coverage.categories.emails.leadsWithRetainedSources,
    ).toBe(0)
    expect(rich.groups[0].dimensions['exchange.exchange']).toContainEqual({
      state: 'personal',
      phase: 'pre_close',
      window: 'within',
      leads: 1,
    })
    expect(
      rich.groups[0].dimensions['reply_relationship.reply_relationship'],
    ).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(rich.groups[0].dimensions['starting_condition.budget']).toEqual([
      { state: 'documented', phase: 'pre_close', window: 'within', leads: 1 },
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    expect(rich.groups[0].dimensions['customer_response.response']).toEqual([
      { state: 'rejects', phase: 'pre_close', window: 'within', leads: 1 },
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    expect(rich.groups[0].dimensions['constraint.resolution']).toContainEqual({
      state: 'action_documented',
      phase: 'post_close',
      window: 'within',
      leads: 1,
    })
    expect(rich.groups[0].dimensions['constraint.resolution']).toContainEqual({
      state: 'explicitly_unresolved',
      phase: 'pre_close',
      window: 'within',
      leads: 1,
    })
    expect(rich.groups[0].dimensions['milestone.payment']).toEqual([
      { state: 'reported', phase: 'post_close', window: 'within', leads: 1 },
      { state: 'reported', phase: 'pre_close', window: 'within', leads: 1 },
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    expect(rich.dimensionRoles).toMatchObject({
      'milestone.signature': 'closing_evidence',
    })
    expect(rich.groups[0].dimensions['milestone.signature']).toEqual([
      { state: 'reported', phase: 'closing', window: 'within', leads: 1 },
      { state: 'reported', phase: 'post_close', window: 'within', leads: 1 },
      { state: 'reported', phase: 'pre_close', window: 'within', leads: 1 },
      { state: 'reported', phase: 'unknown', window: 'unknown', leads: 1 },
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    const signatures = (await analysis.read()).facts.filter(
      (fact) => fact.milestone?.kind === 'signature',
    )
    expect(signatures).toHaveLength(4)
    for (const fact of signatures)
      expect(fact).toMatchObject({
        currentlySupported: true,
        timing: { analyticalRole: 'closing_evidence' },
      })
    expect(rich.groups[0].dimensions['milestone.installation']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(rich.leads[0].evidenceWindow.outside).toBe(1)
    const bounded = await (
      await POST(
        request({
          ...selection,
          leadIds: [101],
          observationWindow: {
            start: '2026-12-01T09:00:00Z',
            end: '2026-12-01T12:00:00Z',
          },
        }),
      )
    ).json()
    expect(bounded.groups[4].leads).toBe(1)
    expect(bounded.groups[4].leadValue).toEqual({ unknown: 1, byCurrency: [] })
    expect(bounded.leads[0].leadValue).toBeNull()
    expect(bounded.groups[4].complete.unknown).toBe(1)
    expect(bounded.groups[4].dimensions['customer_response.response']).toEqual([
      { state: 'rejects', phase: 'pre_close', window: 'within', leads: 1 },
    ])
    expect((await analysis.read()).history.length).toBeGreaterThan(
      (await analysis.read()).facts.length,
    )
    body += ' Revised source.'
    await capture.capture(scope)
    const revised = await (await POST(request())).json()
    expect(revised.groups[0].dimensions['exchange.exchange']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(revised.groups[0].dimensions['customer_response.response']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(revised.groups[0].dimensions['constraint.resolution']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    expect(revised.groups[0].dimensions['milestone.payment']).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 2 },
    ])
    const cohort = await (
      await POST(request({ ...selection, selectionKind: 'cohort' }))
    ).json()
    expect(cohort.counts).toEqual(revised.counts)
    expect(cohort.selection.selectionKind).toBe('cohort')
    // Successful inspected source coverage need not have any analytical facts.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/files/'))
          return new Response(pdf, {
            headers: { 'content-type': 'application/pdf' },
          })
        if (url.endsWith('/api/v1/json'))
          return Response.json({
            result: {
              id: 102,
              notes: [
                {
                  id: 402,
                  entityType: 'Notes',
                  rev: '1',
                  note: 'Synthetic original note',
                  noteMarkup: null,
                  noteHtml: null,
                },
              ],
            },
          })
        if (url.includes('/rest/leads/'))
          return Response.json({
            meta: { instanceId: 'synthetic-account' },
            leads: [{ id: '102-leads' }],
          })
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [
            { id: '202-emails', body: 'No files', links: { files: [] } },
          ],
        })
      }),
    )
    const cleanCapture = await importer([102])
    await cleanCapture.capture({
      leadId: 102,
      emails: [{ ...scope.emails[0], emailId: '202-emails' }],
      notes: [
        {
          noteId: 402,
          decision: 'confirmed',
          reviewer: 'synthetic-admin',
          reason: 'Reviewed synthetic original',
          reviewedAt: '2026-12-01T12:00:00Z',
          contentKind: 'note',
        },
      ],
    })
    await pool.query(
      'UPDATE lead_tracking_state SET synced_at=now() WHERE lead_id=102',
    )
    await pool.query(
      'UPDATE nutshell_leads SET email_capture=$1 WHERE nutshell_lead_id=102',
      [
        JSON.stringify({
          state: 'idle',
          attempts: 0,
          nextAttemptAt: new Date(Date.now() + 900000).toISOString(),
          lastSyncedAt: new Date().toISOString(),
          knownEmailCount: 1,
          paginationComplete: true,
        }),
      ],
    )
    const selectivelyExcluded = await (
      await POST(
        request({
          ...selection,
          gapPolicy: 'exclude',
          question:
            'Compare leads with current inspected coverage and outcomes, disclosing analytical unknowns',
        }),
      )
    ).json()
    expect(
      selectivelyExcluded.exclusions.find(
        (entry: { leadId: number }) => entry.leadId === 102,
      ),
    ).toBeUndefined()
    expect(selectivelyExcluded.counts).toEqual({
      requested: 9,
      selected: 8,
      included: 1,
      excluded: 7,
    })
    expect(selectivelyExcluded.groups[0].leadIds).toEqual([102])
    expect(selectivelyExcluded.groups[0].leadValue.byCurrency[0].total).toBe(
      '600',
    )
    expect(
      selectivelyExcluded.groups[0].dimensions['constraint.resolution'],
    ).toEqual([
      { state: 'unknown', phase: 'unknown', window: 'unknown', leads: 1 },
    ])
    await pool.query(
      "UPDATE lead_records SET account_id='different-account' WHERE nutshell_lead_id=101",
    )
    expect((await POST(request())).status).toBe(503)
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  },
)
const scope = {
  leadId: 101,
  emails: [
    {
      emailId: '201-emails',
      decision: 'confirmed' as const,
      reviewer: 'local-reviewer',
      reason: 'Reviewed this email against the lead',
      reviewedAt: '2026-12-01T10:00:00Z',
    },
  ],
}

function email(fileId = '301-files', emailId = '201-emails') {
  return {
    meta: { instanceId: 'synthetic-account' },
    emails: [{ id: emailId, body: '', links: { files: [fileId] } }],
    files: [
      {
        id: fileId,
        filename: 'contract.pdf',
        mimetype: 'application/pdf',
        createdTime: 1796119200,
        deletedTime: null,
        isAvailable: true,
        href: `${origin}/rest/emails/${emailId}/files/${fileId}`,
        links: { parent: { id: emailId } },
      },
    ],
  }
}

async function importer(allowedLeadIds = [101]) {
  return createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic-credentials',
    encryptionKey: Buffer.alloc(32, 7),
    allowedLeadIds,
  })
}

async function existingDocument() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('/files/')
        ? new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
        : Response.json(email()),
    ),
  )
  const capture = await importer()
  await capture.capture(scope)
  return (await capture.read(101)).attachments[0]
}

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/attachments-pg-`)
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
      `${directory}/postgres.log`,
      '-o',
      "-h 127.0.0.1 -p 54342 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54342,
    user: 'postgres',
    database: 'postgres',
  })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  await pool.query(`INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) SELECT id, now() FROM generate_series(101,106) id;
    INSERT INTO nutshell_leads (nutshell_lead_id) VALUES (999)`)
}, 30000)

beforeEach(async () => {
  if (enabled) {
    await pool.query('TRUNCATE lead_records, lead_tracking_state CASCADE')
    await pool.query(
      'UPDATE nutshell_leads SET email_capture = NULL, transcript_capture = NULL, note_delivery = NULL',
    )
  }
})

afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

it.skipIf(!enabled)(
  'records reviewed facts and immutable revisions through the admin analysis route',
  async () => {
    const routePath = '../app/api/nutshell/lead-tracking/[id]/analysis/route'
    const { GET, POST } = await import(routePath)
    const context = { params: Promise.resolve({ id: '101' }) }
    const request = (body: unknown) =>
      new Request('http://example.test/api/analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const unknown = {
      category: 'starting_condition',
      dimension: 'budget',
      statement: 'Budget unknown',
      knowledge: 'unknown',
      claimantRole: 'analyst_inference',
      reviewStatus: 'reviewed',
      location: null,
      offer: null,
      definitionVersion: 'synthetic-review-v1',
      references: [],
    }
    delete process.env.LEAD_EVIDENCE_ANALYSIS_APPROVAL
    expect((await POST(request(unknown), context)).status).toBe(503)
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    session.role = null
    expect(
      (await GET(new Request('http://example.test'), context)).status,
    ).toBe(403)
    session.role = 'user'
    expect((await POST(request(unknown), context)).status).toBe(403)
    expect(
      (await GET(new Request('http://example.test'), context)).status,
    ).toBe(403)
    session.role = 'admin'
    expect(
      (await POST(request(unknown), { params: Promise.resolve({ id: '999' }) }))
        .status,
    ).toBe(404)
    expect(
      (await POST(request(unknown), { params: Promise.resolve({ id: '0' }) }))
        .status,
    ).toBe(400)
    const created = await POST(request(unknown), context)
    expect(created.status).toBe(201)
    const first = await created.json()
    expect(first.fact).toMatchObject({
      ...unknown,
      reviewerId: 'synthetic-admin',
      provenance: { kind: 'human', model: null },
    })
    const revised = await POST(
      request({
        ...unknown,
        statement: 'Still unknown: conflicting offers',
        factId: first.fact.factId,
        expectedRevisionId: first.fact.revisionId,
      }),
      context,
    )
    expect(revised.status).toBe(201)
    expect(
      (
        await POST(
          request({
            ...unknown,
            factId: first.fact.factId,
            expectedRevisionId: first.fact.revisionId,
          }),
          context,
        )
      ).status,
    ).toBe(409)
    const read = await GET(new Request('http://example.test'), context)
    expect(read.headers.get('cache-control')).toBe('no-store')
    const result = await read.json()
    expect(result.facts).toHaveLength(1)
    expect(result.history).toHaveLength(2)
    expect(result.history[1].supersedesRevisionId).toBe(first.fact.revisionId)
    expect(result.coverage.limitations.length).toBeGreaterThan(0)
    const stored = await pool.query(
      'SELECT encrypted_content FROM lead_analysis_revisions',
    )
    expect(JSON.stringify(stored.rows)).not.toContain('Budget unknown')

    // Contradictory synthetic email revisions remain individually addressable.
    let text = 'Customer: budget is 1000. Seller: I can offer board A.'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [
            {
              id: '201-emails',
              body: text,
              sentTime: 1796119200,
              links: { files: [] },
            },
          ],
          files: [],
        }),
      ),
    )
    const capture = await importer()
    await capture.capture(scope)
    const original = (await capture.read(101)).emails[0]
    const ref = {
      kind: 'email',
      versionId: original.id,
      field: 'body',
      start: 0,
      end: 25,
      passage: 'Customer: budget is 1000.',
    }
    ref.end = ref.passage.length
    const supported = {
      ...unknown,
      knowledge: 'supported',
      claimantRole: 'customer',
      statement: 'Customer reports budget 1000',
      references: [ref],
    }
    const supportedResponse = await POST(request(supported), context)
    expect(supportedResponse.status).toBe(201)
    const supportedFact = (await supportedResponse.json()).fact
    expect(supportedFact.references[0]).toMatchObject({
      sourceId: '201-emails',
      sourceTime: '2026-12-01T10:00:00.000Z',
      attribution: 'text_identity_verified_not_semantically_verified',
    })
    const currentRead = await (
      await GET(new Request('http://example.test'), context)
    ).json()
    expect(
      currentRead.facts.find(
        (f: { factId: string }) => f.factId === supportedFact.factId,
      ).currentlySupported,
    ).toBe(true)
    text = 'Customer: budget is now 500.'
    await capture.capture(scope)
    expect((await capture.emailOriginal(101, original.id)).body).toBe(
      'Customer: budget is 1000. Seller: I can offer board A.',
    )
    for (const invalid of [
      { ...supported, reviewerId: 'forged-admin' },
      { ...supported, reviewStatus: 'unreviewed' },
      { ...supported, references: [] },
      {
        ...supported,
        references: [{ ...ref, passage: 'Customer accepts board A.' }],
      },
      { ...supported, references: [{ ...ref, end: ref.end + 1 }] },
      { ...supported, references: [{ ...ref, kind: 'pdf' }] },
      { ...supported, references: [{ ...ref, field: 'note' }] },
      { ...supported, dimension: 'action' },
    ])
      expect((await POST(request(invalid), context)).status).toBe(400)
    const otherLead = { params: Promise.resolve({ id: '102' }) }
    expect((await POST(request(supported), otherLead)).status).toBe(400)
    expect(
      (
        await POST(
          request({
            ...unknown,
            factId: first.fact.factId,
            expectedRevisionId: first.fact.revisionId,
          }),
          otherLead,
        )
      ).status,
    ).toBe(409)
    expect(
      (
        await POST(
          request({ ...supported, evidenceBasis: 'document_content' }),
          context,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await POST(
          request({
            ...unknown,
            evidenceBasis: 'document_content',
            statement: 'Contract contents unknown: PDF not parsed',
          }),
          context,
        )
      ).status,
    ).toBe(201)
    await capture.capture({
      ...scope,
      emails: [{ ...scope.emails[0], decision: 'uncertain' }],
    })
    expect((await POST(request(supported), context)).status).toBe(400)
    const afterConflict = await (
      await GET(new Request('http://example.test'), context)
    ).json()
    expect(
      afterConflict.facts.find(
        (f: { factId: string }) => f.factId === supportedFact.factId,
      ).currentlySupported,
    ).toBe(false)
    expect(
      afterConflict.history.find(
        (f: { revisionId: string }) =>
          f.revisionId === supportedFact.revisionId,
      ).statement,
    ).toBe('Customer reports budget 1000')
    const noteText = 'Seller: I will check board A.'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 101,
                notes: [
                  {
                    id: 401,
                    entityType: 'Notes',
                    note: noteText,
                    lead: { id: 101 },
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    await capture.capture({
      leadId: 101,
      notes: [
        {
          noteId: 401,
          decision: 'confirmed',
          reviewer: 'synthetic-reviewer',
          reason: 'Synthetic lead association reviewed',
          reviewedAt: '2026-01-01T00:00:00Z',
        },
      ],
    })
    const noteVersion = (await capture.read(101)).notes[0]
    const action = await POST(
      request({
        ...supported,
        category: 'salesperson_action',
        dimension: 'action',
        claimantRole: 'salesperson',
        location: 'board A',
        offer: 'offer A',
        statement: 'Seller offered to check board A; acceptance unknown',
        references: [
          {
            kind: 'note',
            versionId: noteVersion.id,
            field: 'note',
            start: 0,
            end: noteText.length,
            passage: noteText,
          },
        ],
      }),
      context,
    )
    expect(action.status).toBe(201)
    expect((await action.json()).fact.references[0].sourceTime).toBeNull()
    const latestUnknown = (await revised.json()).fact
    const concurrent = await Promise.all(
      [1, 2].map(() =>
        POST(
          request({
            ...unknown,
            factId: latestUnknown.factId,
            expectedRevisionId: latestUnknown.revisionId,
          }),
          context,
        ),
      ),
    )
    expect(concurrent.map((response) => response.status).sort()).toEqual([
      201, 409,
    ])
    await pool.query(
      "UPDATE lead_records SET account_id='wrong-account' WHERE nutshell_lead_id=101",
    )
    expect(
      (await GET(new Request('http://example.test'), context)).status,
    ).toBe(503)
    await pool.query(
      "UPDATE lead_records SET account_id='synthetic-account' WHERE nutshell_lead_id=101",
    )
    const saved = await pool.query(
      'SELECT encrypted_content FROM lead_analysis_revisions WHERE id=$1',
      [first.fact.revisionId],
    )
    await pool.query(
      "UPDATE lead_analysis_revisions SET encrypted_content='corrupt' WHERE id=$1",
      [first.fact.revisionId],
    )
    expect(
      (await GET(new Request('http://example.test'), context)).status,
    ).toBe(503)
    await pool.query(
      'UPDATE lead_analysis_revisions SET encrypted_content=$1 WHERE id=$2',
      [saved.rows[0].encrypted_content, first.fact.revisionId],
    )
    expect((await capture.analysisGate(101, 'future-contract')).available).toBe(
      false,
    )
    for (const invalidApproval of [
      { ...approval, approvedAt: '2099-01-01T12:00:00+99:99' },
      { ...approval, capacity: '' },
      { ...approval, retentionPolicy: 'not-a-reference' },
      { ...approval, permittedReaders: undefined },
      { ...approval, deletionHandling: undefined },
      { ...approval, keyRecoveryRotation: undefined },
      { ...approval, accountId: 'another-account' },
    ]) {
      vi.stubEnv(
        'LEAD_EVIDENCE_ANALYSIS_APPROVAL',
        JSON.stringify(invalidApproval),
      )
      expect(
        (await GET(new Request('http://example.test'), context)).status,
      ).toBe(503)
    }
    vi.unstubAllEnvs()
  },
)

it.skipIf(!enabled)(
  'links scoped constraints to reviewed responses and downgrades revised evidence without changing history',
  async () => {
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    const { createEvidenceAnalysis } = await import('./lead-evidence-analysis')
    const analysis = createEvidenceAnalysis({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7),
      leadId: 101,
      reviewerId: 'synthetic-admin',
    })
    let text =
      "Customer: A and B cost too much. Seller: discount A and B. Customer: I accept A but reject B. Customer: I'll consider it. Customer: I reject A. Customer: A remains too expensive."
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [{ id: '201-emails', body: text, links: { files: [] } }],
          files: [],
        }),
      ),
    )
    const capture = await importer()
    await capture.capture(scope)
    const version = (await capture.read(101)).emails[0]
    const reference = (passage: string) => ({
      kind: 'email',
      versionId: version.id,
      field: 'body',
      start: text.indexOf(passage),
      end: text.indexOf(passage) + passage.length,
      passage,
    })
    const base = {
      statement: 'Synthetic reviewed interpretation',
      knowledge: 'supported',
      claimantRole: 'customer',
      reviewStatus: 'reviewed',
      location: 'A',
      offer: 'discount',
      definitionVersion: 'synthetic-constraints-v1',
      references: [],
    }
    const obstacle = (
      await analysis.write({
        ...base,
        category: 'customer_obstacle',
        dimension: 'obstacle',
        references: [reference('Customer: A and B cost too much.')],
      })
    ).fact
    const action = (
      await analysis.write({
        ...base,
        category: 'salesperson_action',
        dimension: 'action',
        claimantRole: 'salesperson',
        references: [reference('Seller: discount A and B.')],
      })
    ).fact
    const response = (
      await analysis.write({
        ...base,
        category: 'customer_response',
        dimension: 'response',
        response: 'accepts',
        references: [reference('Customer: I accept A but reject B.')],
      })
    ).fact
    const link = (fact: { factId: string; revisionId: string }) => ({
      factId: fact.factId,
      revisionId: fact.revisionId,
    })
    const constraint = {
      ...base,
      category: 'constraint',
      dimension: 'resolution',
      claimantRole: 'analyst_inference',
      constraint: {
        state: 'customer_confirmed',
        obstacle: link(obstacle),
        action: link(action),
        response: link(response),
      },
    }
    const { POST, GET } =
      await import('../app/api/nutshell/lead-tracking/[id]/analysis/route')
    const context = { params: Promise.resolve({ id: '101' }) }
    const posted = await POST(
      new Request('http://example.test/analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(constraint),
      }),
      context,
    )
    expect(posted.status).toBe(201)
    const accepted = (await posted.json()).fact
    const report = await (
      await GET(new Request('http://example.test'), context)
    ).json()
    expect(
      report.facts.find(
        (f: { factId: string }) => f.factId === accepted.factId,
      ),
    ).toMatchObject({
      currentlySupported: true,
      currentResolution: 'customer_confirmed',
    })
    expect(report.coverage.limitations.length).toBeGreaterThan(0)
    expect(report.limitations.join(' ')).toMatch(/Missing dialogue, replies/)
    const limited = new Pool({
      ...pool.options,
      max: 2,
      connectionTimeoutMillis: 1000,
    })
    try {
      const writes = await Promise.allSettled(
        ['reviewer-a', 'reviewer-b'].map((reviewerId) =>
          createEvidenceAnalysis({
            pool: limited,
            accountId: approval.accountId,
            encryptionKey: Buffer.alloc(32, 7),
            leadId: 101,
            reviewerId,
          }).write(constraint),
        ),
      )
      expect(writes).toMatchObject([
        { status: 'fulfilled', value: { fact: { reviewerId: 'reviewer-a' } } },
        { status: 'fulfilled', value: { fact: { reviewerId: 'reviewer-b' } } },
      ])
    } finally {
      await limited.end()
    }
    const otherCapture = await importer([102])
    await otherCapture.capture({ ...scope, leadId: 102 })
    expect((await otherCapture.read(102)).emails).toHaveLength(0)
    const disputed = await analysis.read()
    expect(disputed.coverage.emails.counts.ambiguous).toBe(1)
    expect(
      disputed.facts.find((f) => f.factId === accepted.factId),
    ).toMatchObject({
      currentlySupported: false,
      currentResolution: 'unknown',
    })
    await expect(analysis.write(constraint)).rejects.toThrow()
    // A routine refresh cannot settle another lead's disputed association.
    await capture.capture(scope)
    expect((await capture.coverage(101)).emails.counts.ambiguous).toBe(1)
    await otherCapture.capture({
      leadId: 102,
      emails: [{ ...scope.emails[0], decision: 'rejected' }],
    })
    expect((await capture.coverage(101)).emails.counts.ambiguous).toBe(0)
    for (const invalid of [
      { ...constraint, location: 'B' },
      { ...constraint, offer: 'another offer' },
      { ...constraint, reviewStatus: 'unreviewed' },
      {
        ...constraint,
        constraint: { ...constraint.constraint, response: link(action) },
      },
      {
        ...constraint,
        constraint: { ...constraint.constraint, response: null },
      },
      {
        ...base,
        category: 'customer_response',
        dimension: 'response',
        response: 'accepts',
        claimantRole: 'provider_system',
        references: [reference('Customer: I accept A but reject B.')],
      },
    ])
      await expect(analysis.write(invalid)).rejects.toThrow()
    const otherLead = createEvidenceAnalysis({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7),
      leadId: 102,
      reviewerId: 'synthetic-admin',
    })
    await expect(otherLead.write(constraint)).rejects.toThrow()
    const bObstacle = (
      await analysis.write({
        ...base,
        location: 'B',
        category: 'customer_obstacle',
        dimension: 'obstacle',
        references: [reference('Customer: A and B cost too much.')],
      })
    ).fact
    const bResponse = (
      await analysis.write({
        ...base,
        location: 'B',
        category: 'customer_response',
        dimension: 'response',
        response: 'rejects',
        references: [reference('Customer: I accept A but reject B.')],
      })
    ).fact
    const rejected = (
      await analysis.write({
        ...constraint,
        location: 'B',
        constraint: {
          state: 'explicitly_unresolved',
          obstacle: link(bObstacle),
          action: null,
          response: link(bResponse),
        },
      })
    ).fact
    const documented = (
      await analysis.write({
        ...constraint,
        constraint: {
          ...constraint.constraint,
          state: 'action_documented',
          response: null,
        },
      })
    ).fact
    const unknown = (
      await analysis.write({
        ...constraint,
        knowledge: 'unknown',
        constraint: {
          state: 'unknown',
          obstacle: null,
          action: null,
          response: null,
        },
      })
    ).fact
    const states = (await analysis.read()).facts
    expect(states.find((f) => f.factId === rejected.factId)).toMatchObject({
      currentResolution: 'explicitly_unresolved',
    })
    expect(states.find((f) => f.factId === documented.factId)).toMatchObject({
      currentResolution: 'action_documented',
    })
    expect(states.find((f) => f.factId === unknown.factId)).toMatchObject({
      currentlySupported: false,
      currentResolution: 'unknown',
    })
    const noncommittal = {
      ...base,
      category: 'customer_response',
      dimension: 'response',
      response: 'unknown',
      references: [reference("Customer: I'll consider it.")],
    }
    let linkedResponse = (await analysis.write(noncommittal)).fact
    const originalResponseLink = link(linkedResponse)
    const withResponse = {
      ...constraint,
      constraint: {
        ...constraint.constraint,
        state: 'action_documented',
        response: originalResponseLink,
      },
    }
    const initialDocumented = (await analysis.write(withResponse)).fact
    let revisedDocumented = initialDocumented
    expect(
      (await analysis.read()).facts.find(
        (f) => f.factId === initialDocumented.factId,
      ),
    ).toMatchObject({
      currentlySupported: true,
      currentResolution: 'action_documented',
      constraint: { response: originalResponseLink },
    })
    for (const role of ['obstacle', 'action'])
      await expect(
        analysis.write({
          ...withResponse,
          constraint: { ...withResponse.constraint, [role]: null },
        }),
      ).rejects.toThrow()
    for (const [responseState, passage, resolution] of [
      ['accepts', 'Customer: I accept A but reject B.', 'customer_confirmed'],
      ['rejects', 'Customer: I reject A.', 'explicitly_unresolved'],
      [
        'obstacle_remains',
        'Customer: A remains too expensive.',
        'explicitly_unresolved',
      ],
    ]) {
      linkedResponse = (
        await analysis.write({
          ...noncommittal,
          response: responseState,
          references: [reference(passage)],
          factId: linkedResponse.factId,
          expectedRevisionId: linkedResponse.revisionId,
        })
      ).fact
      expect(
        (await analysis.read()).facts.find(
          (f) => f.factId === initialDocumented.factId,
        ),
      ).toMatchObject({
        currentlySupported: false,
        currentResolution: 'unknown',
      })
      const revisedLinks = {
        ...withResponse.constraint,
        response: link(linkedResponse),
      }
      await expect(
        analysis.write({ ...withResponse, constraint: revisedLinks }),
      ).rejects.toThrow('Resolution not supported')
      revisedDocumented = (
        await analysis.write({
          ...withResponse,
          factId: revisedDocumented.factId,
          expectedRevisionId: revisedDocumented.revisionId,
          constraint: { ...revisedLinks, state: resolution },
        })
      ).fact
      expect(
        (await analysis.read()).facts.find(
          (f) => f.factId === initialDocumented.factId,
        ),
      ).toMatchObject({
        currentlySupported: true,
        currentResolution: resolution,
      })
    }
    expect(
      (await analysis.read()).history.find(
        (f) => f.revisionId === initialDocumented.revisionId,
      ),
    ).toMatchObject({
      constraint: {
        state: 'action_documented',
        response: originalResponseLink,
      },
    })
    await capture.capture({
      ...scope,
      emails: [{ ...scope.emails[0], decision: 'uncertain' }],
    })
    expect(
      (await analysis.read()).facts.find((f) => f.factId === accepted.factId),
    ).toMatchObject({
      currentlySupported: false,
      currentResolution: 'unknown',
    })
    await expect(analysis.write(constraint)).rejects.toThrow()
    await capture.capture(scope)
    expect(
      (await analysis.read()).facts.find((f) => f.factId === accepted.factId),
    ).toMatchObject({
      currentlySupported: true,
      currentResolution: 'customer_confirmed',
    })
    // Revising the human interpretation invalidates links to the earlier review.
    const correctedResponse = (
      await analysis.write({
        ...base,
        category: 'customer_response',
        dimension: 'response',
        response: 'rejects',
        references: [reference('Customer: I accept A but reject B.')],
        factId: response.factId,
        expectedRevisionId: response.revisionId,
      })
    ).fact
    expect(
      (await analysis.read()).facts.find((f) => f.factId === accepted.factId),
    ).toMatchObject({
      currentlySupported: false,
      currentResolution: 'unknown',
    })
    await expect(analysis.write(constraint)).rejects.toThrow()
    const correctedConstraint = (
      await analysis.write({
        ...constraint,
        factId: accepted.factId,
        expectedRevisionId: accepted.revisionId,
        constraint: {
          ...constraint.constraint,
          state: 'explicitly_unresolved',
          response: link(correctedResponse),
        },
      })
    ).fact
    expect(correctedConstraint).toMatchObject({
      revision: 2,
      supersedesRevisionId: accepted.revisionId,
    })
    expect(
      (await analysis.read()).facts.find((f) => f.factId === accepted.factId),
    ).toMatchObject({
      currentlySupported: true,
      currentResolution: 'explicitly_unresolved',
    })
    await expect(
      analysis.write({
        ...constraint,
        factId: accepted.factId,
        expectedRevisionId: accepted.revisionId,
        constraint: {
          ...constraint.constraint,
          state: 'explicitly_unresolved',
          response: link(correctedResponse),
        },
      }),
    ).rejects.toMatchObject({ status: 409 })
    // Source edits similarly invalidate current support, not the historical record.
    text =
      'Customer: the discount has been withdrawn; both locations remain too expensive.'
    await capture.capture(scope)
    const revised = await analysis.read()
    expect(
      revised.facts.find((f) => f.factId === rejected.factId),
    ).toMatchObject({ currentlySupported: false, currentResolution: 'unknown' })
    expect(
      revised.history.find((f) => f.revisionId === accepted.revisionId),
    ).toMatchObject({
      constraint: { state: 'customer_confirmed' },
      reviewerId: 'synthetic-admin',
    })
    expect((await capture.emailOriginal(101, version.id)).body).toContain(
      'I accept A but reject B',
    )
    await expect(
      analysis.write({
        ...constraint,
        constraint: {
          ...constraint.constraint,
          state: 'action_documented',
          response: null,
        },
      }),
    ).rejects.toThrow()
    const ciphertext = await pool.query(
      'SELECT encrypted_content FROM lead_analysis_revisions',
    )
    expect(JSON.stringify(ciphertext.rows)).not.toContain(
      'Synthetic reviewed interpretation',
    )
    vi.unstubAllEnvs()
  },
)

it.skipIf(!enabled)(
  'reviews exchanges and milestones without promoting flags, chronology or payment choice into proof',
  async () => {
    vi.stubEnv('LEAD_EVIDENCE_ANALYSIS_APPROVAL', JSON.stringify(approval))
    const { createEvidenceAnalysis } = await import('./lead-evidence-analysis')
    const analysis = createEvidenceAnalysis({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7),
      leadId: 101,
      reviewerId: 'synthetic-admin',
    })
    const texts = [
      'Can you send the invoice?',
      'Replying to your invoice request. Payment received 2026-12-02T10:00:00Z. Earlier payment received 2026-11-29T10:00:00Z. Choose credit card. Automated signature notice. Quoted: Can you send the invoice? Newsletter. Creative approved. Production finished. Installation completed. Campaign launched.',
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [
            {
              id: url.includes('202-emails') ? '202-emails' : '201-emails',
              body: texts[url.includes('202-emails') ? 1 : 0],
              sentTime: Date.parse('2026-12-03T10:00:00Z') / 1000,
              isAutomatedReply: true,
              links: { files: [] },
            },
          ],
          files: [],
        }),
      ),
    )
    const capture = await importer()
    await capture.capture({
      ...scope,
      emails: [...scope.emails, { ...scope.emails[0], emailId: '202-emails' }],
    })
    const versions = (await capture.read(101)).emails
    const reference = (index: number, passage = texts[index]) => ({
      kind: 'email',
      versionId: versions.find((v) => v.emailId === `${201 + index}-emails`)!
        .id,
      field: 'body',
      start: texts[index].indexOf(passage),
      end: texts[index].indexOf(passage) + passage.length,
      passage,
    })
    const base = {
      statement: 'Human interpretation',
      knowledge: 'supported',
      claimantRole: 'analyst_inference',
      reviewStatus: 'reviewed',
      location: 'A',
      offer: null,
      definitionVersion: 'synthetic-milestones-v1',
      references: [reference(1)],
    }
    const exchange = {
      ...base,
      category: 'exchange',
      dimension: 'exchange',
      exchange: { classification: 'personal', basis: 'human_content' },
    }
    const first = (
      await analysis.write({ ...exchange, references: [reference(0)] })
    ).fact
    const second = (await analysis.write(exchange)).fact
    for (const classification of [
      'automated',
      'newsletter',
      'quoted_history',
    ]) {
      expect(
        (
          await analysis.write({
            ...exchange,
            exchange: { classification, basis: 'human_content' },
          })
        ).fact,
      ).toMatchObject({ exchange: { classification } })
    }
    for (const invalid of [
      {
        ...exchange,
        exchange: { classification: 'personal', basis: 'provider_flags' },
      },
      { ...exchange, reviewStatus: 'unreviewed' },
    ])
      await expect(analysis.write(invalid)).rejects.toThrow()
    const link = (fact: { factId: string; revisionId: string }) => ({
      factId: fact.factId,
      revisionId: fact.revisionId,
    })
    const reply = {
      ...base,
      category: 'reply_relationship',
      dimension: 'reply_relationship',
      reply: {
        status: 'verified',
        basis: 'explicit_reply_text',
        from: link(second),
        to: link(first),
      },
    }
    const verified = (await analysis.write(reply)).fact
    await expect(
      analysis.write({
        ...reply,
        reply: { ...reply.reply, basis: 'chronology' },
      }),
    ).rejects.toThrow()
    await expect(analysis.write({ ...reply, location: 'B' })).rejects.toThrow()
    await expect(
      analysis.write({ ...reply, reply: { ...reply.reply, to: link(second) } }),
    ).rejects.toThrow()
    expect(
      (
        await analysis.write({
          ...reply,
          reply: { ...reply.reply, status: 'heuristic', basis: 'chronology' },
        })
      ).fact,
    ).toMatchObject({ reply: { status: 'heuristic' } })
    await analysis.write({
      ...reply,
      knowledge: 'unknown',
      references: [],
      reply: {
        status: 'unavailable',
        basis: 'unavailable',
        from: null,
        to: null,
      },
    })
    const milestone = {
      ...base,
      category: 'milestone',
      dimension: 'milestone',
      references: [reference(1, 'Payment received 2026-12-02T10:00:00Z.')],
      milestone: { kind: 'payment', status: 'reported', basis: 'event_report' },
      eventTime: { at: '2026-12-02T10:00:00Z', referenceIndex: 0 },
    }
    const payment = (await analysis.write(milestone)).fact
    await expect(
      analysis.write({
        ...milestone,
        eventTime: { at: '2026-12-02T10:00:00+99:99', referenceIndex: 0 },
      }),
    ).rejects.toThrow()
    await expect(
      analysis.write({
        ...milestone,
        references: [reference(1, 'Choose credit card.')],
        milestone: {
          kind: 'payment',
          status: 'reported',
          basis: 'payment_method_choice',
        },
      }),
    ).rejects.toThrow()
    await expect(
      analysis.write({
        ...milestone,
        references: [reference(1, 'Automated signature notice.')],
        milestone: {
          kind: 'signature',
          status: 'independently_verified',
          basis: 'signature_notice',
        },
      }),
    ).rejects.toThrow()
    await expect(
      analysis.write({ ...milestone, evidenceBasis: 'document_content' }),
    ).rejects.toThrow()
    await expect(
      analysis.write({
        ...milestone,
        eventTime: { ...milestone.eventTime, referenceIndex: 9 },
      }),
    ).rejects.toThrow()
    for (const [kind, passage] of [
      ['creative_approval', 'Creative approved.'],
      ['production', 'Production finished.'],
      ['installation', 'Installation completed.'],
      ['launch', 'Campaign launched.'],
    ])
      await analysis.write({
        ...milestone,
        eventTime: null,
        references: [reference(1, passage)],
        milestone: { kind, status: 'reported', basis: 'event_report' },
      })
    const signature = (
      await analysis.write({
        ...milestone,
        eventTime: null,
        references: [reference(1, 'Automated signature notice.')],
        milestone: {
          kind: 'signature',
          status: 'reported',
          basis: 'signature_notice',
        },
      })
    ).fact
    const unknown = (
      await analysis.write({
        ...milestone,
        knowledge: 'unknown',
        eventTime: null,
        references: [reference(1, 'Choose credit card.')],
        milestone: {
          kind: 'payment',
          status: 'unknown',
          basis: 'payment_method_choice',
        },
      })
    ).fact
    const undated = (await analysis.write({ ...milestone, eventTime: null }))
      .fact
    const earlier = (
      await analysis.write({
        ...milestone,
        references: [
          reference(1, 'Earlier payment received 2026-11-29T10:00:00Z.'),
        ],
        eventTime: { at: '2026-11-29T10:00:00Z', referenceIndex: 0 },
      })
    ).fact
    const snapshot = {
      rev: 'one',
      description: null,
      stageId: 19,
      stageName: 'Complete',
      pipelineId: 7,
      pipelineName: 'Sales',
      status: 'won',
      isComplete: true,
      completePipelineId: 7,
      completeStageId: 19,
      assigneeId: null,
      assigneeEmail: null,
      value: null,
      currency: null,
      sourceIds: [],
      createdAt: null,
      closedAt: null,
    }
    await pool.query(
      "INSERT INTO lead_tracking_state (lead_id, version, snapshot, synced_at) VALUES (101, 'one', $1, now())",
      [JSON.stringify(snapshot)],
    )
    const find = async (id: string) =>
      (await analysis.read()).facts.find((f) => f.factId === id)
    expect(await find(payment.factId)).toMatchObject({
      timing: { phase: 'unknown', recordedCloseAt: null },
    })
    await pool.query(
      'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=101',
      [JSON.stringify({ ...snapshot, closedAt: '2026-12-01T10:00:00+99:99' })],
    )
    expect(await find(payment.factId)).toMatchObject({
      timing: { phase: 'unknown', recordedCloseAt: null },
    })
    await pool.query(
      'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=101',
      [JSON.stringify({ ...snapshot, closedAt: '2026-12-01T10:00:00Z' })],
    )
    expect(await find(payment.factId)).toMatchObject({
      timing: {
        phase: 'post_close',
        eventAt: '2026-12-02T10:00:00Z',
        recordedCloseAt: '2026-12-01T10:00:00Z',
      },
    })
    expect(await find(earlier.factId)).toMatchObject({
      timing: { phase: 'pre_close' },
    })
    expect(await find(signature.factId)).toMatchObject({
      timing: { phase: 'unknown', analyticalRole: 'closing_evidence' },
      currentMilestoneStatus: 'reported',
    })
    expect(await find(unknown.factId)).toMatchObject({
      timing: { phase: 'unknown' },
      currentMilestoneStatus: 'unknown',
    })
    expect(await find(undated.factId)).toMatchObject({
      timing: { phase: 'unknown', eventAt: null },
    })
    expect(payment.references[0].sourceTime).toBe('2026-12-03T10:00:00.000Z')
    expect(payment.references[0].firstObservedAt).not.toBe(
      payment.eventTime?.at,
    )
    expect(payment.reviewedAt).not.toBe(payment.eventTime?.at)
    await analysis.write({
      ...exchange,
      knowledge: 'unknown',
      references: [],
      exchange: { classification: 'unknown', basis: 'provider_flags' },
    })
    const other = createEvidenceAnalysis({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7),
      leadId: 102,
      reviewerId: 'synthetic-admin',
    })
    await expect(other.write(reply)).rejects.toThrow()
    await expect(
      analysis.write({ ...reply, references: [reference(0)] }),
    ).rejects.toThrow()
    const independent = {
      ...milestone,
      milestone: {
        kind: 'payment',
        status: 'independently_verified',
        basis: 'independent_text_record',
        independentReferenceIndex: 1,
      },
    }
    await expect(analysis.write(independent)).rejects.toThrow()
    await expect(
      analysis.write({
        ...independent,
        references: [reference(1), reference(1)],
      }),
    ).rejects.toThrow()
    const noteText =
      'Finance ledger inspection: settlement received 2026-12-02T10:00:00Z. Earlier payment reported, date unknown.'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 101,
                notes: [
                  {
                    id: 401,
                    entityType: 'Notes',
                    note: noteText,
                    createdTime: '2026-12-08T10:00:00+0000',
                    lead: { id: 101 },
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    await capture.capture({
      leadId: 101,
      notes: [
        {
          noteId: 401,
          decision: 'confirmed',
          reviewer: 'synthetic-reviewer',
          reason: 'Reviewed ledger note association',
          reviewedAt: '2026-12-09T10:00:00Z',
        },
      ],
    })
    const note = (await capture.read(101)).notes[0]
    const noteReference = {
      kind: 'note',
      versionId: note.id,
      field: 'note',
      start: 0,
      end: noteText.length,
      passage: noteText,
    }
    const independentlyVerified = (
      await analysis.write({
        ...independent,
        references: [milestone.references[0], noteReference],
      })
    ).fact
    expect(await find(independentlyVerified.factId)).toMatchObject({
      currentMilestoneStatus: 'independently_verified',
      timing: { phase: 'post_close' },
    })
    const lateNote = (
      await analysis.write({
        ...milestone,
        eventTime: null,
        references: [noteReference],
      })
    ).fact
    expect(lateNote.references[0].sourceTime).toBe('2026-12-08T10:00:00.000Z')
    expect(await find(lateNote.factId)).toMatchObject({
      timing: { phase: 'unknown', eventAt: null },
    })
    await pool.query(
      'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=101',
      [
        JSON.stringify({
          ...snapshot,
          status: 'open',
          closedAt: '2026-12-01T10:00:00Z',
        }),
      ],
    )
    expect(await find(payment.factId)).toMatchObject({
      timing: { phase: 'unknown', recordedCloseAt: null },
    })
    await pool.query(
      'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=101',
      [JSON.stringify({ ...snapshot, closedAt: '2026-12-01T10:00:00Z' })],
    )
    await analysis.write({
      ...exchange,
      references: [reference(0)],
      factId: first.factId,
      expectedRevisionId: first.revisionId,
      exchange: { classification: 'quoted_history', basis: 'human_content' },
    })
    expect(await find(verified.factId)).toMatchObject({
      currentlySupported: false,
      currentReplyStatus: 'unavailable',
    })
    await capture.capture({
      ...scope,
      emails: [
        { ...scope.emails[0], emailId: '202-emails', decision: 'uncertain' },
      ],
    })
    expect(await find(payment.factId)).toMatchObject({
      currentlySupported: false,
      currentMilestoneStatus: 'unknown',
      timing: { phase: 'unknown' },
    })
    expect(await find(signature.factId)).toMatchObject({
      currentlySupported: false,
      currentMilestoneStatus: 'unknown',
      timing: { phase: 'unknown', analyticalRole: 'unknown' },
    })
    expect(
      (await analysis.read()).history.find((f) => f.factId === payment.factId),
    ).toMatchObject({ milestone: { status: 'reported' } })
    vi.unstubAllEnvs()
  },
  30000,
)

it.skipIf(!enabled)(
  'gates analysis on the coverage version and unapproved release without bypassing lead authorization',
  async () => {
    const capture = await importer([101, 999])
    const gate = Reflect.get(capture, 'analysisGate')
    const result = await gate(101, 'lead-evidence-coverage-v1')
    expect(result.coverage.contractVersion).toBe('lead-evidence-coverage-v1')
    expect(result).toMatchObject({
      available: false,
      contractAccepted: true,
      individualInspectionAvailable: true,
      outstandingGates: [
        'production_coverage_capacity_assessment',
        'retention_duration_approval',
        'permitted_readers_approval',
        'deletion_handling_approval',
        'encryption_key_recovery_rotation_approval',
      ],
    })
    expect(result.coverage.limitations.length).toBeGreaterThan(0)
    expect(await gate(101, 'unknown-version')).toMatchObject({
      available: false,
      contractAccepted: false,
    })
    await expect(gate(102, 'lead-evidence-coverage-v1')).rejects.toThrow(
      'Lead access denied',
    )
    await expect(gate(999, 'lead-evidence-coverage-v1')).rejects.toThrow(
      'Lead was not created by this platform',
    )
    expect(
      (await pool.query('SELECT count(*) FROM lead_records')).rows[0].count,
    ).toBe('0')
  },
)

it.skipIf(!enabled)(
  'keeps stale sources visible when a different source was freshly checked',
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/301-files'))
          return new Response(pdf, {
            headers: { 'content-type': 'application/pdf' },
          })
        return Response.json(
          email(
            '301-files',
            url.includes('202-emails') ? '202-emails' : '201-emails',
          ),
        )
      }),
    )
    const capture = await importer()
    await capture.capture({
      ...scope,
      emails: [scope.emails[0], { ...scope.emails[0], emailId: '202-emails' }],
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 3600000)
      await capture.capture(scope)
      const report = await capture.coverage(101)
      expect(report.emails.checks.freshness).toBe('stale')
      expect(report.emails.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sourceId: '201-emails',
            freshness: 'fresh',
          }),
          expect.objectContaining({
            sourceId: '202-emails',
            freshness: 'stale',
          }),
        ]),
      )
      expect(report.attachments.checks.freshness).toBe('stale')
      expect(report.emails.discovery.sweepCompletedAt).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  },
)

it.skipIf(!enabled)(
  'reports never checked separately from a checked-empty provider-visible sweep without enrolling history',
  async () => {
    const capture = await importer([101, 999])
    // Reflect allows the red contract to be committed before the method exists.
    const coverage = Reflect.get(capture, 'coverage')
    const unseen = await coverage(101)
    expect(unseen.eligibility).toMatchObject({
      eligible: true,
      provenance: 'nutshell_leads.platform_created_at',
    })
    expect(unseen.emails.discovery.state).toBe('never_checked')
    expect(unseen.emails.checks.lastAttemptedAt).toBeNull()
    expect(unseen.emails.counts).toMatchObject({
      uniqueSources: 0,
      versions: 0,
    })
    expect(unseen.outcomes).toMatchObject({
      freshness: 'unknown',
      status: null,
      isComplete: null,
    })
    await pool.query(
      `UPDATE nutshell_leads SET email_capture = $1 WHERE nutshell_lead_id = 101`,
      [
        JSON.stringify({
          state: 'idle',
          attempts: 0,
          nextAttemptAt: '2026-12-01T10:15:00Z',
          lastSyncedAt: '2026-12-01T10:00:00Z',
          knownEmailCount: 0,
          paginationComplete: true,
        }),
      ],
    )
    const empty = await coverage(101)
    expect(empty.emails.discovery).toMatchObject({
      state: 'checked_empty',
      scope: 'provider_visible_lead_timeline',
      completeMailbox: false,
      sweepCompletedAt: '2026-12-01T10:00:00Z',
    })
    expect(empty.emails.checks.freshness).toBe('stale')
    await expect(coverage(999)).rejects.toThrow(
      'Lead was not created by this platform',
    )
    expect(
      (await pool.query('SELECT count(*) FROM lead_records')).rows[0].count,
    ).toBe('0')
    await pool.query(
      'UPDATE nutshell_leads SET email_capture = NULL WHERE nutshell_lead_id = 101',
    )
  },
)

it.skipIf(!enabled)(
  'coverage separates source identities, versions, retry attempts and body availability without exposing originals',
  async () => {
    let body = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('204-emails'))
          return new Response(null, { status: 403 })
        const detail = email(
          '301-files',
          url.includes('202-emails') ? '202-emails' : '201-emails',
        )
        detail.files[0].mimetype = 'text/plain'
        return Response.json({
          ...detail,
          emails: [
            {
              ...detail.emails[0],
              body: url.includes('202-emails') ? null : body,
              subject: 'PRIVATE SUBJECT',
            },
          ],
        })
      }),
    )
    const capture = await importer()
    const selection = {
      leadId: 101,
      emails: ['201-emails', '202-emails', '203-emails', '204-emails'].map(
        (emailId) => ({
          ...scope.emails[0],
          emailId,
          decision: emailId === '203-emails' ? 'uncertain' : 'confirmed',
        }),
      ),
    }
    await capture.capture(selection)
    await capture.capture(selection)
    const before = await capture.coverage(101)
    expect(before.emails.counts).toMatchObject({
      uniqueSources: 4,
      versions: 2,
      retained: 1,
      missing: 1,
      ambiguous: 1,
      inaccessible: 1,
    })
    expect(before.emails.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: '201-emails',
          body: 'empty',
          attempts: 2,
        }),
        expect.objectContaining({
          sourceId: '202-emails',
          body: 'missing',
          attempts: 2,
        }),
      ]),
    )
    expect(before.attachments.counts).toMatchObject({
      uniqueSources: 2,
      versions: 2,
      unsupported: 2,
    })
    body = 'PRIVATE BODY'
    await capture.capture(scope)
    const report = await capture.coverage(101)
    expect(report.emails.counts).toMatchObject({
      uniqueSources: 4,
      versions: 3,
    })
    expect(report.emails.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: '201-emails',
          body: 'nonempty',
          versions: 2,
          attempts: 3,
        }),
      ]),
    )
    expect(report.emails.needsInvestigation).toBe(true)
    expect(report.emails.needsRetry).toBe(true)
    expect(JSON.stringify(report)).not.toMatch(
      /PRIVATE|encrypted|contract.pdf|reviewer|reason/,
    )
    body = ''
    await capture.capture(scope)
    expect((await capture.coverage(101)).emails.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: '201-emails',
          body: 'empty',
          versions: 2,
          attempts: 4,
        }),
      ]),
    )
    const wrongAccount = createAttachmentCapture({
      pool,
      accountId: 'other-account',
      credentials: 'synthetic',
      encryptionKey: Buffer.alloc(32, 7),
      allowedLeadIds: [101],
    })
    await expect(wrongAccount.coverage(101)).rejects.toThrow(
      'Lead account mismatch',
    )
    await expect(capture.coverage(102)).rejects.toThrow('Lead access denied')
  },
)

it.skipIf(!enabled)(
  'serves coverage only to admins, never caches, and exposes expected notes, checkpoints and independent stale outcomes',
  async () => {
    const routePath = '../app/api/nutshell/lead-tracking/[id]/coverage/route'
    const { GET } = await import(routePath)
    const request = (id = '101') =>
      GET(new Request('https://example.test/coverage'), {
        params: Promise.resolve({ id }),
      })
    for (const role of [null, 'sales']) {
      session.role = role
      const denied = await request()
      expect(denied.status).toBe(403)
      expect(denied.headers.get('cache-control')).toBe('no-store')
    }
    session.role = 'admin'
    expect((await request('0')).status).toBe(400)
    expect((await request('999')).status).toBe(404)
    await pool.query(
      `UPDATE nutshell_leads SET note_delivery = $1, email_capture = $2 WHERE nutshell_lead_id = 101`,
      [
        JSON.stringify({
          state: 'verified',
          noteId: 501,
          checkedAt: '2026-12-01T10:00:00Z',
          contentHash: 'private-hash',
        }),
        JSON.stringify({
          state: 'partial',
          attempts: 2,
          nextAttemptAt: '2026-12-01T10:15:00Z',
          knownEmailCount: 0,
          paginationComplete: false,
          scan: {
            nextPage: 3,
            pending: [
              {
                emailId: '201-emails',
                decision: 'uncertain',
                reason: 'PRIVATE REASON',
              },
            ],
            paginationComplete: false,
            hasGaps: true,
          },
        }),
      ],
    )
    const snapshot = {
      rev: 'one',
      description: 'PRIVATE DESCRIPTION',
      stageId: 18,
      stageName: 'Proposal',
      pipelineId: 7,
      pipelineName: 'Sales',
      status: 'won',
      isComplete: false,
      completePipelineId: 7,
      completeStageId: 19,
      assigneeId: null,
      assigneeEmail: null,
      value: null,
      currency: null,
      sourceIds: [],
      createdAt: null,
      closedAt: null,
    }
    await pool.query(
      `INSERT INTO lead_tracking_state (lead_id, version, snapshot, synced_at) VALUES (101, 'one', $1, '2026-12-01T10:00:00Z')`,
      [JSON.stringify(snapshot)],
    )
    const response = await request()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const report = await response.json()
    expect(report.expectedSources.transcriptNote).toMatchObject({
      noteId: 501,
      deliveryState: 'verified',
      retained: false,
    })
    expect(report.emails.discovery).toMatchObject({
      state: 'attempted_without_success',
      sweepCompletedAt: null,
      checkpoint: { nextPage: 3, pendingCount: 1, hasGaps: true },
    })
    expect(report.emails.counts).toMatchObject({
      uniqueSources: 1,
      ambiguous: 1,
      attempts: 0,
    })
    expect(report.outcomes).toMatchObject({
      freshness: 'stale',
      status: 'won',
      isComplete: false,
    })
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE|private-hash|reason/)
    await pool.query(
      `UPDATE lead_tracking_state SET snapshot = $1, synced_at = now() WHERE lead_id = 101`,
      [
        JSON.stringify({
          ...snapshot,
          status: 'open',
          stageId: 19,
          isComplete: true,
        }),
      ],
    )
    expect((await (await request()).json()).outcomes).toMatchObject({
      freshness: 'fresh',
      status: 'open',
      isComplete: true,
    })
    await pool.query(
      `UPDATE nutshell_leads SET email_capture = $1 WHERE nutshell_lead_id = 101`,
      [
        JSON.stringify({
          state: 'partial',
          attempts: 2,
          nextAttemptAt: '2099-01-01T00:00:00Z',
          lastSyncedAt: '2026-12-01T10:00:00Z',
          knownEmailCount: 1,
          paginationComplete: true,
        }),
      ],
    )
    const completedWithGaps = await (await request()).json()
    expect(completedWithGaps.emails.checks.freshness).toBe('stale')
    expect(completedWithGaps.emails.discovery.sweepCompletedAt).toBe(
      '2026-12-01T10:00:00Z',
    )
    await pool.query(
      `INSERT INTO lead_records (nutshell_lead_id, account_id) VALUES (101, 'other-account')`,
    )
    const mismatch = await request()
    expect(mismatch.status).toBe(503)
    expect(mismatch.headers.get('cache-control')).toBe('no-store')
  },
)

it.skipIf(!enabled)(
  'rejects an allowed ID without a platform creation record before reading any evidence',
  async () => {
    const capture = await importer([999])
    const fetcher = vi.fn(async () => Response.json(email()))
    vi.stubGlobal('fetch', fetcher)
    await expect(capture.capture({ ...scope, leadId: 999 })).rejects.toThrow(
      'Lead was not created by this platform',
    )
    expect(fetcher).not.toHaveBeenCalled()
  },
)

it.skipIf(!enabled)(
  'captures an empty-body PDF with source provenance and preserves its first observation on retry',
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/301-files')
          ? new Response(pdf, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    const capture = await importer()
    const run = await capture.capture(scope)
    expect(run.state).toBe('completed')
    const first = await capture.read(101)
    expect(first.attachments).toHaveLength(1)
    expect(first.attachments[0]).toMatchObject({
      emailId: '201-emails',
      fileId: '301-files',
      filename: 'contract.pdf',
      state: 'captured',
      occurredAt: null,
      sourceCreatedAt: '2026-12-01T10:00:00.000Z',
    })
    expect(
      await capture.original(101, first.attachments[0].documentId!),
    ).toEqual(pdf)
    await capture.capture(scope)
    const retry = await capture.read(101)
    expect(retry.attachments).toEqual(first.attachments)
    expect(retry.runs).toHaveLength(2)
    expect(retry.runs[0].scope).toEqual(scope.emails)
    expect(retry.runs[1].manifest).toMatchObject([
      {
        files: [
          {
            attachmentId: first.attachments[0].id,
            versionHash: first.attachments[0].versionHash,
          },
        ],
      },
    ])
    expect(JSON.stringify(retry)).not.toContain('synthetic-credentials')
    expect(JSON.stringify(retry)).not.toContain('href')
  },
)

it.skipIf(!enabled)(
  'keeps separate occurrences for shared bytes and appends changed bytes under the same source identity',
  async () => {
    const capture = await importer([102])
    const request = {
      leadId: 102,
      emails: ['202-emails', '203-emails'].map((emailId) => ({
        ...scope.emails[0],
        emailId,
      })),
    }
    let bytes = pdf
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/files/'))
          return new Response(bytes, {
            headers: { 'content-type': 'application/pdf' },
          })
        const emailId = url.split('/').at(-1)!
        return Response.json(email('302-files', emailId))
      }),
    )
    await capture.capture(request)
    const first = await capture.read(102)
    expect(first.attachments).toHaveLength(2)
    expect(first.documents).toHaveLength(1)
    expect(first.attachments[0].documentId).toBe(
      first.attachments[1].documentId,
    )
    bytes = Buffer.from('%PDF-1.7\nchanged schedule B\n%%EOF')
    await capture.capture({ ...request, emails: request.emails.slice(0, 1) })
    const changed = await capture.read(102)
    expect(changed.attachments).toHaveLength(3)
    expect(changed.documents).toHaveLength(2)
    expect(changed.attachments.slice(0, 2)).toEqual(first.attachments)
    expect(
      await capture.original(102, changed.attachments[2].documentId!),
    ).toEqual(bytes)
    expect(
      await capture.original(102, first.attachments[0].documentId!),
    ).toEqual(pdf)
  },
)

it.skipIf(!enabled)(
  'retains a failed listing and a partial download, then retries without duplicating successful sources',
  async () => {
    const capture = await importer([103])
    const request = {
      leadId: 103,
      emails: ['204-emails', '205-emails'].map((emailId) => ({
        ...scope.emails[0],
        emailId,
      })),
    }
    let attempt = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/205-emails') && attempt === 0)
          return new Response(null, { status: 503 })
        if (url.endsWith('/304-files') && attempt === 0)
          return new Response(pdf, {
            headers: {
              'content-type': 'application/pdf',
              'content-length': '1000',
            },
          })
        if (url.includes('/files/'))
          return new Response(pdf, {
            headers: { 'content-type': 'application/pdf' },
          })
        const emailId = url.split('/').at(-1)!
        return Response.json(
          email(emailId === '204-emails' ? '304-files' : '305-files', emailId),
        )
      }),
    )
    expect((await capture.capture(request)).state).toBe('partial')
    const failed = await capture.read(103)
    expect(failed.documents).toHaveLength(0)
    expect(failed.attachments[0].state).toBe('truncated')
    expect(failed.runs[0].manifest).toMatchObject([
      { emailId: '204-emails', files: [{ state: 'truncated' }] },
      { emailId: '205-emails', state: 'listing_failed' },
    ])
    attempt++
    expect((await capture.capture(request)).state).toBe('completed')
    const recovered = await capture.read(103)
    expect(recovered.attachments).toHaveLength(3)
    expect(recovered.documents).toHaveLength(1)
    expect(recovered.runs[0]).toEqual(failed.runs[0])
    await capture.capture(request)
    expect((await capture.read(103)).attachments).toEqual(recovered.attachments)
  },
)

it.skipIf(!enabled)(
  'finishes metadata-only captures when the application clock is behind the database clock',
  async () => {
    const capture = await importer([104])
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const run = await capture.capture({
        leadId: 104,
        emails: [{ ...scope.emails[0], decision: 'rejected' }],
      })
      expect(run.state).toBe('completed')
      const retained = (await capture.read(104)).runs[0]
      expect(Date.parse(retained.endedAt!)).toBeGreaterThanOrEqual(
        Date.parse(retained.startedAt),
      )
    } finally {
      vi.useRealTimers()
    }
  },
)

it.skipIf(!enabled)(
  'records reviewed rejected and uncertain associations without requesting their contents, and denies out-of-scope access',
  async () => {
    const existing = await existingDocument()
    const capture = await importer([104])
    const fetcher = vi.fn(() => {
      throw new Error('Must not fetch unrelated content')
    })
    vi.stubGlobal('fetch', fetcher)
    await capture.capture({
      leadId: 104,
      emails: [
        { ...scope.emails[0], decision: 'rejected' },
        { ...scope.emails[0], emailId: '206-emails', decision: 'uncertain' },
      ],
    })
    const result = await capture.read(104)
    expect(result.attachments).toHaveLength(0)
    expect(result.runs[0].manifest).toMatchObject([
      { state: 'rejected' },
      { state: 'uncertain' },
    ])
    await expect(capture.capture(scope)).rejects.toThrow('Lead access denied')
    await expect(capture.read(101)).rejects.toThrow('Lead access denied')
    await expect(capture.original(101, existing.documentId!)).rejects.toThrow(
      'Lead access denied',
    )
    await expect(capture.original(104, existing.documentId!)).rejects.toThrow(
      'Document unavailable',
    )
    expect(fetcher).not.toHaveBeenCalled()
  },
)

it.skipIf(!enabled)(
  'rejects credential-bearing unsafe URLs and redirects, retaining unsupported and unavailable metadata',
  async () => {
    const capture = await importer([105])
    const request = {
      leadId: 105,
      emails: [{ ...scope.emails[0], emailId: '207-emails' }],
    }
    const detail = email('307-files', '207-emails')
    const file = detail.files[0]
    detail.files = [
      { ...file, href: 'https://evil.example/contract.pdf?token=secret' },
      { ...file, id: '308-files', mimetype: 'application/zip' },
      { ...file, id: '309-files', isAvailable: false },
      {
        ...file,
        id: '310-files',
        href: `${origin}/rest/emails/207-emails/files/310-files`,
      },
    ]
    detail.emails[0].links.files = detail.files.map((f) => f.id)
    const fetcher = vi.fn(async (url: string, options: RequestInit) => {
      expect(new URL(url).origin).toBe(origin)
      expect(options.redirect).toBe('error')
      return url.endsWith('/310-files')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/' },
          })
        : Response.json(detail)
    })
    vi.stubGlobal('fetch', fetcher)
    expect((await capture.capture(request)).state).toBe('partial')
    const result = await capture.read(105)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments.map((a) => a.state)).toEqual([
      'quarantined',
      'unsupported',
      'unavailable',
      'inaccessible',
    ])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(result)).not.toContain('secret')
  },
)

it.skipIf(!enabled)(
  'does not accept missing attachment rows, foreign accounts, or conflicting lead associations as complete',
  async () => {
    await existingDocument()
    const capture = await importer([106])
    let detail = email('311-files', '208-emails')
    detail.files = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(detail)),
    )
    const request = {
      leadId: 106,
      emails: [{ ...scope.emails[0], emailId: '208-emails' }],
    }
    // The email itself is now retained even though its attachment rows are missing.
    expect((await capture.capture(request)).state).toBe('partial')
    detail = email('311-files', '208-emails')
    detail.meta.instanceId = 'another-account'
    expect((await capture.capture(request)).state).toBe('failed')
    // 201-emails was already captured for 101, and cannot silently move to 106.
    expect((await capture.capture({ ...scope, leadId: 106 })).state).toBe(
      'failed',
    )
    const result = await capture.read(106)
    expect(result.attachments).toHaveLength(0)
    expect(result.runs[2].manifest).toMatchObject([
      { state: 'association_conflict' },
    ])
    const original = await (await importer()).coverage(101)
    expect(original.attachments.counts).toMatchObject({
      retained: 1,
      ambiguous: 1,
    })
  },
)

it.skipIf(!enabled).each([
  { label: 'explicit empty links', links: { files: [] }, state: 'completed' },
  {
    label: 'missing related file rows',
    links: { files: ['301-files'] },
    state: 'partial',
  },
  { label: 'missing file links', links: {}, state: 'partial' },
])(
  'handles an omitted related-files collection with $label',
  async ({ links, state }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [{ id: '201-emails', body: 'Full customer reply.', links }],
        }),
      ),
    )
    const capture = await importer()
    expect((await capture.capture(scope)).state).toBe(state)
    const result = await capture.read(101)
    expect(result.attachments).toHaveLength(0)
    expect(result.emails).toHaveLength(1)
    expect((await capture.emailOriginal(101, result.emails[0].id)).body).toBe(
      'Full customer reply.',
    )
    const { attachments } = await capture.coverage(101)
    expect(attachments.checks.freshness).toBe(
      state === 'completed' ? 'fresh' : 'unknown',
    )
  },
)

it.skipIf(!enabled)(
  'persists source revision and timestamps before downloading, with unknown action time left unknown',
  async () => {
    const capture = await importer()
    const detail = email()
    const revised = {
      ...detail,
      files: [
        { ...detail.files[0], rev: 'revision-2', modifiedTime: 1796122800 },
      ],
    }
    let observed = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/files/')) return Response.json(revised)
        const during = await capture.read(101)
        expect(during.runs[0].state).toBe('running')
        expect(during.runs[0].manifest).toMatchObject([
          {
            files: [
              {
                sourceRevision: 'revision-2',
                sourceCreatedAt: '2026-12-01T10:00:00.000Z',
                sourceModifiedAt: '2026-12-01T11:00:00.000Z',
                state: 'pending',
              },
            ],
          },
        ])
        observed = true
        return new Response(pdf, {
          headers: { 'content-type': 'application/pdf' },
        })
      }),
    )
    await capture.capture(scope)
    expect(observed).toBe(true)
    const result = await capture.read(101)
    expect(result.attachments[0].occurredAt).toBeNull()
  },
)

it.skipIf(!enabled)(
  'bounds downloads without trusting Content-Length and does not retain non-PDF response bodies',
  async () => {
    const capture = await importer()
    let bytes = Buffer.alloc(10 * 1024 * 1024 + 1, 65)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(bytes, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    bytes = Buffer.from('<html>not a PDF</html>')
    expect((await capture.capture(scope)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments.map((a) => a.state)).toEqual(['quarantined'])
  },
)

it.skipIf(!enabled)(
  'does not mistake a partial HTTP response for a complete original',
  async () => {
    const capture = await importer()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(pdf, {
              status: 206,
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments[0].state).toBe('truncated')
  },
)

it.skipIf(!enabled)(
  'concurrent imports preserve one source version, and originals cannot be decrypted with a different key',
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(pdf, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    const capture = await importer()
    await Promise.all([capture.capture(scope), capture.capture(scope)])
    const result = await capture.read(101)
    expect(result.attachments).toHaveLength(1)
    expect(result.documents).toHaveLength(1)
    expect(result.runs.map((r) => r.state)).toEqual(['completed', 'completed'])
    const wrongKey = createAttachmentCapture({
      pool,
      accountId: 'synthetic-account',
      credentials: 'synthetic',
      encryptionKey: Buffer.alloc(32, 8),
      allowedLeadIds: [101],
    })
    await expect(
      wrongKey.original(101, result.documents[0].id),
    ).rejects.toThrow()
  },
)

it.skipIf(!enabled)(
  'preserves the full transcript-bearing note, its source revision, and edits without rewriting earlier content',
  async () => {
    const capture = await importer()
    const text =
      'Goals: local awareness\n\n--- CALL TRANSCRIPT ---\n\nSales Rep: What is your budget?\nCaller: $4,000, if the board is available.\n'
    let note = {
      id: 401,
      rev: '1',
      entityType: 'Notes',
      createdTime: '2026-12-01T10:00:00+0000',
      date: '2026-11-30T09:00:00+0000',
      note: text,
      noteMarkup: text,
      noteHtml: '<p>Original HTML</p>',
      user: { id: 7 },
      originId: 283,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({ result: { id: 101, notes: [note] } })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    const request = {
      leadId: 101,
      notes: [
        {
          noteId: 401,
          decision: 'confirmed',
          reviewer: 'local-reviewer',
          reason: 'Lead note contains the recorded call transcript',
          reviewedAt: '2026-12-01T12:00:00Z',
          contentKind: 'contains_transcript',
        },
      ],
    }
    expect((await capture.capture(request)).state).toBe('completed')
    const first = await capture.read(101)
    expect(first.notes).toHaveLength(1)
    expect(first.notes[0]).toMatchObject({
      noteId: 401,
      sourceRevision: '1',
      contentKind: 'contains_transcript',
      occurredAt: null,
      sourceCreatedAt: '2026-12-01T10:00:00.000Z',
      sourceLoggedAt: '2026-11-30T09:00:00.000Z',
    })
    expect(await capture.noteOriginal(101, first.notes[0].id)).toEqual({
      note: text,
      noteMarkup: text,
      noteHtml: '<p>Original HTML</p>',
    })
    expect(JSON.stringify(first)).not.toContain('What is your budget?')
    await capture.capture(request)
    expect((await capture.read(101)).notes).toEqual(first.notes)
    note = {
      ...note,
      rev: '2',
      note: `${text}Sales Rep: I will check availability.\n`,
    }
    await capture.capture(request)
    const revised = await capture.read(101)
    expect(revised.notes).toHaveLength(2)
    expect(revised.notes[0]).toEqual(first.notes[0])
    expect((await capture.noteOriginal(101, revised.notes[1].id)).note).toBe(
      note.note,
    )
    expect((await capture.noteOriginal(101, first.notes[0].id)).note).toBe(text)
    await expect(
      (await importer([102])).noteOriginal(101, first.notes[0].id),
    ).rejects.toThrow('Lead access denied')
    await expect(
      capture.noteOriginal(101, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toThrow('Note unavailable')
  },
)

it.skipIf(!enabled)(
  'keeps missing notes visible as gaps and does not label an unclassified note as a transcript',
  async () => {
    const capture = await importer()
    const request = {
      leadId: 101,
      notes: [402, 403].map((noteId) => ({
        noteId,
        decision: 'confirmed',
        reviewer: 'local-reviewer',
        reason: 'Reviewed lead membership',
        reviewedAt: '2026-12-01T12:00:00Z',
      })),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 101,
                notes: [
                  {
                    id: 402,
                    rev: '1',
                    entityType: 'Notes',
                    note: 'AI summary: prospect may be interested.',
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    expect((await capture.capture(request)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0].contentKind).toBe('unknown')
    expect(result.notes[0].sourceCreatedAt).toBeNull()
    expect(result.runs[0].manifest).toMatchObject([
      { noteId: 402, state: 'captured' },
      { noteId: 403, state: 'unavailable' },
    ])
    await pool.query(
      `UPDATE nutshell_leads SET note_delivery=$1, transcript_capture=$2 WHERE nutshell_lead_id=101`,
      [
        { state: 'verified', noteId: 403 },
        {
          state: 'pending',
          attempts: 1,
          nextAttemptAt: new Date().toISOString(),
        },
      ],
    )
    expect((await capture.coverage(101)).notes.sources).toContainEqual(
      expect.objectContaining({ sourceId: '402', freshness: 'not_scheduled' }),
    )
  },
)

it.skipIf(!enabled)(
  'does not fetch unconfirmed notes or accept transcripts from a different account or lead',
  async () => {
    const capture = await importer()
    const source = {
      noteId: 404,
      decision: 'uncertain',
      reviewer: 'local-reviewer',
      reason: 'Association not confirmed',
      reviewedAt: '2026-12-01T12:00:00Z',
    }
    const fetcher = vi.fn(async () =>
      Response.json({
        meta: { instanceId: 'other-account' },
        leads: [{ id: '101-leads' }],
      }),
    )
    vi.stubGlobal('fetch', fetcher)
    await capture.capture({ leadId: 101, notes: [source] })
    expect(fetcher).not.toHaveBeenCalled()
    source.decision = 'confirmed'
    expect(
      (await capture.capture({ leadId: 101, notes: [source] })).state,
    ).toBe('failed')
    expect(fetcher).toHaveBeenCalledTimes(1)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 102,
                notes: [
                  {
                    id: 404,
                    entityType: 'Notes',
                    note: 'Another lead transcript',
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    expect(
      (await capture.capture({ leadId: 101, notes: [source] })).state,
    ).toBe('failed')
    expect((await capture.read(101)).notes).toHaveLength(0)
  },
)

it.skipIf(!enabled)(
  'preserves complete sales and client email bodies and recipients without stripping quoted history, and versions edits',
  async () => {
    const capture = await importer()
    const body =
      'Hi Alex,\nHere is the proposal.\n\nRegards, Sales\n> Client: Can you send pricing?\n' +
      'Long message text. '.repeat(9000)
    const outbound = {
      id: '201-emails',
      subject: 'Re: Billboard campaign',
      body,
      bodyHtml: '<p>Hi Alex,</p><blockquote>Can you send pricing?</blockquote>',
      createdTime: 1796119200,
      sentTime: 1796119260,
      isEmailAutomation: false,
      links: {
        from: ['Sales <sales@example.test>'],
        to: ['Alex <client@example.test>'],
        cc: ['Manager <manager@example.test>'],
        bcc: [],
        files: [],
      },
    }
    const inbound = {
      ...outbound,
      id: '202-emails',
      body: 'Yes, if the northbound board is available.\n\n> ' + body,
      bodyHtml: null,
      sentTime: 1796211060,
      links: {
        ...outbound.links,
        from: outbound.links.to,
        to: outbound.links.from,
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [url.endsWith('201-emails') ? outbound : inbound],
          files: [],
        }),
      ),
    )
    const request = {
      leadId: 101,
      emails: [scope.emails[0], { ...scope.emails[0], emailId: '202-emails' }],
    }
    expect((await capture.capture(request)).state).toBe('completed')
    const first = await capture.read(101)
    expect(first.emails).toHaveLength(2)
    const sent = first.emails.find(
      (e: { emailId: string }) => e.emailId === '201-emails',
    )!
    const received = first.emails.find(
      (e: { emailId: string }) => e.emailId === '202-emails',
    )!
    expect(await capture.emailOriginal(101, sent.id)).toMatchObject({
      subject: outbound.subject,
      body,
      bodyHtml: outbound.bodyHtml,
      from: outbound.links.from,
      to: outbound.links.to,
      cc: outbound.links.cc,
      bcc: [],
      isEmailAutomation: false,
      replyProvenance: {
        state: 'not_exposed',
        source: 'nutshell-rest-email',
      },
    })
    expect(await capture.emailOriginal(101, received.id)).toMatchObject({
      body: inbound.body,
      bodyHtml: null,
      from: inbound.links.from,
      to: inbound.links.to,
    })
    expect(sent.sourceSentAt).toBe('2026-12-01T10:01:00.000Z')
    expect(received.sourceSentAt).toBe('2026-12-02T11:31:00.000Z')
    expect(JSON.stringify(first)).not.toContain('Can you send pricing?')
    await capture.capture(request)
    expect((await capture.read(101)).emails).toEqual(first.emails)
    outbound.body = 'Corrected price.\n' + body
    outbound.isEmailAutomation = true
    await capture.capture(request)
    const changed = await capture.read(101)
    expect(changed.emails).toHaveLength(3)
    expect(
      await capture.emailOriginal(101, changed.emails[2].id),
    ).toMatchObject({
      body: outbound.body,
      isEmailAutomation: true,
    })
    expect((await capture.emailOriginal(101, sent.id)).body).toBe(body)
    await expect(
      (await importer([102])).emailOriginal(101, sent.id),
    ).rejects.toThrow('Lead access denied')
    const wrongLead = await importer([101, 102])
    expect((await wrongLead.capture({ ...request, leadId: 102 })).state).toBe(
      'failed',
    )
    expect((await wrongLead.read(102)).emails).toHaveLength(0)
    await expect(wrongLead.emailOriginal(102, sent.id)).rejects.toThrow(
      'Email unavailable',
    )
  },
)

it.skipIf(!enabled)(
  'retains full email text even when attachment listing fails, and distinguishes absent bodies from empty ones',
  async () => {
    const capture = await importer()
    let message: Record<string, unknown> = {
      id: '201-emails',
      subject: 'Re: Signed agreement',
      body: 'Returned below.\n\nClient signature',
      links: { files: ['301-files'] },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [message],
          files: [],
        }),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    let result = await capture.read(101)
    expect(result.emails).toHaveLength(1)
    expect((await capture.emailOriginal(101, result.emails[0].id)).body).toBe(
      message.body,
    )
    message = {
      id: '201-emails',
      excerpt: 'Only a snippet',
      links: { files: [] },
    }
    expect((await capture.capture(scope)).state).toBe('partial')
    result = await capture.read(101)
    expect(result.emails[1].contentState).toBe('missing')
    expect(
      (await capture.emailOriginal(101, result.emails[1].id)).body,
    ).toBeNull()
    message = { ...message, body: '' }
    expect((await capture.capture(scope)).state).toBe('completed')
    result = await capture.read(101)
    expect(result.emails[2].contentState).toBe('captured')
    expect((await capture.emailOriginal(101, result.emails[2].id)).body).toBe(
      '',
    )
    message = {
      id: '201-emails',
      bodyHtml: '<p>HTML-only customer reply</p>',
      links: { files: [] },
    }
    expect((await capture.capture(scope)).state).toBe('completed')
    result = await capture.read(101)
    expect(await capture.emailOriginal(101, result.emails[3].id)).toMatchObject(
      { body: null, bodyHtml: message.bodyHtml },
    )
  },
)
