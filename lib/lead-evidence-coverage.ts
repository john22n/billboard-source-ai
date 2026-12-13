import type { NutshellLeadCache, leadTrackingState } from '@/db/schema'
import type { createAttachmentCapture } from './lead-attachment-capture'
import { z } from 'zod'
import { analysisApproval } from './lead-analysis-approval'

const coverageContractVersion = 'lead-evidence-coverage-v1'

/** Availability is not inferred from capture flags, retained bytes or passing tests. */
export function evidenceAnalysisGate(
  coverage: ReturnType<typeof buildEvidenceCoverage>,
  requiredContractVersion: string,
  accountId = '',
) {
  const approval = analysisApproval(accountId)
  return {
    available:
      !!approval && requiredContractVersion === coverage.contractVersion,
    contractAccepted: requiredContractVersion === coverage.contractVersion,
    individualInspectionAvailable: true,
    outstandingGates: approval
      ? []
      : [
          'production_coverage_capacity_assessment',
          'retention_duration_approval',
          'permitted_readers_approval',
          'deletion_handling_approval',
          'encryption_key_recovery_rotation_approval',
        ],
    comparisonRequirement: 'disclose_or_exclude_gaps_for_stated_question',
    coverage,
  }
}

type Evidence = Awaited<
  ReturnType<ReturnType<typeof createAttachmentCapture>['read']>
>
type Outcome = typeof leadTrackingState.$inferSelect
type Body = 'missing' | 'empty' | 'nonempty'
type Source = {
  sourceId: string
  versions: number
  attempts: number
  retained: boolean
  state: string
  body?: Body
  quality?: z.infer<typeof entrySchema>['quality']
  lastAttemptedAt: string | null
  lastSuccessfulAt: string | null
}
const entrySchema = z.object({
  emailId: z.string().optional(),
  noteId: z.number().optional(),
  state: z.string(),
  failure: z.string().optional(),
  contentState: z.string().optional(),
  attemptedAt: z.string().optional(),
  checkedAt: z.string().optional(),
  sourceDeletedAt: z.string().nullable().optional(),
  quality: z
    .object({
      noteVersionId: z.string(),
      method: z.literal('recognized-line-labels-v1'),
      distinctLabels: z.number().int().nonnegative().nullable(),
      limitation: z.enum([
        'not_assessed',
        'no_recognized_labels',
        'single_label_observed',
        'multiple_labels_observed',
      ]),
      completeness: z.literal('unknown'),
      speakerIdentities: z.literal('unknown'),
    })
    .optional(),
  files: z
    .array(
      z.object({
        fileId: z.string(),
        state: z.string(),
        attemptedAt: z.string().optional(),
        checkedAt: z.string().optional(),
        sourceDeletedAt: z.string().nullable().optional(),
      }),
    )
    .optional(),
})

function state(value: string) {
  if (['captured', 'completed'].includes(value)) return 'retained'
  if (['uncertain', 'association_conflict'].includes(value)) return 'ambiguous'
  if (['missing', 'unavailable'].includes(value)) return 'missing'
  if (
    [
      'inaccessible',
      'unsupported',
      'rejected',
      'deleted',
      'source_changed',
    ].includes(value)
  )
    return value
  return 'unknown'
}

type Category = 'notes' | 'emails' | 'attachments'

function versionMetadata(version: Evidence[Category][number]) {
  if ('noteId' in version)
    return { id: String(version.noteId), state: 'captured' }
  if ('fileId' in version)
    return { id: `${version.emailId}/${version.fileId}`, state: version.state }
  return { id: version.emailId, state: version.contentState }
}

function noteObservations(entry: z.infer<typeof entrySchema>) {
  return entry.noteId
    ? [
        {
          id: String(entry.noteId),
          state: entry.failure ?? entry.state,
          attemptedAt: entry.attemptedAt,
          checkedAt: entry.checkedAt,
          quality: entry.quality,
        },
      ]
    : []
}

function observations(entry: z.infer<typeof entrySchema>, category: Category) {
  if (category === 'notes') return noteObservations(entry)
  if (category === 'emails')
    return entry.emailId
      ? [
          {
            id: entry.emailId,
            attemptedAt: entry.attemptedAt,
            checkedAt: entry.checkedAt,
            state: entry.sourceDeletedAt
              ? 'deleted'
              : entry.contentState === 'missing'
                ? 'missing'
                : (entry.failure ?? entry.state),
          },
        ]
      : []
  return (entry.files ?? []).map((file) => ({
    id: `${entry.emailId}/${file.fileId}`,
    state: file.sourceDeletedAt ? 'deleted' : file.state,
    attemptedAt: file.attemptedAt,
    checkedAt: file.checkedAt,
  }))
}

