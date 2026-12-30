import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { NutshellHttpError } from '../nutshell'
import { isLeadId } from './store'

export type HydrationExclusionReason = 'source_or_cutoff'
export type HydrationPendingReason =
  | 'invalid_lead_id'
  | 'evidence_changed'
  | 'unsafe_lead_url'
  | 'account_links_missing'
  | 'lead_join_missing'
  | 'company_join_missing'
  | 'display_name_missing'
  | 'unsafe_history_cursor'
  | 'history_id_conflict'
  | 'history_no_progress'
  | 'history_incomplete'
  | 'creation_anchor_missing'
  | 'history_cursor_loop'
  | 'assignment_unsupported'
  | 'assignment_join_missing'
  | 'assignment_chain_invalid'
  | 'assignment_ambiguous_or_missing'
  | 'assignee_email_ambiguous'
  | 'assignee_email_missing'
  | 'rest_unavailable_or_invalid'

export const assignmentGaps: ReadonlySet<HydrationPendingReason> = new Set([
  'creation_anchor_missing',
  'assignment_unsupported',
  'assignment_join_missing',
  'assignment_chain_invalid',
  'assignment_ambiguous_or_missing',
])

function parseNumericPrefix(entityId: string) {
  return BigInt(entityId.split('-')[0])
}

const id = z
  .string()
  .max(80)
  .regex(/^[1-9]\d{0,19}-[a-zA-Z][a-zA-Z0-9]*$/)
const seconds = z.number().int().positive().max(253402300799)
const leadResponse = z.object({
  leads: z.array(
    z.object({
      id,
      name: z.string().max(2000).nullable().catch(null),
      htmlUrl: z.string().url().nullable().catch(null),
      createdTime: z.object({ timestamp: seconds }),
      links: z.object({
        sources: z.array(id),
        accounts: z.array(id).nullable().catch(null),
      }),
    }),
  ),
  accounts: z
    .array(z.object({ id, name: z.string().max(2000).nullish() }))
    .catch([]),
})
const historyPageSize = 30
const historyResponse = z.object({
  meta: z.object({ previous: z.string().nullable().optional() }),
  events: z
    .array(
      z
        .object({
          id: z.string().regex(/^[1-9]\d{0,19}-events$/),
          createdTime: seconds,
          payloadType: z.string(),
          action: z.string(),
          links: z.object({ payloads: z.array(id) }).passthrough(),
        })
        .passthrough(),
    )
    .max(historyPageSize),
  payloads: z
    .array(
      z
        .object({
          id,
          type: z.string(),
          links: z.record(z.string(), z.unknown()).optional(),
        })
        .passthrough(),
    )
    .default([]),
  assigneeEntity: z
    .array(
      z
        .object({
          id,
          type: z.string(),
          emails: z.array(z.string()).optional().catch(undefined),
        })
        .passthrough(),
    )
    .default([]),
})

const historyEvent = historyResponse.shape.events.element
const teamPage = historyResponse.extend({
  events: z
    .array(
      z.union([
        historyEvent,
        historyEvent.extend({
          payloadType: z.literal('leads'),
          action: z.literal('action'),
          links: z.looseObject({ payloads: z.tuple([z.strictObject({})]) }),
        }),
      ]),
    )
    .max(historyPageSize),
})

export type HistoricalReassignment =
  | { replacementEventIds: string[] }
  | {
      originalId: string
      replacementId: string
      replacementEventId: string
      deletionEventId: string
      transferredAt: number
      deletedAt?: number
    }

type VerifiedWebLead = {
  sourceIds: number[]
  leadCreatedAt: Date
  assigneeId: string
  assignmentEventId: string
  reassignment?: HistoricalReassignment
}
export type HydrationResult =
  | (VerifiedWebLead & {
      status: 'eligible'
      companyName: string
      leadUrl: string
      assigneeEmail: string
    })
  | {
      status: 'pending'
      reason: HydrationPendingReason
      verifiedLead?: VerifiedWebLead
    }
  | { status: 'excluded'; reason: HydrationExclusionReason }

