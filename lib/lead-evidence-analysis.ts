import { randomUUID } from 'node:crypto'
import { referenceValidator } from './lead-evidence-references'
import { revisionStore, type Stored } from './lead-analysis-revisions'
import { AnalysisError } from './lead-analysis-error'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { createAttachmentCapture } from './lead-attachment-capture'
import { analysisApproval } from './lead-analysis-approval'
import { evidenceTimestamp } from './evidence-timestamp'
import { outcomeReport } from './lead-evidence-coverage'
import { readLeadValues } from './lead-value'
import { factSchema, constraintSchema } from './lead-evidence-facts'

type Fact = z.infer<typeof factSchema>
type ValidateReferences = ReturnType<typeof referenceValidator>

function requiresCurrentSource(fact: Fact) {
  return !!(fact.exchange || fact.reply || fact.milestone || fact.eventTime)
}

const reviewedText = z.object({
  reviewStatus: z.literal('reviewed'),
  knowledge: z.literal('supported'),
  evidenceBasis: z.literal('retained_text'),
  references: z.array(z.unknown()).min(1),
})

/** Server-only capability. HTTP adapters must bind reviewerId to an admin session. */
export function createEvidenceAnalysis(options: {
  pool: Pool
  accountId: string
  encryptionKey: Buffer
  leadId: number
  reviewerId: string
}) {
  const { pool, accountId, encryptionKey: key, leadId, reviewerId } = options
  const revisions = revisionStore(accountId, key)
  async function gate(readClient?: PoolClient) {
    const capture = createAttachmentCapture({
      ...options,
      readClient,
      allowedLeadIds: [leadId],
      credentials: 'analysis-read-only',
    })
    const result = await capture.analysisGate(
      leadId,
      'lead-evidence-coverage-v1',
    )
    if (!result.contractAccepted || !result.available)
      throw new AnalysisError(503, 'Analysis approval unavailable')
    const { coverage } = result
    return {
      coverage,
      capture,
      validateReferences: referenceValidator(
        capture,
        readClient ?? pool,
        leadId,
        coverage,
      ),
    }
  }

  async function read() {
    const { coverage, capture, validateReferences } = await gate()
    const evidence = await capture.read(leadId)
    const { history, latest } = await revisions.load(pool, evidence.lead?.id)
    // The authoritative provider snapshot is separate from legacy cache dates and
    // observation times. A baseline Won/Complete never supplies a close time.
    const { outcome, leadValue } = await readLeadValues(pool, leadId)
    const snapshot = outcome?.snapshot
    const close =
      snapshot && ['won', 'lost', 'cancelled'].includes(snapshot.status)
        ? evidenceTimestamp.safeParse(snapshot.closedAt)
        : null
    const recordedCloseAt = close?.success ? close.data : null
    const closeObservedAt = outcome?.syncedAt.toISOString() ?? null
    // Recheck current associations; historical reviews do not override new gaps.
    const facts = await Promise.all(
      [...latest.values()].map(async (fact) => {
        try {
          const references = await validateReferences(
            fact.references,
            requiresCurrentSource(fact),
          )
          const eventTime = await validateConstraint(
            fact,
            latest,
            validateReferences,
          )
          await validateOperational(
            fact,
            latest,
            validateReferences,
            references,
          )
          return {
            ...fact,
            ...currentOperational(
              { ...fact, eventTime },
              fact.knowledge === 'supported',
              recordedCloseAt,
              closeObservedAt,
            ),
            currentlySupported: fact.knowledge === 'supported',
            ...(fact.constraint
              ? { currentResolution: fact.constraint.state }
              : {}),
          }
        } catch (error) {
          if (!(error instanceof AnalysisError)) throw error
          return {
            ...fact,
            ...currentOperational(
              fact,
              false,
              recordedCloseAt,
              closeObservedAt,
            ),
            currentlySupported: false,
            ...(fact.constraint
              ? { currentResolution: 'unknown' as const }
              : {}),
            supportLimitation: 'Source references require renewed review',
          }
        }
      }),
    )
    return {
      contractVersion: 'lead-evidence-analysis-v1',
      coverage: { ...coverage, outcomes: outcomeReport(outcome, new Date()) },
      leadValue,
      facts,
      history,
      limitations: [
        'Nutshell lead values are observed estimates, not verified contract amounts or collected payments. A closed baseline alone supplies no observed close transition.',
        'Passage matching proves text identity, not semantic truth or claimant identity. Human review supplies attribution.',
        'Missing dialogue, replies and document contents remain unknown. Source times are provider-reported, not verified event times.',
        'Use current classifications, timing.phase and timing.analyticalRole, not historical reviews. Signatures are closing evidence regardless of chronological phase, never early predictors. Post-close execution and unknown timing are not early predictors.',
        'Independent textual corroboration is human-reviewed, not payment reconciliation or executed-contract inspection. Baseline Won/Complete observation is not a close timestamp.',
      ],
    }
  }
  async function write(input: unknown) {
    const fact = factSchema.parse(input)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Serialize creation/revision on the lead, including leads without originals.
      await client.query(
        'SELECT nutshell_lead_id FROM nutshell_leads WHERE nutshell_lead_id=$1 FOR UPDATE',
        [leadId],
      )
      // Never borrow a second connection while holding the lead lock.
      const { coverage, validateReferences } = await gate(client)
      const approval = analysisApproval(accountId)
      if (!approval)
        throw new AnalysisError(503, 'Analysis approval unavailable')
      const references = await validateReferences(
        fact.references,
        requiresCurrentSource(fact),
      )
      const owner = await analysisOwner(client)
      const { latest } = await revisions.load(client, owner.id)
      await validateConstraint(fact, latest, validateReferences)
      await validateOperational(fact, latest, validateReferences, references)
      const previous = fact.factId ? latest.get(fact.factId) : undefined
      if (fact.factId && previous?.revisionId !== fact.expectedRevisionId)
        throw new AnalysisError(409, 'Revision conflict')
      const stored = {
        ...revisionMetadata(fact, previous),
        references,
        approval,
      }
      await revisions.append(client, owner.id, stored)
      await client.query('COMMIT')
      return { fact: stored, coverage }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  function reviewedLink(fact: Fact, revisionId: string, linked?: Stored) {
    if (
      linked &&
      linked.revisionId === revisionId &&
      linked.leadId === leadId &&
      linked.location === fact.location &&
      linked.offer === fact.offer &&
      reviewedText.safeParse(linked).success
    )
      return linked
  }
  async function validateConstraint(
    fact: Fact,
    latest: Map<string, Stored>,
    validateReferences: ValidateReferences,
  ) {
    const constraint = fact.constraint
    if (!constraint) return fact.eventTime
    const linked = new Map<string, Stored>()
    const roles = {
      obstacle: { category: 'customer_obstacle', claimant: 'customer' },
      action: { category: 'salesperson_action', claimant: 'salesperson' },
      response: { category: 'customer_response', claimant: 'customer' },
    }
    for (const role of ['obstacle', 'action', 'response'] as const) {
      const link = constraint[role]
      if (!link) continue
      const evidence = reviewedLink(
        fact,
        link.revisionId,
        latest.get(link.factId),
      )
      if (
        !evidence ||
        evidence.category !== roles[role].category ||
        evidence.claimantRole !== roles[role].claimant
      )
        throw new AnalysisError(
          400,
          'Constraint link requires current reviewed evidence in the same scope and role',
        )
      await validateReferences(evidence.references, true)
      linked.set(role, evidence)
    }
    return resolutionTime(constraint.state, linked)
  }
  async function validateOperational(
    fact: z.infer<typeof factSchema>,
    latest: Map<string, Stored>,
    validateReferences: ValidateReferences,
    references: Stored['references'],
  ) {
    validateIndependentMilestone(fact, references)
    if (!fact.reply || fact.reply.status === 'unavailable') return
    const exchanges: Stored[] = []
    for (const link of [fact.reply.from!, fact.reply.to!]) {
      const exchange = reviewedLink(
        fact,
        link.revisionId,
        latest.get(link.factId),
      )
      if (
        exchange?.category !== 'exchange' ||
        !exchange.exchange ||
        (fact.reply.status === 'verified' &&
          exchange.exchange.classification !== 'personal')
      )
        throw new AnalysisError(
          400,
          'Reply requires current reviewed exchanges in the same lead and scope',
        )
      await validateReferences(exchange.references, true)
      exchanges.push(exchange)
    }
    validateReplySources(fact, exchanges)
  }
  function validateReplySources(fact: Fact, [from, to]: Stored[]) {
    if (
      from.references.some((a) =>
        to.references.some(
          (b) => a.kind === b.kind && a.sourceId === b.sourceId,
        ),
      ) ||
      !fact.references.every((ref) =>
        from.references.some(
          (source) =>
            ref.kind === source.kind && ref.versionId === source.versionId,
        ),
      )
    )
      throw new AnalysisError(
        400,
        'Reply evidence must identify distinct sources and cite the replying exchange',
      )
  }
  function validateIndependentMilestone(
    fact: z.infer<typeof factSchema>,
    refs: Stored['references'],
  ) {
    if (fact.milestone?.status !== 'independently_verified') return
    const independent = refs[fact.milestone.independentReferenceIndex!]
    if (
      !independent ||
      (independent.kind === refs[0]?.kind &&
        independent.sourceId === refs[0]?.sourceId)
    )
      throw new AnalysisError(
        400,
        'Independent verification requires a separate reviewed textual source',
      )
  }
  function resolutionTime(
    state: z.infer<typeof constraintSchema>['state'],
    linked: Map<string, Stored>,
  ) {
    if (!supportsResolution(state, linked))
      throw new AnalysisError(
        400,
        'Resolution not supported by linked customer evidence',
      )
    if (state === 'unknown') return
    return linked.get(state === 'action_documented' ? 'action' : 'response')
      ?.eventTime
  }
  function supportsResolution(
    state: z.infer<typeof constraintSchema>['state'],
    linked: Map<string, Stored>,
  ) {
    if (state === 'unknown') return true
    if (!linked.has('obstacle')) return false
    const response = linked.get('response')?.response
    switch (state) {
      case 'customer_confirmed':
        return linked.has('action') && response === 'accepts'
      case 'action_documented':
        return (
          linked.has('action') &&
          new Set<Stored['response']>([undefined, 'unknown']).has(response)
        )
      case 'explicitly_unresolved':
        return new Set<Stored['response']>(['rejects', 'obstacle_remains']).has(
          response,
        )
    }
  }
  async function analysisOwner(client: PoolClient) {
    const record = await client.query(
      `INSERT INTO lead_records (nutshell_lead_id, account_id) VALUES ($1,$2) ON CONFLICT (nutshell_lead_id) DO UPDATE SET nutshell_lead_id=EXCLUDED.nutshell_lead_id RETURNING id,account_id,provider`,
      [leadId, accountId],
    )
    const owner = record.rows[0]
    if (owner.account_id !== accountId || owner.provider !== 'nutshell')
      throw new Error('Account mismatch')
    return owner
  }
  function revisionMetadata(
    fact: z.infer<typeof factSchema>,
    previous: Stored | undefined,
  ) {
    const now = new Date().toISOString()
    return {
      ...fact,
      expectedRevisionId: undefined,
      factId: fact.factId ?? randomUUID(),
      revisionId: randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      supersedesRevisionId: previous?.revisionId ?? null,
      leadId,
      reviewerId: fact.reviewStatus === 'reviewed' ? reviewerId : null,
      recordedBy: reviewerId,
      extractedAt: now,
      reviewedAt: fact.reviewStatus === 'reviewed' ? now : null,
      provenance: {
        kind: 'human' as const,
        model: null,
        definitionVersion: fact.definitionVersion,
      },
    }
  }
  return { read, write }
}

function currentOperational(
  fact: z.infer<typeof factSchema>,
  supported: boolean,
  recordedCloseAt: string | null,
  closeObservedAt: string | null,
) {
  return {
    ...(fact.exchange
      ? {
          currentExchangeClassification: supported
            ? fact.exchange.classification
            : 'unknown',
        }
      : {}),
    ...(fact.reply
      ? { currentReplyStatus: supported ? fact.reply.status : 'unavailable' }
      : {}),
    ...(fact.milestone
      ? {
          currentMilestoneStatus: supported ? fact.milestone.status : 'unknown',
        }
      : {}),
    timing: timingReport(fact, supported, recordedCloseAt, closeObservedAt),
  }
}

function timingReport(
  fact: z.infer<typeof factSchema>,
  supported: boolean,
  recordedCloseAt: string | null,
  closeObservedAt: string | null,
) {
  // Historical reviews may predate timestamp validation.
  const eventAt = evidenceTimestamp.safeParse(fact.eventTime?.at).data ?? null
  return {
    phase: timingPhase(supported, eventAt, recordedCloseAt),
    analyticalRole: !supported
      ? 'unknown'
      : fact.milestone?.kind === 'signature'
        ? 'closing_evidence'
        : null,
    eventAt,
    recordedCloseAt,
    closeObservedAt,
    eventTimeBasis: eventAt ? 'human_reviewed_explicit_passage' : 'unknown',
    closeTimeBasis: recordedCloseAt
      ? 'authoritative_provider_snapshot'
      : 'unknown',
  }
}

function timingPhase(
  supported: boolean,
  eventAt: string | null,
  closeAt: string | null,
) {
  if (!supported) return 'unknown'
  if (!eventAt || !closeAt) return 'unknown'
  const difference = Date.parse(eventAt) - Date.parse(closeAt)
  if (difference < 0) return 'pre_close'
  if (difference > 0) return 'post_close'
  return 'closing'
}
