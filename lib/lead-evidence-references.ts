import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { createAttachmentCapture } from './lead-attachment-capture'
import type { referenceSchema } from './lead-evidence-facts'
import { AnalysisError } from './lead-analysis-error'

type Capture = ReturnType<typeof createAttachmentCapture>
export function referenceValidator(
  capture: Capture,
  connection: Pool | PoolClient,
  leadId: number,
  coverage: Awaited<ReturnType<Capture['coverage']>>,
) {
  async function validateReferences(
    references: z.infer<typeof referenceSchema>[],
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
    async function validateOne(ref: z.infer<typeof referenceSchema>) {
      const version = versions.find(
        (v) => v.id === ref.versionId && v.kind === ref.kind,
      )
      if (!version)
        throw new AnalysisError(400, 'Source Version unavailable for this lead')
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
      const conflict = await connection.query(conflictQueries[ref.kind], [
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
    }
    const validated = []
    for (const ref of references) validated.push(await validateOne(ref))
    return validated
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
  return validateReferences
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