export type BackfillOwner =
  | { mode: 'single'; owner: string }
  | { mode: 'team'; owner: string }
type Verification = { mode: 'live' } | BackfillOwner

type HydrationOptions = {
  cutoff: Date
  expectedSourceIds?: number[]
  backfill?: BackfillOwner
  email: string
  apiKey: string
  fetcher?: typeof fetch
  signal?: AbortSignal
}
type HistoryPage = z.infer<typeof teamPage>
type HistoryEvent = HistoryPage['events'][number]
type History = {
  events: Map<string, HistoryEvent>
  payloads: Map<string, HistoryPage['payloads'][number]>
  users: Map<string, HistoryPage['assigneeEntity'][number]>
}
type HistoryBoundary = { id: bigint; time: number }
type RestReader = (path: string) => Promise<unknown>

class PendingEvidence extends Error {
  constructor(readonly reason: HydrationPendingReason) {
    super(reason)
  }
}

function createRestReader(options: HydrationOptions): RestReader {
  return async (path) => {
    const response = await (options.fetcher ?? fetch)(
      `https://app.nutshell.com/rest/${path}`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${options.email}:${options.apiKey}`).toString('base64')}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        redirect: 'error',
        signal: options.signal ?? AbortSignal.timeout(8000),
      },
    )
    if (!response.ok) throw new Error('rest_unavailable')
    return response.json()
  }
}

function leadBrowserUrl(htmlUrl: string | null, leadId: string) {
  if (!htmlUrl) return null
  const url = new URL(htmlUrl)
  if (
    url.origin !== 'https://app.nutshell.com' ||
    url.username ||
    url.password ||
    url.pathname.match(/^\/leads?\/([1-9]\d*)\/?$/)?.[1] !==
      leadId.split('-')[0] ||
    url.search ||
    url.hash
  )
    return null
  return url.href
}

const eligibleWebSources = new Set(['35-sources', '115-sources'])

export function isEligibleWebSource(sourceId: number) {
  return eligibleWebSources.has(`${sourceId}-sources`)
}

function resolveWebLead(
  raw: unknown,
  leadId: string,
  { cutoff, expectedSourceIds }: HydrationOptions,
) {
  const data = leadResponse.parse(raw)
  const matches = data.leads.filter((lead) => lead.id === leadId)
  if (matches.length !== 1) throw new PendingEvidence('lead_join_missing')
  const lead = matches[0]
  if (
    expectedSourceIds &&
    !isDeepStrictEqual(
      [...lead.links.sources].sort(),
      expectedSourceIds.map((sourceId) => `${sourceId}-sources`).sort(),
    )
  )
    throw new PendingEvidence('evidence_changed')
  const leadCreatedAt = new Date(lead.createdTime.timestamp * 1000)
  const sourceIds = lead.links.sources
    .filter((source) => eligibleWebSources.has(source))
    .map(parseNumericPrefix)
    .map(Number)
  if (!sourceIds.length || leadCreatedAt < cutoff)
    return { status: 'excluded' as const, reason: 'source_or_cutoff' as const }
  return {
    status: 'candidate' as const,
    lead,
    accounts: data.accounts,
    leadCreatedAt,
    sourceIds,
  }
}

function resolveCompanyName(
  lead: z.infer<typeof leadResponse>['leads'][number],
  linkedAccounts: z.infer<typeof leadResponse>['accounts'],
) {
  if (!lead.links.accounts)
    return { status: 'pending', reason: 'account_links_missing' } as const
  const firstAccount = lead.links.accounts[0]
  const accounts = linkedAccounts.filter(
    (account) => account.id === firstAccount,
  )
  if (firstAccount && accounts.length !== 1)
    return { status: 'pending', reason: 'company_join_missing' } as const
  const companyName = accounts[0]?.name?.trim() || lead.name?.trim()
  if (!companyName)
    return { status: 'pending', reason: 'display_name_missing' } as const
  return { status: 'eligible', companyName } as const
}

const cursorParameters = z
  .object({
    entity_id: z.string(),
    events: z.literal('assignments'),
    limit: z
      .string()
      .regex(/^[1-9]\d?$/)
      .refine((limit) => Number(limit) <= historyPageSize),
    max_id: z
      .string()
      .regex(/^[1-9]\d{0,19}(?:-events)?$/)
      .optional(),
    max_time: z
      .string()
      .regex(/^\d{1,12}$/)
      .optional(),
  })
  .strict()
  .refine(({ max_id, max_time }) => max_id || max_time)

function parseHistoryCursor(previous: string) {
  const cursor = new URL(previous, 'https://app.nutshell.com/rest/events')
  const params = cursor.searchParams
  if (
    cursor.origin !== 'https://app.nutshell.com' ||
    cursor.pathname !== '/rest/events' ||
    cursor.username ||
    cursor.password ||
    cursor.hash
  )
    throw new PendingEvidence('unsafe_history_cursor')
  const keys = [...params.keys()]
  if (keys.some((key) => params.getAll(key).length !== 1))
    throw new PendingEvidence('unsafe_history_cursor')
  const parsed = cursorParameters.safeParse(Object.fromEntries(params))
  if (!parsed.success) throw new PendingEvidence('unsafe_history_cursor')
  return { params, values: parsed.data }
}

function olderHistoryPath(
  previous: string,
  leadId: string,
  oldest: HistoryBoundary,
  teamBackfill: boolean,
) {
  const { params, values } = parseHistoryCursor(previous)
  if (values.entity_id !== leadId)
    throw new PendingEvidence('unsafe_history_cursor')
  if (values.max_id && parseNumericPrefix(values.max_id) > oldest.id) {
    if (
      !teamBackfill ||
      !values.max_time ||
      Number(values.max_time) >= oldest.time
    )
      throw new PendingEvidence('unsafe_history_cursor')
    params.set('max_id', String(oldest.id))
    params.set('max_time', String(oldest.time))
  }
  if (values.max_time && Number(values.max_time) > oldest.time)
    throw new PendingEvidence('unsafe_history_cursor')
  params.sort()
  return `events?${params}`
}

function mergeEntities<T extends { id: string }>(
  target: Map<string, T>,
  entries: T[],
) {
  for (const entry of entries) {
    const previous = target.get(entry.id)
    if (previous && !isDeepStrictEqual(previous, entry))
      throw new PendingEvidence('history_id_conflict')
    target.set(entry.id, entry)
  }
}

function mergeHistoryPage(
  history: History,
  page: HistoryPage,
  oldest: HistoryBoundary | null,
): HistoryBoundary {
  const previousCount = history.events.size
  mergeEntities(history.events, page.events)
  mergeEntities(history.payloads, page.payloads)
  for (const user of page.assigneeEntity) {
    const previous = history.users.get(user.id)
    history.users.set(
      user.id,
      previous && !isDeepStrictEqual(previous, user)
        ? { ...user, emails: undefined }
        : user,
    )
  }
  if (!page.events.length || history.events.size === previousCount)
    throw new PendingEvidence('history_no_progress')
  const boundary = {
    id: page.events.reduce((min, event) => {
      const value = parseNumericPrefix(event.id)
      return value < min ? value : min
    }, parseNumericPrefix(page.events[0].id)),
    time: Math.min(...page.events.map((event) => event.createdTime)),
  }
  if (oldest && boundary.id >= oldest.id && boundary.time >= oldest.time)
    throw new PendingEvidence('history_no_progress')
  return boundary
}

function creationAnchors(history: History, leadId: string) {
  return [...history.events.values()].filter(
    (event) =>
      event.payloadType === 'leads' &&
      event.action === 'create' &&
      event.links.payloads.some((payload) => payload === leadId),
  )
}

async function retrieveHistory(
  read: RestReader,
  leadId: string,
  teamBackfill: boolean,
): Promise<History> {
  const history: History = {
    events: new Map(),
    payloads: new Map(),
    users: new Map(),
  }
  let path = `events?entity_id=${leadId}&events=assignments&limit=${historyPageSize}`
  const cursors = new Set<string>()
  let oldest: HistoryBoundary | null = null
  for (let page = 0; page < 5; page++) {
    if (cursors.has(path)) throw new PendingEvidence('history_cursor_loop')
    cursors.add(path)
    const parsed = (teamBackfill ? teamPage : historyResponse).safeParse(
      await read(path),
    )
    if (!parsed.success) throw new PendingEvidence('history_incomplete')
    oldest = mergeHistoryPage(history, parsed.data, oldest)
    if (creationAnchors(history, leadId).length) return history
    if (!parsed.data.meta.previous)
      throw new PendingEvidence('creation_anchor_missing')
    path = olderHistoryPath(
      parsed.data.meta.previous,
      leadId,
      oldest,
      teamBackfill,
    )
  }
  throw new PendingEvidence('history_incomplete')
}

const assignmentPayload = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}-assignments$/),
  type: z.literal('assignments'),
  links: z.object({
    assignmentEntity: z.unknown(),
    assigneeEntity: id,
    replacedEntityAssignment: z
      .string()
      .regex(/^[1-9]\d{0,19}-assignments$/)
      .nullable(),
  }),
})
type JoinedAssignment = {
  event: HistoryEvent
  id: string
  assignee: string
  replaces: string | null
}

type AssignmentContext = {
  history: History
  leadId: string
  createdTime: number
  verification: Verification
}

function joinAssignments({
  history,
  leadId,
  createdTime,
  verification,
}: AssignmentContext): JoinedAssignment[] {
  const assignments = [...history.events.values()].filter(
    (event) => event.payloadType === 'assignments',
  )
  return assignments.map((event) => {
    if (
      (event.action !== 'create' &&
        !(verification.mode !== 'live' && event.action === 'delete')) ||
      event.createdTime < createdTime ||
      event.links.payloads.length !== 1 ||
      typeof event.links.payloads[0] !== 'string'
    )
      throw new PendingEvidence('assignment_unsupported')
    const parsed = assignmentPayload.safeParse(
      history.payloads.get(event.links.payloads[0]),
    )
    if (!parsed.success || parsed.data.links.assignmentEntity !== leadId)
      throw new PendingEvidence('assignment_join_missing')
    const { id, links } = parsed.data
    return {
      event,
      id,
      assignee: links.assigneeEntity,
      replaces: links.replacedEntityAssignment,
    }
  })
}

function validateReplacementChains(
  assignments: JoinedAssignment[],
  root: JoinedAssignment,
) {
  for (const assignment of assignments) {
    let current = assignment
    const visited = new Set<string>()
    while (current.id !== root.id) {
      if (visited.has(current.id))
        throw new PendingEvidence('assignment_chain_invalid')
      visited.add(current.id)
      const predecessors = assignments.filter(
        ({ id }) => id === current.replaces,
      )
      if (
        predecessors.length !== 1 ||
        predecessors[0].event.createdTime > current.event.createdTime
      )
        throw new PendingEvidence('assignment_chain_invalid')
      current = predecessors[0]
    }
  }
}

function resolveInitialAssignment(context: AssignmentContext) {
  const { history, leadId, createdTime, verification } = context
  const anchors = creationAnchors(history, leadId)
  if (anchors.length !== 1 || anchors[0].createdTime !== createdTime)
    throw new PendingEvidence('creation_anchor_missing')
  const joined = joinAssignments(context)
  const assignments = joined.filter(({ event }) => event.action === 'create')
  const deletion = joined.find(({ event }) => event.action === 'delete')
  const roots = assignments.filter(({ replaces }) => replaces === null)
  if (roots.length !== 1)
    throw new PendingEvidence('assignment_ambiguous_or_missing')
  const root = roots[0]
  const assigneeId = root.assignee
  if (!/^[1-9]\d{0,19}-users$/.test(assigneeId))
    throw new PendingEvidence('assignment_unsupported')
  validateReplacementChains(assignments, root)
  const initial = { assigneeId, assignmentEventId: root.event.id }
  if (verification.mode === 'live') return initial
  if (deletion) {
    return {
      ...initial,
      reassignment: verifyHandoff(joined, root, deletion, verification),
    }
  }
  if (assignments.length > 1) {
    const replacementEventIds = assignments
      .filter((item) => item !== root)
      .map((item) => item.event.id)
      .sort()
    return { ...initial, reassignment: { replacementEventIds } }
  }
  return initial
}

const handoffDelays = { single: [0], team: [0, 1] }

function verifyHandoff(
  joined: JoinedAssignment[],
  root: JoinedAssignment,
  deletion: JoinedAssignment,
  { mode, owner }: BackfillOwner,
): HistoricalReassignment {
  const replacement = joined.find(
    (item) => item.replaces === root.id && item.event.action === 'create',
  )
  if (
    joined.length !== 3 ||
    !replacement ||
    deletion.id !== root.id ||
    deletion.event.createdTime < root.event.createdTime ||
    !handoffDelays[mode].includes(
      replacement.event.createdTime - deletion.event.createdTime,
    ) ||
    replacement.assignee !== owner ||
    root.assignee === owner
  )
    throw new PendingEvidence('assignment_unsupported')
  return {
    originalId: root.id,
    replacementId: replacement.id,
    replacementEventId: replacement.event.id,
    deletionEventId: deletion.event.id,
    transferredAt: replacement.event.createdTime,
    ...(deletion.event.createdTime !== replacement.event.createdTime && {
      deletedAt: deletion.event.createdTime,
    }),
  }
}

function resolveAssigneeEmail(history: History, assigneeId: string) {
  const users = [...history.users.values()].filter(
    (user) => user.id === assigneeId && user.type === 'users',
  )
  if (users.length !== 1 || users[0].emails?.length !== 1)
    return { status: 'pending', reason: 'assignee_email_ambiguous' } as const
  const email = z
    .string()
    .email()
    .safeParse(users[0].emails[0].trim().toLowerCase())
  if (!email.success)
    return { status: 'pending', reason: 'assignee_email_missing' } as const
  return { status: 'eligible', assigneeEmail: email.data } as const
}

export async function hydrateLead(
  leadId: string,
  options: HydrationOptions,
): Promise<HydrationResult> {
  if (!isLeadId(leadId)) return { status: 'pending', reason: 'invalid_lead_id' }
  const read = createRestReader(options)
  try {
    const candidate = resolveWebLead(
      await read(`leads/${leadId}`),
      leadId,
      options,
    )
    if (candidate.status === 'excluded') return candidate
    const { sourceIds, leadCreatedAt } = candidate
    const verification: Verification = options.backfill ?? { mode: 'live' }
    const history = await retrieveHistory(
      read,
      leadId,
      verification.mode === 'team',
    )
    const assignment = resolveInitialAssignment({
      history,
      leadId,
      createdTime: leadCreatedAt.getTime() / 1000,
      verification,
    })
    const verifiedLead = { sourceIds, leadCreatedAt, ...assignment }
    const leadUrl = leadBrowserUrl(candidate.lead.htmlUrl, leadId)
    if (!leadUrl)
      return { status: 'pending', reason: 'unsafe_lead_url', verifiedLead }
    const display = resolveCompanyName(candidate.lead, candidate.accounts)
    if (display.status === 'pending') return { ...display, verifiedLead }
    const assigneeEmailResult = resolveAssigneeEmail(
      history,
      assignment.assigneeId,
    )
    if (assigneeEmailResult.status === 'pending')
      return { ...assigneeEmailResult, verifiedLead }
    return {
      ...verifiedLead,
      leadUrl,
      companyName: display.companyName,
      ...assigneeEmailResult,
    }
  } catch (error) {
    if (error instanceof NutshellHttpError) throw error
    return {
      status: 'pending',
      reason:
        error instanceof PendingEvidence
          ? error.reason
          : 'rest_unavailable_or_invalid',
    }
  }
}
