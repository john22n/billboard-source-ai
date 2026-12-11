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
const factSchema = z
  .object({
    category: z.enum(['starting_condition', 'salesperson_action']),
    dimension: z.enum([
      'purpose',
      'market',
      'requested_locations',
      'budget',
      'intended_start',
      'decision_participants',
      'readiness',
      'action',
    ]),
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
      (fact.reviewStatus === 'reviewed' && fact.references.length > 0),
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
    // Recheck current associations; historical reviews do not override new gaps.
    const facts = await Promise.all(
      [...latest.values()].map(async (fact) => {
        try {
          await validateReferences(fact.references, coverage)
          return { ...fact, currentlySupported: fact.knowledge === 'supported' }
        } catch (error) {
          if (!(error instanceof AnalysisError)) throw error
          return {
            ...fact,
            currentlySupported: false,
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
      ],
    }
  }
  async function write(input: unknown) {
    const fact = factSchema.parse(input)
    const { coverage } = await gate()
    const references = await validateReferences(fact.references, coverage)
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