function sourceChecks(evidence: Evidence, category: Category) {
  return evidence.runs.flatMap((run) =>
    z
      .array(entrySchema)
      .parse(run.manifest)
      .flatMap((entry) =>
        observations(entry, category).map((observation) => ({
          quality: undefined,
          ...observation,
          startedAt:
            ('attemptedAt' in observation ? observation.attemptedAt : null) ??
            run.startedAt,
          endedAt:
            ('checkedAt' in observation ? observation.checkedAt : null) ??
            (state(observation.state) === 'retained' ? run.endedAt : null),
        })),
      ),
  )
}

function sources(
  evidence: Evidence,
  category: Category,
  bodies: Map<string, Body> = new Map(),
  disputed: Set<string> = new Set(),
  pending: NonNullable<
    NonNullable<NutshellLeadCache['emailCapture']>['scan']
  >['pending'] = [],
) {
  const result = new Map<string, Source>()
  function get(id: string) {
    if (!result.has(id))
      result.set(id, {
        sourceId: id,
        versions: 0,
        attempts: 0,
        retained: false,
        state: 'unknown',
        lastAttemptedAt: null,
        lastSuccessfulAt: null,
      })
    return result.get(id)!
  }
  for (const version of evidence[category]) {
    const metadata = versionMetadata(version)
    const source = get(metadata.id)
    source.versions++
    source.state = state(metadata.state)
    source.retained ||= metadata.state === 'captured'
    if (category === 'emails') source.body = bodies.get(metadata.id)
  }
  for (const observation of sourceChecks(evidence, category)) {
    const source = get(observation.id)
    source.attempts++
    source.state = state(observation.state)
    source.lastAttemptedAt = observation.startedAt
    if (observation.endedAt) source.lastSuccessfulAt = observation.endedAt
    if (observation.quality) source.quality = observation.quality
  }
  for (const reference of pending) {
    const source = get(reference.emailId)
    if (reference.decision === 'uncertain') source.state = 'ambiguous'
  }
  return [...result.values()].map((source) =>
    disputed.has(source.sourceId) ? { ...source, state: 'ambiguous' } : source,
  )
}

function categoryReport(
  rows: Source[],
  dueAt: string | null,
  now: Date,
  cadence: (row: Source) => number | null,
  lastWorkerAttemptedAt: string | null = null,
) {
  const latest = (key: 'lastAttemptedAt' | 'lastSuccessfulAt') =>
    rows
      .map((row) => row[key])
      .filter((at): at is string => at !== null)
      .sort()
      .at(-1) ?? null
  const lastSuccessfulAt = latest('lastSuccessfulAt')
  const checkedSources = rows.map((row) => {
    const cadenceMs = cadence(row)
    return {
      ...row,
      freshness: freshness(
        row.lastSuccessfulAt,
        row.lastSuccessfulAt && cadenceMs
          ? new Date(Date.parse(row.lastSuccessfulAt) + cadenceMs).toISOString()
          : null,
        now,
      ),
    }
  })
  return {
    counts: {
      uniqueSources: rows.length,
      versions: rows.reduce((n, row) => n + row.versions, 0),
      attempts: rows.reduce((n, row) => n + row.attempts, 0),
      retained: rows.filter((row) => row.retained).length,
      missing: rows.filter((row) => row.state === 'missing').length,
      inaccessible: rows.filter((row) => row.state === 'inaccessible').length,
      deleted: rows.filter((row) => row.state === 'deleted').length,
      unsupported: rows.filter((row) => row.state === 'unsupported').length,
      ambiguous: rows.filter((row) => row.state === 'ambiguous').length,
      unknown: rows.filter((row) => row.state === 'unknown').length,
      rejected: rows.filter((row) => row.state === 'rejected').length,
    },
    sources: checkedSources,
    checks: {
      lastAttemptedAt:
        [latest('lastAttemptedAt'), lastWorkerAttemptedAt]
          .filter((at): at is string => at !== null)
          .sort()
          .at(-1) ?? null,
      lastWorkerAttemptedAt,
      lastSuccessfulAt,
      freshness: checkedSources.some((source) => source.freshness === 'stale')
        ? 'stale'
        : checkedSources.some((source) => source.freshness === 'unknown')
          ? 'unknown'
          : checkedSources.some((source) => source.freshness === 'fresh')
            ? 'fresh'
            : (checkedSources[0]?.freshness ?? 'unknown'),
      nextEligibleAt: dueAt,
    },
    needsRetry: rows.some((row) =>
      ['missing', 'inaccessible', 'unknown'].includes(row.state),
    ),
    needsInvestigation: rows.some((row) =>
      [
        'ambiguous',
        'unsupported',
        'unknown',
        'deleted',
        'source_changed',
      ].includes(row.state),
    ),
  }
}

