import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { createAttachmentCapture } from './lead-attachment-capture'
import { analysisApproval } from './lead-analysis-approval'

const referenceSchema = z
  .object({
    kind: z.enum(['note', 'email']),
    versionId: z.string().uuid(),
    field: z.enum([
      'note',
      'noteMarkup',
      'noteHtml',
      'subject',
      'body',
      'bodyHtml',
    ]),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    passage: z.string().min(1).max(10000),
  })
  .strict()
const linkSchema = z
  .object({
    factId: z.string().uuid(),
    revisionId: z.string().uuid(),
  })
  .strict()
const constraintSchema = z
  .object({
    state: z.enum([
      'customer_confirmed',
      'action_documented',
      'explicitly_unresolved',
      'unknown',
    ]),
    obstacle: linkSchema.nullable(),
    action: linkSchema.nullable(),
    response: linkSchema.nullable(),
  })
  .strict()
const exchangeSchema = z
  .object({
    classification: z.enum([
      'personal',
      'automated',
      'newsletter',
      'quoted_history',
      'unknown',
    ]),
    basis: z.enum(['human_content', 'provider_flags', 'unavailable']),
  })
  .strict()
const replySchema = z
  .object({
    status: z.enum(['verified', 'heuristic', 'unavailable']),
    basis: z.enum(['explicit_reply_text', 'chronology', 'unavailable']),
    from: linkSchema.nullable(),
    to: linkSchema.nullable(),
  })
  .strict()
