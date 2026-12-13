import { z } from 'zod'
import { analysisApproval } from './lead-analysis-approval'
import { IneligibleLeadError } from './lead-attachment-capture'
import { evidenceTimestamp } from './evidence-timestamp'
import { AnalysisError } from './lead-analysis-error'
import { createEvidenceAnalysis } from './lead-evidence-analysis'
import { summarizeValues } from './lead-value'
import { comparisonDimensions as dimensions } from './lead-evidence-facts'

const selectionSchema = z
  .object({
    leadIds: z
      .array(z.number().int().positive().max(2147483647))
      .min(1)
      .max(100),
    question: z.string().trim().min(1).max(2000),
    selectionRules: z.string().trim().min(1).max(4000),
    selectionKind: z.enum(['cohort', 'outcome_enriched']),
    observationWindow: z
      .object({
        start: evidenceTimestamp,
        end: evidenceTimestamp,
      })
      .strict()
      .refine((w) => Date.parse(w.start) < Date.parse(w.end)),
    gapPolicy: z.enum(['disclose', 'exclude']),
  })
  .strict()
type Analysis = Awaited<
  ReturnType<ReturnType<typeof createEvidenceAnalysis>['read']>
>
type Fact = Analysis['facts'][number]
type Window = z.infer<typeof selectionSchema>['observationWindow']

function inWindow(at: string | null, window: Window) {
  const time = Date.parse(String(at))
  if (!Number.isFinite(time)) return 'unknown'
  if (time < Date.parse(window.start)) return 'outside'
  if (time >= Date.parse(window.end)) return 'outside'
  return 'within'
}

function currentState(fact: Fact) {
  if (!fact.currentlySupported) return 'unknown'
  return (
    {
      starting_condition: 'documented',
      salesperson_action: 'documented',
      customer_obstacle: 'documented',
      constraint: fact.currentResolution,
      exchange: fact.currentExchangeClassification,
      reply_relationship: fact.currentReplyStatus,
      milestone: fact.currentMilestoneStatus,
      customer_response: fact.response,
    }[fact.category] ?? 'unknown'
  )
}

function sourceGaps(source: Analysis['coverage']['emails']['sources'][number]) {
  const gaps: string[] = []
  if (source.state !== 'retained') gaps.push(source.state)
  if (source.body === 'missing') gaps.push('missing_body')
  if (limitedTranscript(source.quality)) gaps.push('transcript_quality')
  return gaps
}

function limitedTranscript(
  quality: Analysis['coverage']['notes']['sources'][number]['quality'],
) {
  return quality && quality.limitation !== 'multiple_labels_observed'
}

function categoryGaps(
  report: Analysis['coverage']['notes' | 'emails' | 'attachments'],
) {
  const gaps: string[] = []
  if (report.needsRetry) gaps.push('retry')
  if (report.needsInvestigation) gaps.push('investigation')
  if (['stale', 'unknown'].includes(report.checks.freshness))
    gaps.push(report.checks.freshness)
  return [...gaps, ...report.sources.flatMap(sourceGaps)]
}

function coverageGaps(coverage: Analysis['coverage']) {
  const gaps = (['notes', 'emails', 'attachments'] as const).flatMap(
    (category) =>
      categoryGaps(coverage[category]).map((gap) => `${category}:${gap}`),
  )
  if (!coverage.emails.discovery.sweepCompletedAt)
    gaps.push('emails:discovery_incomplete_or_unknown')
  if (missingTranscript(coverage.expectedSources.transcriptNote))
    gaps.push('notes:expected_transcript_missing')
  if (coverage.outcomes.freshness !== 'fresh')
    gaps.push(`outcomes:${coverage.outcomes.freshness}`)
  return gaps
}

function missingTranscript(
  transcript: Analysis['coverage']['expectedSources']['transcriptNote'],
) {
  return transcript.noteId && !transcript.retained
}

function classifyOutcome(status: string | null) {
  if (!status) return 'unknown'
  if (['won', 'lost', 'cancelled'].includes(status)) return status
  return ['open', 'pending'].includes(status) ? 'unresolved' : 'unknown'
}

function windowedOutcome(
  coverage: Analysis['coverage'],
  outcomeWindow: string,
) {
  if (outcomeWindow !== 'within') return { outcome: 'unknown', complete: null }
  return {
    outcome: classifyOutcome(coverage.outcomes.status),
    complete: coverage.outcomes.isComplete,
  }
}

function outcomeDescription(coverage: Analysis['coverage'], window: Window) {
  const outcomeWindow = inWindow(coverage.outcomes.lastSuccessfulAt, window)
  const { outcome, complete } = windowedOutcome(coverage, outcomeWindow)
  const gaps: string[] = []
  if (outcomeWindow !== 'within') gaps.push(`outcomes:window_${outcomeWindow}`)
  if (outcome === 'unknown') gaps.push('outcomes:unknown_status')
  if (complete === null) gaps.push('outcomes:unknown_complete')
  return { outcome, complete, outcomeWindow, gaps }
}