function freshness(at: string | null, dueAt: string | null, now: Date) {
  if (!at) return 'unknown'
  if (!dueAt) return 'not_scheduled'
  return Date.parse(dueAt) <= now.getTime() ? 'stale' : 'fresh'
}

function discoveryState(
  email: NutshellLeadCache['emailCapture'],
  finished: boolean,
) {
  if (!email) return 'never_checked'
  if (finished && email.knownEmailCount === 0) return 'checked_empty'
  return email.lastSyncedAt ? 'checked' : 'attempted_without_success'
}

function emailDiscovery(email: NutshellLeadCache['emailCapture']) {
  const saved = {
    paginationComplete: null,
    lastSyncedAt: null,
    knownEmailCount: null,
    lastError: null,
    scan: null,
    state: 'never_checked',
    ...email,
  }
  const finishedSweep =
    saved.paginationComplete === true &&
    saved.state !== 'running' &&
    !saved.lastError
  return {
    state: discoveryState(email, finishedSweep),
    scope: 'provider_visible_lead_timeline',
    completeMailbox: false,
    sweepCompletedAt: finishedSweep ? saved.lastSyncedAt : null,
    observedEmailCount: saved.knownEmailCount,
    paginationComplete: saved.paginationComplete,
    checkpoint: saved.scan
      ? {
          nextPage: saved.scan.nextPage,
          pendingCount: saved.scan.pending.length,
          paginationComplete: saved.scan.paginationComplete,
          hasGaps: saved.scan.hasGaps,
        }
      : null,
  }
}

function expectedTranscriptNote(lead: NutshellLeadCache, evidence: Evidence) {
  const delivery = lead.noteDelivery ?? {
    noteId: null,
    state: 'unknown',
    checkedAt: null,
  }
  const capture = lead.transcriptCapture ?? {
    state: 'never_requested',
    attempts: 0,
    nextAttemptAt: null,
  }
  return {
    noteId: delivery.noteId,
    deliveryState: delivery.state,
    deliveryCheckedAt: delivery.checkedAt,
    retained: evidence.notes.some((note) => note.noteId === delivery.noteId),
    captureState: capture.state,
    consecutiveAttempts: capture.attempts,
    nextEligibleAt: capture.nextAttemptAt,
  }
}

export function outcomeReport(
  outcome: Pick<Outcome, 'snapshot' | 'syncedAt'> | undefined,
  now: Date,
) {
  return {
    lastAttemptedAt: null,
    lastSuccessfulAt: outcome?.syncedAt.toISOString() ?? null,
    freshness: freshness(
      outcome?.syncedAt.toISOString() ?? null,
      outcome
        ? new Date(outcome.syncedAt.getTime() + 3600000).toISOString()
        : null,
      now,
    ),
    status: outcome?.snapshot.status ?? null,
    isComplete: outcome?.snapshot.isComplete ?? null,
  }
}

function allListingsEmpty(evidence: Evidence, emails: Source[]) {
  const empty = new Set<string>()
  for (const run of evidence.runs) {
    for (const entry of z.array(entrySchema).parse(run.manifest)) {
      if (!entry.emailId) continue
      if (entry.state === 'completed' && entry.files?.length === 0)
        empty.add(entry.emailId)
      else empty.delete(entry.emailId)
    }
  }
  return emails.length > 0 && emails.every((email) => empty.has(email.sourceId))
}

function attachmentReport(
  evidence: Evidence,
  emails: ReturnType<typeof categoryReport>,
  now: Date,
  emailCadenceMs: number,
) {
  const ambiguousParents = new Set(
    emails.sources
      .filter((source) => source.state === 'ambiguous')
      .map((source) => source.sourceId),
  )
  const attachments = categoryReport(
    sources(evidence, 'attachments').map((source) => ({
      ...source,
      // Historical bytes cannot establish current ownership.
      state: ambiguousParents.has(source.sourceId.split('/')[0])
        ? 'ambiguous'
        : source.state,
    })),
    emails.checks.nextEligibleAt,
    now,
    () => emailCadenceMs,
  )
  if (
    !attachments.sources.length &&
    allListingsEmpty(evidence, emails.sources)
  ) {
    // Explicit [] is a successful listing, not an attempted file download.
    attachments.checks.lastAttemptedAt = emails.checks.lastSuccessfulAt
    attachments.checks.lastSuccessfulAt = emails.checks.lastSuccessfulAt
    attachments.checks.freshness = emails.checks.freshness
  }
  return attachments
}