const milestoneSchema = z
  .object({
    kind: z.enum([
      'signature',
      'payment',
      'creative_approval',
      'production',
      'installation',
      'launch',
    ]),
    status: z.enum(['reported', 'independently_verified', 'unknown']),
    basis: z.enum([
      'event_report',
      'independent_text_record',
      'signature_notice',
      'payment_method_choice',
      'metadata',
      'document_content',
      'unavailable',
    ]),
    independentReferenceIndex: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (milestone) =>
      milestone.status !== 'reported' ||
      milestone.basis === 'event_report' ||
      (milestone.kind === 'signature' &&
        milestone.basis === 'signature_notice'),
  )
  .refine(
    (milestone) =>
      milestone.status !== 'independently_verified' ||
      (milestone.kind !== 'signature' &&
        milestone.basis === 'independent_text_record' &&
        !!milestone.independentReferenceIndex),
  )
const factSchema = z
  .object({
    category: z.enum([
      'starting_condition',
      'salesperson_action',
      'customer_obstacle',
      'customer_response',
      'constraint',
      'exchange',
      'reply_relationship',
      'milestone',
    ]),
    dimension: z.enum([
      'purpose',
      'market',
      'requested_locations',
      'budget',
      'intended_start',
      'decision_participants',
      'readiness',
      'action',
      'obstacle',
      'response',
      'resolution',
      'exchange',
      'reply_relationship',
      'milestone',
    ]),
    exchange: exchangeSchema.optional(),
    reply: replySchema.optional(),
    milestone: milestoneSchema.optional(),
    eventTime: z
      .object({
        at: z.string().datetime({ offset: true }),
        referenceIndex: z.number().int().nonnegative(),
      })
      .strict()
      .nullable()
      .optional(),
    response: z
      .enum(['accepts', 'rejects', 'obstacle_remains', 'unknown'])
      .optional(),
    constraint: constraintSchema.optional(),
    statement: z.string().trim().min(1).max(10000),
    knowledge: z.enum(['supported', 'unknown']),
    evidenceBasis: z
      .enum(['retained_text', 'document_content'])
      .default('retained_text'),
    claimantRole: z.enum([
      'customer',
      'salesperson',
      'provider_system',
      'analyst_inference',
    ]),
    reviewStatus: z.enum(['reviewed', 'unreviewed']),
    location: z.string().trim().min(1).max(1000).nullable(),
    offer: z.string().trim().min(1).max(1000).nullable(),
    definitionVersion: z.string().trim().min(1).max(200),
    references: z.array(referenceSchema).max(30),
    factId: z.string().uuid().optional(),
    expectedRevisionId: z.string().uuid().optional(),
  })
  .strict()
  .refine((fact) =>
    ['exchange', 'reply_relationship', 'milestone'].every(
      (category) =>
        (fact.category === category) === (fact.dimension === category),
    ),
  )
  .refine((fact) => (fact.category === 'exchange') === !!fact.exchange)
  .refine((fact) => (fact.category === 'reply_relationship') === !!fact.reply)
  .refine((fact) => (fact.category === 'milestone') === !!fact.milestone)
  .refine(
    (fact) =>
      !fact.eventTime ||
      (fact.knowledge === 'supported' &&
        fact.reviewStatus === 'reviewed' &&
        fact.evidenceBasis === 'retained_text' &&
        !!fact.references[fact.eventTime.referenceIndex] &&
        !['subject'].includes(
          fact.references[fact.eventTime.referenceIndex].field,
        )),
  )
  .refine(
    (fact) =>
      !fact.exchange ||
      ((fact.exchange.classification === 'unknown') ===
        (fact.knowledge === 'unknown') &&
        (fact.knowledge === 'unknown' ||
          fact.exchange.basis === 'human_content')),
  )
  .refine(
    (fact) =>
      !fact.reply ||
      ((fact.reply.status === 'unavailable') ===
        (fact.knowledge === 'unknown') &&
        (fact.reply.status === 'unavailable'
          ? fact.reply.basis === 'unavailable' &&
            !fact.reply.from &&
            !fact.reply.to
          : !!fact.reply.from &&
            !!fact.reply.to &&
            fact.reply.basis ===
              (fact.reply.status === 'verified'
                ? 'explicit_reply_text'
                : 'chronology'))),
  )
  .refine(
    (fact) =>
      !fact.milestone ||
      (fact.milestone.status === 'unknown') === (fact.knowledge === 'unknown'),
  )
  .refine(
    (fact) =>
      fact.milestone?.status !== 'independently_verified' ||
      fact.claimantRole === 'analyst_inference',
  )
  .refine(
    (fact) =>
      !fact.milestone?.independentReferenceIndex ||
      fact.milestone.status === 'independently_verified',
  )
  .refine(
    (fact) =>
      !(fact.exchange || fact.reply || fact.milestone) ||
      fact.knowledge === 'unknown' ||
      (fact.evidenceBasis === 'retained_text' &&
        fact.references.every((ref) => ref.field !== 'subject')),
  )
  .refine(
    (fact) =>
      (fact.category === 'customer_obstacle') ===
      (fact.dimension === 'obstacle'),
  )
  .refine(
    (fact) =>
      (fact.category === 'customer_response') ===
      (fact.dimension === 'response'),
  )
  .refine(
    (fact) =>
      (fact.category === 'constraint') === (fact.dimension === 'resolution'),
  )
  .refine((fact) => (fact.category === 'constraint') === !!fact.constraint)
  .refine((fact) => (fact.category === 'customer_response') === !!fact.response)
  .refine(
    (fact) =>
      !['customer_obstacle', 'customer_response'].includes(fact.category) ||
      fact.claimantRole === 'customer',
  )
  .refine(
    (fact) =>
      fact.response !== 'accepts' ||
      (fact.reviewStatus === 'reviewed' && fact.knowledge === 'supported'),
  )
  .refine(
    (fact) =>
      !fact.constraint ||
      (fact.claimantRole === 'analyst_inference' &&
        fact.references.length === 0 &&
        (fact.constraint.state === 'unknown') ===
          (fact.knowledge === 'unknown')),
  )
  .refine(
    (fact) =>
      (fact.category === 'salesperson_action') ===
      (fact.dimension === 'action'),
  )
  .refine((fact) => !!fact.factId === !!fact.expectedRevisionId)
  .refine(
    (fact) =>
      fact.evidenceBasis !== 'document_content' || fact.knowledge === 'unknown',
  )
  .refine(
    (fact) =>
      fact.knowledge === 'unknown' ||
      (fact.reviewStatus === 'reviewed' &&
        (fact.references.length > 0 || !!fact.constraint)),
  )

export class AnalysisError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Server-only capability. HTTP adapters must bind reviewerId to an admin session. */
export function createEvidenceAnalysis(options: {
  pool: Pool
  accountId: string
  encryptionKey: Buffer
  leadId: number
  reviewerId: string
}) {
  const { pool, accountId, encryptionKey: key, leadId, reviewerId } = options
  const capture = createAttachmentCapture({
    ...options,
    allowedLeadIds: [leadId],
    credentials: 'analysis-read-only',
  })
  const aad = (recordId: string, revisionId: string) =>
    Buffer.from(`${accountId}:${recordId}:analysis:${revisionId}`)
  async function gate() {
    const result = await capture.analysisGate(
      leadId,
      'lead-evidence-coverage-v1',
    )
    if (!result.contractAccepted || !result.available)
      throw new AnalysisError(503, 'Analysis approval unavailable')
    return result
  }

  async function validateReferences(
    references: z.infer<typeof referenceSchema>[],
    coverage: Awaited<ReturnType<typeof gate>>['coverage'],
    requireCurrent = false,
  ) {
    const evidence = await capture.read(leadId)
    const versions = [
      ...evidence.notes.map((note) => ({
        ...note,
        kind: 'note',
        category: 'notes' as const,
        sourceId: String(note.noteId),
        sourceTime:
          note.occurredAt ?? note.sourceLoggedAt ?? note.sourceCreatedAt,
      })),
      ...evidence.emails.map((email) => ({
        ...email,
        kind: 'email',
        category: 'emails' as const,
        sourceId: email.emailId,
        sourceTime: email.sourceSentAt ?? email.sourceCreatedAt,
      })),
    ]
    return Promise.all(
      references.map(async (ref) => {
        const version = versions.find(
          (v) => v.id === ref.versionId && v.kind === ref.kind,
        )
        if (!version)
          throw new AnalysisError(
            400,
            'Source Version unavailable for this lead',
          )
        const source = coverage[version.category].sources.find(
          (s) => s.sourceId === version.sourceId,
        )
        assertAssociationState(source)
        if (requireCurrent) {
          const observations = evidence.runs.flatMap((run) =>
            z
              .array(
                z.object({
                  emailVersionId: z.string().optional(),
                  noteVersionId: z.string().optional(),
                }),
              )
              .parse(run.manifest),
          )
          const latest = observations
            .map((entry) =>
              ref.kind === 'note' ? entry.noteVersionId : entry.emailVersionId,
            )
            .filter((id) =>
              versions.some(
                (v) =>
                  v.id === id &&
                  v.kind === ref.kind &&
                  v.sourceId === version.sourceId,
              ),
            )
            .at(-1)
          if (
            latest !== ref.versionId ||
            source?.state !== 'retained' ||
            source.freshness === 'stale'
          )
            throw new AnalysisError(
              400,
              'Current source support requires renewed review',
            )
        }
        const run = evidence.runs.find((r) => r.id === version.captureRunId)
        assertReviewedAssociation(run?.scope, version.sourceId)
        // Detect legacy or independently retained cross-lead source identities too.
        const conflictQueries = {
          note: 'SELECT 1 FROM lead_note_versions WHERE note_id=$1 AND lead_id<>$2 LIMIT 1',
          email:
            'SELECT 1 FROM lead_email_versions WHERE email_id=$1 AND lead_id<>$2 LIMIT 1',
        }
        const conflict = await pool.query(conflictQueries[ref.kind], [
          version.sourceId,
          evidence.lead!.id,
        ])
        if (conflict.rowCount)
          throw new AnalysisError(400, 'Source association not confirmed')
        await validatePassage(ref)
        return {
          ...ref,
          sourceId: version.sourceId,
          sourceTime: version.sourceTime,
          captureRunId: version.captureRunId,
          versionHash: version.versionHash,
          sourceRevision: version.sourceRevision,
          sourceModifiedAt: version.sourceModifiedAt,
          firstObservedAt: version.firstObservedAt,
          attribution:
            'text_identity_verified_not_semantically_verified' as const,
        }
      }),
    )
  }

  async function validatePassage(ref: z.infer<typeof referenceSchema>) {
    const allowedFields =
      ref.kind === 'note'
        ? ['note', 'noteMarkup', 'noteHtml']
        : ['subject', 'body', 'bodyHtml']
    if (!allowedFields.includes(ref.field))
      throw new AnalysisError(400, 'Invalid source field')
    const original =
      ref.kind === 'note'
        ? await capture.noteOriginal(leadId, ref.versionId)
        : await capture.emailOriginal(leadId, ref.versionId)
    const text = Reflect.get(original, ref.field)
    assertExactPassage(text, ref)
  }

  type Stored = Omit<z.infer<typeof factSchema>, 'references'> & {
    references: Awaited<ReturnType<typeof validateReferences>>
    factId: string
    revisionId: string
    revision: number
    supersedesRevisionId: string | null
    leadId: number
    reviewerId: string | null
    recordedBy: string
    extractedAt: string
    reviewedAt: string | null
    provenance: { kind: 'human'; model: null; definitionVersion: string }
    approval: NonNullable<ReturnType<typeof analysisApproval>>
  }
  function decode(row: {
    id: string
    lead_id: string
    encrypted_content: string
  }): Stored {
    const [version, nonce, tag, data] = row.encrypted_content.split('.')
    if (version !== 'v1') throw new Error('Invalid analysis envelope')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(nonce, 'base64'),
    )
    decipher.setAAD(aad(row.lead_id, row.id))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')),
        decipher.final(),
      ]).toString('utf8'),
    )
  }
  async function read() {
    const { coverage } = await gate()
    const evidence = await capture.read(leadId)
    const rows = evidence.lead
      ? await pool.query(
          'SELECT * FROM lead_analysis_revisions WHERE lead_id=$1 ORDER BY revision, created_at, id',
          [evidence.lead.id],
        )
      : { rows: [] }
    const history = rows.rows.map(decode)
    const latest = new Map(
      history.map((revision) => [revision.factId, revision]),
    )
    // The authoritative provider snapshot is separate from legacy cache dates and
    // observation times. A baseline Won/Complete never supplies a close time.
    const outcome = await pool.query<{
      snapshot: { status: string; closedAt: string | null }
      synced_at: Date
    }>('SELECT snapshot, synced_at FROM lead_tracking_state WHERE lead_id=$1', [
      leadId,
    ])
    const snapshot = outcome.rows[0]?.snapshot
    const close =
      snapshot && ['won', 'lost', 'cancelled'].includes(snapshot.status)
        ? z.string().datetime({ offset: true }).safeParse(snapshot.closedAt)
        : null
    const recordedCloseAt = close?.success ? close.data : null
    const closeObservedAt = outcome.rows[0]?.synced_at.toISOString() ?? null
    // Recheck current associations; historical reviews do not override new gaps.
    const facts = await Promise.all(
      [...latest.values()].map(async (fact) => {
        try {
          await validateReferences(
            fact.references,
            coverage,
            !!(fact.exchange || fact.reply || fact.milestone || fact.eventTime),
          )
          await validateConstraint(fact, latest, coverage)
          await validateOperational(fact, latest, coverage)
          return {
            ...fact,
            ...currentOperational(
              fact,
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
      coverage,
      facts,
      history,
      limitations: [
        'Passage matching proves text identity, not semantic truth or claimant identity. Human review supplies attribution.',
        'Missing dialogue, replies and document contents remain unknown. Source times are provider-reported, not verified event times.',
        'Use current classifications, timing.phase and timing.analyticalRole, not historical reviews. Signatures are closing evidence regardless of chronological phase, never early predictors. Post-close execution and unknown timing are not early predictors.',
        'Independent textual corroboration is human-reviewed, not payment reconciliation or executed-contract inspection. Baseline Won/Complete observation is not a close timestamp.',
      ],
    }
  }
  async function write(input: unknown) {
    const fact = factSchema.parse(input)
    const { coverage } = await gate()
    const references = await validateReferences(
      fact.references,
      coverage,
      !!(fact.exchange || fact.reply || fact.milestone || fact.eventTime),
    )
    const approval = analysisApproval(accountId)
    if (!approval) throw new AnalysisError(503, 'Analysis approval unavailable')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Serialize creation/revision on the lead, including leads without originals.
      await client.query(
        'SELECT nutshell_lead_id FROM nutshell_leads WHERE nutshell_lead_id=$1 FOR UPDATE',
        [leadId],
      )
      const owner = await analysisOwner(client)
      const linkedRows = await client.query(
        'SELECT * FROM lead_analysis_revisions WHERE lead_id=$1 ORDER BY revision, created_at, id',
        [owner.id],
      )
      const latest = new Map(
        linkedRows.rows.map((row) => {
          const stored = decode(row)
          return [stored.factId, stored] as const
        }),
      )
      await validateConstraint(fact, latest, coverage)
      await validateOperational(fact, latest, coverage)
      const previous = await previousRevision(client, owner.id, fact)
      const stored = revisionMetadata(fact, previous)
      const { revisionId } = stored
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(aad(owner.id, revisionId))
      const encrypted = Buffer.concat([
        cipher.update(
          JSON.stringify({ ...stored, references, approval }),
          'utf8',
        ),
        cipher.final(),
      ])
      const envelope = [
        'v1',
        nonce.toString('base64'),
        cipher.getAuthTag().toString('base64'),
        encrypted.toString('base64'),
      ].join('.')
      await client.query(
        'INSERT INTO lead_analysis_revisions (id,lead_id,fact_id,revision,encrypted_content) VALUES ($1,$2,$3,$4,$5)',
        [revisionId, owner.id, stored.factId, stored.revision, envelope],
      )
      await client.query('COMMIT')
      return { fact: { ...stored, references, approval }, coverage }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  async function validateConstraint(
    fact: z.infer<typeof factSchema>,
    latest: Map<string, Stored>,
    coverage: Awaited<ReturnType<typeof gate>>['coverage'],
  ) {
    const constraint = fact.constraint
    if (!constraint) return
    const linked = new Map<string, Stored>()
    const categories = {
      obstacle: 'customer_obstacle',
      action: 'salesperson_action',
      response: 'customer_response',
    }
    for (const role of ['obstacle', 'action', 'response'] as const) {
      const link = constraint[role]
      if (!link) continue
      const evidence = latest.get(link.factId)
      const expected = z.object({
        revisionId: z.literal(link.revisionId),
        leadId: z.literal(leadId),
        category: z.literal(categories[role]),
        location: z.literal(fact.location),
        offer: z.literal(fact.offer),
        claimantRole: z.literal(role === 'action' ? 'salesperson' : 'customer'),
        reviewStatus: z.literal('reviewed'),
        knowledge: z.literal('supported'),
        evidenceBasis: z.literal('retained_text'),
        references: z.array(z.unknown()).min(1),
      })
      if (!evidence || !expected.safeParse(evidence).success)
        throw new AnalysisError(
          400,
          'Constraint link requires current reviewed evidence in the same scope and role',
        )
      await validateReferences(evidence.references, coverage, true)
      linked.set(role, evidence)
    }
    if (!supportsResolution(constraint.state, linked))
      throw new AnalysisError(
        400,
        'Resolution not supported by linked customer evidence',
      )
  }
  async function validateOperational(
    fact: z.infer<typeof factSchema>,
    latest: Map<string, Stored>,
    coverage: Awaited<ReturnType<typeof gate>>['coverage'],
  ) {
    await validateIndependentMilestone(fact, coverage)
    if (!fact.reply || fact.reply.status === 'unavailable') return
    const exchanges: Stored[] = []
    for (const link of [fact.reply.from!, fact.reply.to!]) {
      const exchange = latest.get(link.factId)
      const expected = z.object({
        revisionId: z.literal(link.revisionId),
        leadId: z.literal(leadId),
        location: z.literal(fact.location),
        offer: z.literal(fact.offer),
        category: z.literal('exchange'),
        knowledge: z.literal('supported'),
        reviewStatus: z.literal('reviewed'),
        evidenceBasis: z.literal('retained_text'),
        exchange:
          fact.reply.status === 'verified'
            ? z.object({ classification: z.literal('personal') })
            : exchangeSchema,
      })
      if (!exchange || !expected.safeParse(exchange).success)
        throw new AnalysisError(
          400,
          'Reply requires current reviewed exchanges in the same lead and scope',
        )
      await validateReferences(exchange.references, coverage, true)
      exchanges.push(exchange)
    }
    const [from, to] = exchanges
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
  async function validateIndependentMilestone(
    fact: z.infer<typeof factSchema>,
    coverage: Awaited<ReturnType<typeof gate>>['coverage'],
  ) {
    if (fact.milestone?.status !== 'independently_verified') return
    const refs = await validateReferences(fact.references, coverage, true)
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
  async function previousRevision(
    client: PoolClient,
    recordId: string,
    fact: z.infer<typeof factSchema>,
  ) {
    if (!fact.factId) return { id: null, revision: 0 }
    const result = await client.query<{ id: string; revision: number }>(
      'SELECT id,revision FROM lead_analysis_revisions WHERE lead_id=$1 AND fact_id=$2 ORDER BY revision DESC LIMIT 1',
      [recordId, fact.factId],
    )
    const previous = result.rows[0]
    if (!previous || previous.id !== fact.expectedRevisionId)
      throw new AnalysisError(409, 'Revision conflict')
    return previous
  }
  function revisionMetadata(
    fact: z.infer<typeof factSchema>,
    previous: { id: string | null; revision: number },
  ) {
    const now = new Date().toISOString()
    return {
      ...fact,
      expectedRevisionId: undefined,
      factId: fact.factId ?? randomUUID(),
      revisionId: randomUUID(),
      revision: previous.revision + 1,
      supersedesRevisionId: previous.id,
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
  const eventAt = fact.eventTime?.at ?? null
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

function assertAssociationState(source: { state: string } | undefined) {
  if (!source || ['ambiguous', 'rejected', 'unknown'].includes(source.state))
    throw new AnalysisError(400, 'Source association not confirmed')
}
function assertReviewedAssociation(input: unknown, sourceId: string) {
  const scope = z
    .array(
      z.object({
        noteId: z.number().optional(),
        emailId: z.string().optional(),
        decision: z.string(),
      }),
    )
    .safeParse(input)
  const confirmed = scope.data?.some(
    (s) =>
      String(s.noteId ?? s.emailId) === sourceId && s.decision === 'confirmed',
  )
  if (!confirmed)
    throw new AnalysisError(400, 'Source association not confirmed')
}
function assertExactPassage(
  input: unknown,
  ref: z.infer<typeof referenceSchema>,
) {
  const text = z.string().safeParse(input)
  if (!text.success)
    throw new AnalysisError(400, 'Passage does not match retained text')
  if (
    ref.end > text.data.length ||
    text.data.slice(ref.start, ref.end) !== ref.passage
  )
    throw new AnalysisError(400, 'Passage does not match retained text')
}