function eventWindow(fact: Fact, window: Window) {
  return fact.currentlySupported
    ? inWindow(fact.timing.eventAt, window)
    : 'unknown'
}

function factDimension(fact: Fact) {
  return `${fact.category}.${fact.milestone?.kind ?? fact.dimension}`
}

function factCell(fact: Fact, window: Window) {
  const observed = eventWindow(fact, window)
  const state = currentState(fact)
  const phase = fact.timing.phase
  const gaps: string[] = []
  if (observed !== 'within') gaps.push(`evidence:window_${observed}`)
  if (['unknown', 'unavailable'].includes(state))
    gaps.push('evidence:unknown_support')
  if (phase === 'unknown') gaps.push('evidence:unknown_timing')
  return {
    observed,
    gaps,
    dimension: factDimension(fact),
    cell: { state, phase, window: observed },
  } as const
}

type Cell = ReturnType<typeof factCell>['cell']

function compareCells(a: Cell, b: Cell) {
  return (
    a.state.localeCompare(b.state) ||
    a.phase.localeCompare(b.phase) ||
    a.window.localeCompare(b.window)
  )
}

function evidenceCells(facts: Fact[], window: Window) {
  const gaps: string[] = []
  const cells = new Map<string, Cell[]>(dimensions.map((d) => [d, []]))
  const evidenceWindow = { within: 0, outside: 0, unknown: 0 }
  // Only latest facts from the gated read; never history or stored classifications.
  for (const fact of facts) {
    const entry = factCell(fact, window)
    evidenceWindow[entry.observed]++
    gaps.push(...entry.gaps)
    if (entry.observed === 'outside') continue
    const values = cells.get(entry.dimension)!
    if (!values.some((value) => compareCells(value, entry.cell) === 0))
      values.push(entry.cell)
  }
  cells.forEach((values) => {
    if (!values.length) {
      values.push({ state: 'unknown', phase: 'unknown', window: 'unknown' })
      gaps.push('evidence:missing_dimension')
    }
  })
  return { evidenceWindow, cells, gaps }
}

function describeLead(leadId: number, analysis: Analysis, window: Window) {
  const outcome = outcomeDescription(analysis.coverage, window)
  const evidence = evidenceCells(analysis.facts, window)
  const exclusionReasons = [
    ...new Set([...coverageGaps(analysis.coverage), ...outcome.gaps]),
  ].sort()
  const gaps = [...exclusionReasons, ...evidence.gaps]
  return {
    leadId,
    ...outcome,
    ...evidence,
    leadValue:
      outcome.outcomeWindow === 'within' ? analysis.leadValue.current : null,
    coverage: analysis.coverage,
    exclusionReasons,
    gaps: [...new Set(gaps)].sort(),
  }
}
type Lead = ReturnType<typeof describeLead>

function groupCells(rows: Lead[], dimension: string) {
  const buckets: (Cell & { members: Lead[] })[] = []
  for (const row of rows) {
    for (const cell of row.cells.get(dimension)!) {
      const bucket = buckets.find((item) => compareCells(item, cell) === 0)
      if (bucket) bucket.members.push(row)
      else buckets.push({ ...cell, members: [row] })
    }
  }
  return buckets.sort(compareCells)
}

function dimensionReport(rows: Lead[]) {
  const counts: Record<string, (Cell & { leads: number })[]> = {}
  const values: Record<
    string,
    (Cell & { leadValue: ReturnType<typeof summarizeValues> })[]
  > = {}
  for (const dimension of dimensions) {
    const buckets = groupCells(rows, dimension)
    counts[dimension] = buckets.map(({ members, ...cell }) => ({
      ...cell,
      leads: members.length,
    }))
    values[dimension] = buckets.map(({ members, ...cell }) => ({
      ...cell,
      leadValue: summarizeValues(members),
    }))
  }
  return { dimensions: counts, valueByDimension: values }
}

function groupReport(outcome: string, leads: Lead[]) {
  const rows = leads.filter((lead) => lead.outcome === outcome)
  const reasons = [...new Set(rows.flatMap((row) => row.gaps))].sort()
  return {
    outcome,
    leads: rows.length,
    leadIds: rows.map((row) => row.leadId),
    complete: {
      yes: rows.filter((row) => row.complete === true).length,
      no: rows.filter((row) => row.complete === false).length,
      unknown: rows.filter((row) => row.complete == null).length,
    },
    coverage: {
      leadsWithGaps: rows.filter((row) => row.gaps.length).length,
      categories: Object.fromEntries(
        (['notes', 'emails', 'attachments'] as const).map((category) => [
          category,
          {
            leadsWithRetainedSources: rows.filter(
              (row) => row.coverage[category].counts.retained > 0,
            ).length,
            leadsWithMissingSources: rows.filter(
              (row) => row.coverage[category].counts.missing > 0,
            ).length,
            leadsWithAmbiguousSources: rows.filter(
              (row) => row.coverage[category].counts.ambiguous > 0,
            ).length,
            leadsWithStaleChecks: rows.filter(
              (row) => row.coverage[category].checks.freshness === 'stale',
            ).length,
            leadsWithUnknownChecks: rows.filter(
              (row) => row.coverage[category].checks.freshness === 'unknown',
            ).length,
          },
        ]),
      ),
      gaps: reasons.map((reason) => ({
        reason,
        leads: rows.filter((row) => row.gaps.includes(reason)).length,
      })),
    },
    leadValue: summarizeValues(rows),
    ...dimensionReport(rows),
  }
}