function emailReport(
  lead: NutshellLeadCache,
  evidence: Evidence,
  bodies: Map<string, Body>,
  now: Date,
  disputed: Set<string>,
) {
  const email = {
    nextAttemptAt: null,
    lastAttemptedAt: null,
    lastSyncedAt: null,
    scan: null,
    attempts: 0,
    state: 'never_checked',
    ...lead.emailCapture,
  }
  const emailCadenceMs =
    lead.closedAt && now.getTime() - lead.closedAt.getTime() > 30 * 86400000
      ? 86400000
      : 900000
  const emails = categoryReport(
    sources(evidence, 'emails', bodies, disputed, email.scan?.pending),
    email.nextAttemptAt,
    now,
    () => emailCadenceMs,
    email.lastAttemptedAt,
  )
  const attachments = attachmentReport(evidence, emails, now, emailCadenceMs)
  const lastEmailSuccessfulAt =
    [email.lastSyncedAt, emails.checks.lastSuccessfulAt]
      .filter((at): at is string => at !== null)
      .sort()
      .at(-1) ?? null
  return {
    attachments: {
      ...attachments,
      needsRetry: attachments.needsRetry || emails.needsRetry,
      discoveryScope: 'files_listed_on_selected_emails',
      sweepCompletedAt: null,
    },
    emails: {
      ...emails,
      needsRetry: emails.needsRetry || email.state === 'partial',
      checks: {
        ...emails.checks,
        lastSuccessfulAt: lastEmailSuccessfulAt,
        freshness: emails.sources.length
          ? emails.checks.freshness
          : freshness(
              lastEmailSuccessfulAt,
              lastEmailSuccessfulAt
                ? new Date(
                    Date.parse(lastEmailSuccessfulAt) + emailCadenceMs,
                  ).toISOString()
                : null,
              now,
            ),
      },
      consecutiveWorkerAttempts: email.attempts,
      discovery: emailDiscovery(lead.emailCapture),
    },
  }
}

/** Only explicitly selected metadata crosses the admin report boundary. */
export function buildEvidenceCoverage(
  lead: NutshellLeadCache,
  evidence: Evidence,
  outcome: Outcome | undefined,
  now: Date,
  bodies: Map<string, Body>,
  disputed: Set<string>,
) {
  const transcriptNote = expectedTranscriptNote(lead, evidence)
  const notes = categoryReport(
    sources(evidence, 'notes', bodies, disputed),
    lead.transcriptCapture?.nextAttemptAt ?? null,
    now,
    (note) =>
      lead.transcriptCapture && note.sourceId === String(transcriptNote.noteId)
        ? 86400000
        : null,
    lead.transcriptCapture?.lastAttemptedAt ?? null,
  )
  return {
    contractVersion: coverageContractVersion,
    leadId: lead.nutshellLeadId,
    generatedAt: now.toISOString(),
    eligibility: {
      eligible: true,
      provenance: 'nutshell_leads.platform_created_at',
      platformCreatedAt: lead.platformCreatedAt!.toISOString(),
    },
    expectedSources: { transcriptNote },
    notes: {
      ...notes,
      needsRetry:
        notes.needsRetry ||
        lead.transcriptCapture?.state === 'pending' ||
        (!!lead.noteDelivery && !transcriptNote.retained),
      discoveryScope: 'explicitly_selected_notes',
      sweepCompletedAt: null,
    },
    ...emailReport(lead, evidence, bodies, now, disputed),
    outcomes: outcomeReport(outcome, now),
    limitations: [
      'Checks describe inspected provider-visible scope, not a complete mailbox or communication history.',
      'Attempt timestamps cover persisted source manifests and new worker claims, including pre-discovery failures. Legacy absent worker timestamps remain unknown; work failing before a durable claim has no recorded attempt.',
      'Last successful source check can cover a subset; it is not a successful whole-category sweep.',
      'Source freshness remains individual; category freshness prioritizes any stale source, then unknown checks. Fresh known sources do not establish fresh discovery or complete coverage.',
      'Sweep completion time is available only for the latest finished email sweep, which may contain gaps; earlier sweep times are not retained.',
      'Worker attempt counters reset after success; source attempts count manifest entries, not network requests.',
      'Retained counts include historical originals; gap counts describe latest checks and can overlap retained counts.',
      'Transcript quality describes the last assessed retained version, not current source access. Recognized line labels do not establish speaker identities, missing dialogue, or completeness; a single label only shows one labelled side in the inspected text.',
      'Freshness uses existing eligibility delays, not a capture-latency guarantee. Recorded transcript intents are eligible for daily revision checks after success; initial captures take priority.',
      'Outcome attempt times are not retained; observations can miss intervening changes. Won and Complete do not establish payment or installation.',
    ],
  }
}