/** Server-only read capability. The HTTP adapter must bind an authenticated admin. */
type ComparisonOptions = Omit<
  Parameters<typeof createEvidenceAnalysis>[0],
  'leadId'
>

async function readSelectedLead(options: ComparisonOptions, leadId: number) {
  try {
    return await createEvidenceAnalysis({ ...options, leadId }).read()
  } catch (error) {
    if (error instanceof IneligibleLeadError) return null
    // Approval, account, decryption and DB failures abort; never silently drop a lead.
    throw error
  }
}

export async function createEvidenceComparison(
  options: ComparisonOptions,
  input: unknown,
) {
  const parsed = approvedSelection(input, options.accountId)
  const selection = { ...parsed, leadIds: [...new Set(parsed.leadIds)] }
  const leads: Lead[] = []
  const exclusions: { leadId: number; reasons: string[] }[] = []
  for (const leadId of selection.leadIds) {
    const analysis = await readSelectedLead(options, leadId)
    if (!analysis) {
      exclusions.push({ leadId, reasons: ['ineligible_or_unknown_lead'] })
      continue
    }
    const lead = describeLead(leadId, analysis, selection.observationWindow)
    leads.push(lead)
    if (excludeForGaps(selection.gapPolicy, lead))
      exclusions.push({ leadId, reasons: lead.exclusionReasons })
  }
  const included = leads.filter(
    (lead) => !exclusions.some((exclusion) => exclusion.leadId === lead.leadId),
  )
  return {
    contractVersion: 'lead-evidence-comparison-v1',
    generatedAt: new Date().toISOString(),
    dimensionRoles: { 'milestone.signature': 'closing_evidence' },
    selection,
    counts: {
      requested: parsed.leadIds.length,
      selected: selection.leadIds.length,
      included: included.length,
      excluded: exclusions.length,
    },
    exclusions,
    groups: ['won', 'lost', 'cancelled', 'unresolved', 'unknown'].map(
      (outcome) => groupReport(outcome, included),
    ),
    leads: leads.map((lead) => ({
      leadId: lead.leadId,
      leadValue: lead.leadValue,
      outcome: lead.outcome,
      complete: lead.complete,
      outcomeWindow: lead.outcomeWindow,
      evidenceWindow: lead.evidenceWindow,
      gaps: lead.gaps,
      coverage: lead.coverage,
    })),
    limitations: [
      'Descriptive unique-lead comparisons only; no conversion estimates, causal claims or salesperson rankings. Outcome-enriched selections are not population cohorts.',
      'Current in-window CRM lead values are estimates, not signed contract values or collected revenue. Each currency is separate. Missing values do not enter statistics. Evidence buckets overlap; do not add their totals.',
      'Window is inclusive start, exclusive end. Only the current outcome snapshot is considered, by last successful observation time; this is NOT a historical as-of reconstruction. Outside/absent snapshots yield unknown outcome and Complete.',
      'Only currently supported, explicitly human-reviewed event times place evidence within the window. Outside-window facts are excluded; absent/unsupported times stay in separate window:unknown buckets. Current known states with undated evidence are not within-window evidence. Source, capture and review times are not event times.',
      'Coverage is current at read time, not window-filtered historical coverage. Exclusion policy removes leads with capture-coverage or outcome gaps; missing analytical dimensions and unknown event timing remain disclosed, not evidence of failed capture. Neither policy requires or asserts complete communications.',
      'Dimensions count unique leads in each state/phase, not facts, versions or history. Buckets can overlap for locations, offers or conflicting human interpretations; sums need not equal the group denominator. Unknown is not proof of absence.',
      'Starting conditions are separate from salesperson actions. Signatures are closing evidence regardless of chronological phase, never early predictors. Post-close execution and unknown timing are not early predictors. Won and Complete independently establish neither payment nor installation.',
      'Reads are observational, sequential and not a frozen database snapshot. Current-support checks and coverage limitations from per-lead analysis still apply. Exact passages verify text identity, not human semantic truth.',
    ],
  }
}

function approvedSelection(input: unknown, accountId: string) {
  const selection = selectionSchema.parse(input)
  if (!analysisApproval(accountId))
    throw new AnalysisError(503, 'Analysis approval unavailable')
  return selection
}

function excludeForGaps(policy: string, lead: Lead) {
  return policy === 'exclude' && lead.exclusionReasons.length > 0
}
