import { InferSelectModel, sql, type SQLWrapper } from 'drizzle-orm'
import type { LeadIntake, MarketInquiry } from '@/lib/lead-intake'
import type { ImagePrompts } from '@/lib/mockup/instructions'
import type { NoteDelivery } from '@/types/note-delivery'
import {
  pgTable,
  pgView,
  uuid,
  serial,
  text,
  timestamp,
  integer,
  jsonb,
  numeric,
  index,
  varchar,
  primaryKey,
  vector,
  unique,
  uniqueIndex,
  boolean,
  check,
} from 'drizzle-orm/pg-core'

export const historicalLeadRuns = pgTable(
  'historical_lead_runs',
  {
    runId: uuid('run_id').primaryKey(),
    accountId: text('account_id').notNull(),
    environment: text('environment').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    lastDay: text('last_day'),
    manifest: text('manifest').notNull(),
    receipts: text('receipts'),
    audit: jsonb('audit').notNull(),
  },
  (table) => [
    uniqueIndex('historical_lead_active_account')
      .on(table.accountId)
      .where(sql`${table.status} = 'scheduled'`),
    unique('historical_lead_account_day').on(table.accountId, table.lastDay),
    check(
      'historical_lead_status',
      sql`${table.status} IN ('scheduled','completed','expired','paused')`,
    ),
  ],
)

export const user = pgTable(
  'User',
  {
    id: varchar('id', { length: 21 }).primaryKey().notNull(),
    email: varchar('email', { length: 64 }).notNull(),
    password: varchar('password', { length: 64 }),
    role: varchar('role', { length: 20 }).default('user'),
    twilioPhoneNumber: varchar('twilio_phone_number', { length: 20 }),
    cellPhoneNumber: varchar('cell_phone_number', { length: 16 }),
    taskRouterWorkerSid: varchar('taskrouter_worker_sid', { length: 34 }),
    workerActivity: varchar('worker_activity', { length: 20 }).default(
      'offline',
    ),
    callsAccepted: integer('calls_accepted').notNull().default(0),
    callsRejected: integer('calls_rejected').notNull().default(0),
    callsMissed: integer('calls_missed').notNull().default(0),
    lastAttemptSid: varchar('last_attempt_sid', { length: 48 }),
    lastRejectAt: timestamp('last_reject_at'),
  },
  (table) => ({
    twilioPhoneUnique: unique('user_twilio_phone_number_unique').on(
      table.twilioPhoneNumber,
    ),
  }),
)

export type User = InferSelectModel<typeof user>

export const callTranscriptionSessions = pgTable(
  'call_transcription_sessions',
  {
    sessionId: text('session_id').primaryKey(),
    accountSid: text('account_sid').notNull(),
    parentCallSid: text('parent_call_sid').notNull().unique(),
    legSid: text('leg_sid').notNull().unique(),
    taskSid: text('task_sid').notNull(),
    workerSid: text('worker_sid').notNull(),
    ownerId: varchar('owner_id', { length: 21 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    inboundSpeaker: text('inbound_speaker').notNull(),
    transcriptionSid: text('transcription_sid').unique(),
    startFailed: boolean('start_failed').notNull().default(false),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    recoveryAttempts: integer('recovery_attempts').notNull().default(0),
    finalizationClaim: uuid('finalization_claim'),
    completedVersion: integer('completed_version'),
    nutshellLeadId: integer('nutshell_lead_id')
      .unique()
      .references(() => nutshellLeads.nutshellLeadId),
    encryptedSubmission: text('encrypted_submission'),
    deliveryState: text('delivery_state'),
    deliveryVersion: integer('delivery_version'),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
    deliveryResult: jsonb('delivery_result').$type<NoteDelivery>(),
    deliveryUpdatedAt: timestamp('delivery_updated_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    encryptedProvider: text('encrypted_provider'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).default(
      sql`now() + interval '7 days'`,
    ),
  },
  (table) => [
    index('call_transcription_expiry').on(table.expiresAt),
    index('call_transcription_due').on(table.nextAttemptAt),
    index('call_transcription_delivery').on(
      table.deliveryState,
      table.deliveryUpdatedAt,
    ),
    check(
      'call_transcription_delivery_state',
      sql`${table.deliveryState} IN ('creating','pending','attempting','verified','unresolved')`,
    ),
    check(
      'call_transcription_speaker',
      sql`${table.inboundSpeaker} IN ('agent','caller')`,
    ),
  ],
)

export const callTranscriptionVersions = pgTable(
  'call_transcription_versions',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => callTranscriptionSessions.sessionId, {
        onDelete: 'cascade',
      }),
    version: integer('version').notNull(),
    finalizedAt: timestamp('finalized_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    encryptedEvidence: text('encrypted_evidence').notNull(),
    captureGaps: jsonb('capture_gaps').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.version] })],
)

export const callTranscriptionEvents = pgTable(
  'call_transcription_events',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => callTranscriptionSessions.sessionId, {
        onDelete: 'cascade',
      }),
    accountSid: text('account_sid').notNull(),
    transcriptionSid: text('transcription_sid').notNull(),
    sequenceId: integer('sequence_id').notNull(),
    kind: text('kind').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    speechAt: timestamp('speech_at', { withTimezone: true }),
    track: text('track'),
    encryptedText: text('encrypted_text'),
  },
  (table) => [
    primaryKey({
      columns: [table.accountSid, table.transcriptionSid, table.sequenceId],
    }),
    index('call_transcription_session_events').on(table.sessionId),
  ],
)

export const passkey = pgTable('Passkey', {
  id: varchar('id', { length: 36 }).primaryKey().notNull(),
  userId: varchar('user_id', { length: 21 })
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  credentialId: text('credential_id').notNull().unique(),
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  deviceType: varchar('device_type', { length: 32 }),
  transports: text('transports'),
  name: varchar('name', { length: 64 }).default('Passkey'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type Passkey = InferSelectModel<typeof passkey>

export const openaiLogs = pgTable('openai_logs', {
  id: serial('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  promptTokens: integer('prompt_tokens').notNull(),
  completionTokens: integer('completion_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  cost: numeric('cost', { precision: 10, scale: 6 }).notNull(),
  sessionId: text('session_id'),
  status: text('status').default('completed'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export const billboardLocations = pgTable(
  'billboard_locations',
  {
    id: serial('id').primaryKey(),
    city: text('city').notNull(),
    state: text('state').notNull(),
    county: text('county'),

    avgDailyViews: text('avg_daily_views'),
    fourWeekRange: text('four_week_range'),
    market: text('market'),
    marketRange: text('market_range'),
    generalRange: text('general_range'),
    details: text('details'),

    avgBullPricePerMonth: integer('avg_bull_price_per_month').default(0),
    avgStatBullViewsPerWeek: integer('avg_stat_bull_views_per_week').default(0),
    avgPosterPricePerMonth: integer('avg_poster_price_per_month').default(0),
    avgPosterViewsPerWeek: integer('avg_poster_views_per_week').default(0),
    avgDigitalPricePerMonth: integer('avg_digital_price_per_month').default(0),
    avgDigitalViewsPerWeek: integer('avg_digital_views_per_week').default(0),
    avgViewsPerPeriod: text('avg_views_per_period'),

    embedding: vector('embedding', { dimensions: 512 }),
  },
  (table) => ({
    embeddingIndex: index('embedding_index').using(
      'hnsw',
      table.embedding.op('vector_cosine_ops'),
    ),
    cityStateIndex: index('city_state_idx').on(table.city, table.state),
    cityStateUnique: unique('city_state_unique').on(table.city, table.state),
  }),
)

export type BillboardLocation = InferSelectModel<typeof billboardLocations>
export type NewBillboardLocation = typeof billboardLocations.$inferInsert

function captureCheckpointCheck(value: SQLWrapper, states: SQLWrapper) {
  return sql`${value} IS NULL OR ((
    jsonb_typeof(${value}) = 'object'
    AND ${value} ?& ARRAY['state','attempts','nextAttemptAt']
    AND jsonb_typeof(${value}->'state') = 'string'
    AND ${value}->>'state' IN (${states})
    AND jsonb_typeof(${value}->'attempts') = 'number'
    AND (${value}->'attempts')::text ~ '^(0|[1-9][0-9]*)$'
    AND jsonb_typeof(${value}->'nextAttemptAt') = 'string'
    AND ${value}->>'nextAttemptAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
    AND pg_input_is_valid(${value}->>'nextAttemptAt', 'timestamp with time zone')
  ) IS TRUE)`
}

export const nutshellLeads = pgTable(
  'nutshell_leads',
  {
    id: serial('id').primaryKey(),
    nutshellLeadId: integer('nutshell_lead_id').notNull().unique(),
    description: text('description'),
    status: integer('status').notNull().default(0),
    stageName: text('stage_name'),
    saleConfirmedAt: timestamp('sale_confirmed_at', { withTimezone: true }),
    callTranscript: text('call_transcript'),
    value: numeric('value', { precision: 12, scale: 2 }),
    currency: varchar('currency', { length: 3 }).default('USD'),
    assigneeEmail: text('assignee_email'),
    createdByUserId: text('created_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    nutshellCreatedAt: timestamp('nutshell_created_at'),
    platformCreatedAt: timestamp('platform_created_at', { withTimezone: true }),
    intake: jsonb('intake').$type<LeadIntake>(),
    closedAt: timestamp('closed_at'),
    noteDelivery: jsonb('note_delivery').$type<NoteDelivery>(),
    transcriptCapture: jsonb('transcript_capture').$type<{
      state: 'pending' | 'running' | 'captured'
      attempts: number
      nextAttemptAt: string
      runId?: string
    }>(),
    emailCapture: jsonb('email_capture').$type<{
      state: 'idle' | 'running' | 'partial'
      attempts: number
      nextAttemptAt: string
      lastSyncedAt?: string
      initialScanComplete?: true
      knownEmailCount?: number
      paginationComplete?: boolean
      runId?: string
      lastError?: string
      scan?: {
        version: number
        requestId: string | null
        nextPage: number
        pending: {
          emailId: string
          decision: 'confirmed' | 'uncertain'
          reason: string
        }[]
        paginationComplete: boolean
        hasGaps: boolean
      }
    }>(),
    emailCaptureRequestId: varchar('email_capture_request_id', { length: 36 }),
    syncedAt: timestamp('synced_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'nutshell_leads_intake_check',
      sql`${table.intake} IS NULL OR (${table.platformCreatedAt} IS NOT NULL AND ${table.intake} @> '{"version":1}'::jsonb)`,
    ),
    check(
      'nutshell_leads_transcript_checkpoint_check',
      captureCheckpointCheck(
        table.transcriptCapture,
        sql`'pending','running','captured'`,
      ),
    ),
    check(
      'nutshell_leads_email_checkpoint_check',
      captureCheckpointCheck(
        table.emailCapture,
        sql`'idle','running','partial'`,
      ),
    ),
  ],
)

export type NutshellLeadCache = Omit<
  InferSelectModel<typeof nutshellLeads>,
  'intake'
>

export const leadMarketInquiries = pgTable(
  'lead_market_inquiries',
  {
    id: uuid('id').primaryKey(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => nutshellLeads.id),
    locationId: integer('location_id').references(() => billboardLocations.id, {
      onDelete: 'set null',
    }),
    inquiry: jsonb('inquiry').$type<MarketInquiry>().notNull(),
  },
  (table) => [
    index('lead_market_inquiries_lead_idx').on(table.leadId),
    index('lead_market_inquiries_location_idx').on(table.locationId),
    check(
      'lead_market_inquiries_id_check',
      sql`((${table.inquiry}->>'id')::uuid = ${table.id}) IS TRUE`,
    ),
  ],
)

export const webLeads = pgTable(
  'web_leads',
  {
    leadId: integer('lead_id').primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    eventId: varchar('event_id', { length: 80 }).notNull(),
    sourceIds: integer('source_ids').array().notNull(),
    initialAssignee: varchar('initial_assignee', { length: 80 }).notNull(),
    assignmentEventId: varchar('assignment_event_id', { length: 80 }).notNull(),
    emailCapture:
      jsonb('email_capture').$type<
        NonNullable<typeof nutshellLeads.$inferSelect.emailCapture>
      >(),
    emailCaptureRequestId: varchar('email_capture_request_id', { length: 36 }),
  },
  (table) => [
    check(
      'web_leads_email_checkpoint_check',
      captureCheckpointCheck(
        table.emailCapture,
        sql`'idle','running','partial'`,
      ),
    ),
  ],
)

export const trackingCandidates = pgView('tracking_candidates', {
  leadId: integer('lead_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  channel: text('channel').notNull(),
}).as(sql`
  SELECT nutshell_lead_id AS lead_id, platform_created_at AS created_at, 'call' AS channel
  FROM nutshell_leads WHERE platform_created_at IS NOT NULL
  UNION ALL
  SELECT w.lead_id, w.created_at, 'web' AS channel FROM web_leads w
  WHERE NOT EXISTS (SELECT FROM nutshell_leads l WHERE l.nutshell_lead_id = w.lead_id AND l.platform_created_at IS NOT NULL)
`)

export const emailManifestObservations = pgView('email_manifest_observations', {
  accountId: text('account_id').notNull(),
  leadId: integer('lead_id'),
  recordId: uuid('record_id').notNull(),
  runId: uuid('run_id').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  emailId: text('email_id'),
  state: text('state'),
  versionId: text('version_id'),
  item: jsonb('item'),
}).as(sql`
  SELECT l.account_id, l.nutshell_lead_id AS lead_id, l.id AS record_id,
         r.id AS run_id, r.started_at, r.ended_at, email_id,
         item->>'state' AS state, item->>'emailVersionId' AS version_id, item
  FROM lead_records l JOIN lead_capture_runs r ON r.lead_id = l.id
  CROSS JOIN LATERAL (
    SELECT item->>'emailId' AS email_id, item
    FROM jsonb_array_elements(r.manifest) item WHERE item ? 'emailId'
    UNION ALL
    SELECT source->>'emailId', NULL::jsonb
    FROM jsonb_array_elements(r.scope) source
    WHERE (r.ended_at IS NULL OR r.state = 'failed') AND source ? 'emailId'
      AND NOT r.manifest @> jsonb_build_array(jsonb_build_object('emailId', source->>'emailId'))
  ) attempts
`)

export type SalesStatus = 'open' | 'pending' | 'won' | 'lost' | 'cancelled'
export type OutcomeObservationKind =
  | 'baseline'
  | 'stage'
  | 'status'
  | 'value'
  | 'details'

export interface LeadOutcomeSnapshot {
  rev: string
  description: string | null
  stageId: number | null
  stageName: string | null
  pipelineId: number | null
  pipelineName: string | null
  status: SalesStatus
  isComplete: boolean
  completePipelineId: number
  completeStageId: number
  assigneeId: `Users:${number}` | `Teams:${number}` | null
  assigneeEmail: string | null
  assigneeEmailIssue?: 'invalid' | 'ambiguous' | 'missing'
  budget?: LeadIntake['budget']
  rateEstimate?: LeadIntake['rateEstimate']
  outcome?: { id: number; description: string }
  campaign?: {
    market?: string
    start?: string
    duration?: string
    boardType?: string
  }
  value: string | null
  currency: string | null
  sourceIds: number[]
  createdAt: string | null
  closedAt: string | null
}

function outcomeSnapshotCheck(value: SQLWrapper) {
  const nullableText = [
    'description',
    'stageName',
    'pipelineName',
    'assigneeEmail',
    'createdAt',
    'closedAt',
  ]
  const nullableIds = ['stageId', 'pipelineId']
  const requiredIds = ['completePipelineId', 'completeStageId']
  const field = (key: string) => sql`${value}->${sql.raw(`'${key}'`)}`
  return sql`(
    jsonb_typeof(${value}) = 'object'
    AND ${value} ?& ARRAY['rev','description','stageId','stageName','pipelineId','pipelineName','status','isComplete','completePipelineId','completeStageId','assigneeId','assigneeEmail','value','currency','sourceIds','createdAt','closedAt']
    AND jsonb_typeof(${value}->'rev') = 'string' AND length(${value}->>'rev') > 0
    AND jsonb_typeof(${value}->'status') = 'string'
    AND ${value}->>'status' IN ('open','pending','won','lost','cancelled')
    AND ${sql.join(
      nullableText.map(
        (key) => sql`jsonb_typeof(${field(key)}) IN ('string','null')`,
      ),
      sql` AND `,
    )}
    AND ${sql.join(
      nullableIds.map(
        (key) =>
          sql`(${field(key)} = 'null'::jsonb OR (jsonb_typeof(${field(key)}) = 'number' AND (${field(key)})::text ~ '^[1-9][0-9]*$'))`,
      ),
      sql` AND `,
    )}
    AND ${sql.join(
      requiredIds.map(
        (key) =>
          sql`(jsonb_typeof(${field(key)}) = 'number' AND (${field(key)})::text ~ '^[1-9][0-9]*$')`,
      ),
      sql` AND `,
    )}
    AND jsonb_typeof(${value}->'isComplete') = 'boolean'
    AND (${value}->'isComplete' = 'true'::jsonb) =
      (${value}->'pipelineId' = ${value}->'completePipelineId' AND ${value}->'stageId' = ${value}->'completeStageId')
    AND (${value}->'assigneeId' = 'null'::jsonb OR
      (jsonb_typeof(${value}->'assigneeId') = 'string' AND ${value}->>'assigneeId' ~ '^(Users|Teams):[1-9][0-9]*$'))
    AND (${value}->'value' = 'null'::jsonb OR
      (jsonb_typeof(${value}->'value') = 'string' AND ${value}->>'value' ~ '^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$'))
    AND (${value}->'currency' = 'null'::jsonb OR
      (jsonb_typeof(${value}->'currency') = 'string' AND length(${value}->>'currency') = 3))
    AND jsonb_typeof(${value}->'sourceIds') = 'array'
    AND NOT jsonb_path_exists(${value}, 'strict $.sourceIds[*] ? (@.type() != "number" || @ <= 0 || @ != @.floor())', '{}', true)
  ) IS TRUE`
}

export const leadTrackingState = pgTable(
  'lead_tracking_state',
  {
    leadId: integer('lead_id').primaryKey(),
    version: text('version').notNull(),
    snapshot: jsonb('snapshot').$type<LeadOutcomeSnapshot>().notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull(),
    priorSyncs: timestamp('prior_syncs', { withTimezone: true })
      .array()
      .notNull()
      .default(sql`'{}'::timestamptz[]`),
  },
  (table) => [
    index('lead_tracking_state_sync_idx').on(table.syncedAt),
    check(
      'lead_tracking_state_snapshot_check',
      outcomeSnapshotCheck(table.snapshot),
    ),
  ],
)

export const leadTrackingHistory = pgTable(
  'lead_tracking_history',
  {
    id: serial('id').primaryKey(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leadTrackingState.leadId),
    kind: text('kind').$type<OutcomeObservationKind>().notNull(),
    previous: jsonb('previous').$type<LeadOutcomeSnapshot>(),
    current: jsonb('current').$type<LeadOutcomeSnapshot>().notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    triggerEventId: text('trigger_event_id'),
    triggerEventAt: timestamp('trigger_event_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }),
  },
  (table) => [
    index('lead_tracking_history_lead_idx').on(table.leadId, table.id),
    check(
      'lead_tracking_history_kind',
      sql`${table.kind} IN ('baseline', 'stage', 'status', 'value', 'details')`,
    ),
    uniqueIndex('lead_tracking_history_baseline_unique')
      .on(table.leadId)
      .where(sql`${table.kind} = 'baseline'`),
    check(
      'lead_tracking_history_previous_check',
      sql`(${table.kind} = 'baseline') = (${table.previous} IS NULL)`,
    ),
    check(
      'lead_tracking_history_current_check',
      outcomeSnapshotCheck(table.current),
    ),
    check(
      'lead_tracking_history_previous_snapshot_check',
      sql`${table.previous} IS NULL OR (${outcomeSnapshotCheck(table.previous)})`,
    ),
  ],
)

export const leadTrackingInbox = pgTable(
  'lead_tracking_inbox',
  {
    key: text('key').primaryKey(),
    leadId: integer('lead_id').notNull(),
    eventId: text('event_id'),
    eventAt: timestamp('event_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    attempts: integer('attempts').default(0).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    leaseToken: text('lease_token'),
  },
  (table) => [
    index('lead_tracking_inbox_retry_idx').on(
      table.processedAt,
      table.nextAttemptAt,
    ),
  ],
)

export const nutshellLeadSummarySnapshot = pgTable(
  'nutshell_lead_summary_snapshot',
  {
    id: integer('id').primaryKey().default(1),
    currency: varchar('currency', { length: 3 }).default('USD'),
    syncedAt: timestamp('synced_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    totalLeads: integer('total_leads').default(0).notNull(),
    wonCount: integer('won_count').default(0).notNull(),
    openCount: integer('open_count').default(0).notNull(),
    lostCount: integer('lost_count').default(0).notNull(),
    totalWonValue: numeric('total_won_value', { precision: 14, scale: 2 })
      .default('0')
      .notNull(),
  },
)

export const leadNotifications = pgTable(
  'lead_notifications',
  {
    id: varchar('id', { length: 80 }).primaryKey(),
    recipientId: varchar('recipient_id', { length: 21 }).references(
      () => user.id,
    ),
    assigneeId: varchar('assignee_id', { length: 80 }).notNull(),
    assigneeEmail: text('assignee_email').notNull(),
    assignmentEventId: varchar('assignment_event_id', { length: 80 }).notNull(),
    desktopEligible: boolean('desktop_eligible').default(true).notNull(),
    companyName: text('company_name').notNull(),
    leadUrl: text('lead_url').notNull(),
    leadCreatedAt: timestamp('lead_created_at', {
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
  },
  (table) => ({
    recipientIndex: index('lead_notifications_recipient_idx').on(
      table.recipientId,
      table.clearedAt,
      table.leadCreatedAt,
    ),
  }),
)

export const nutshellWebhookInbox = pgTable(
  'nutshell_webhook_inbox',
  {
    id: serial('id').primaryKey(),
    eventId: varchar('event_id', { length: 80 }).notNull(),
    leadId: varchar('lead_id', { length: 80 }).notNull(),
    origin: varchar('origin', { length: 20 }).default('webhook').notNull(),
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    attempts: integer('attempts').default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastReason: varchar('last_reason', { length: 80 }),
  },
  (table) => ({
    eventLeadUnique: unique('nutshell_webhook_inbox_event_lead_unique').on(
      table.eventId,
      table.leadId,
    ),
    retryIndex: index('nutshell_webhook_inbox_retry_idx').on(
      table.status,
      table.nextAttemptAt,
    ),
  }),
)

export const leadDiscoveryState = pgTable(
  'lead_discovery_state',
  {
    id: integer('id').primaryKey().default(1),
    cutoff: timestamp('cutoff', { withTimezone: true }).notNull(),
    upperBound: timestamp('upper_bound', { withTimezone: true }).notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    page: integer('page').default(0).notNull(),
    sweep: integer('sweep').default(0).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    leaseToken: text('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    apiCooldownUntil: timestamp('api_cooldown_until', { withTimezone: true }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    failures: integer('failures').default(0).notNull(),
    lastReason: text('last_reason'),
  },
  (table) => [check('lead_discovery_singleton', sql`${table.id} = 1`)],
)

export const appMetrics = pgTable('app_metrics', {
  id: integer('id').primaryKey().default(1),
  mainCallsTotal: integer('main_calls_total').notNull().default(0),
})

export type AppMetrics = InferSelectModel<typeof appMetrics>

export const artWizardSettings = pgTable('art_wizard_settings', {
  id: integer('id').primaryKey().default(1),
  systemPrompt: text('system_prompt').notNull(),
  imageSettings: jsonb('image_settings'),
  imagePrompts: jsonb('image_prompts').$type<ImagePrompts>(),
})

export const rateLimitBuckets = pgTable(
  'rate_limit_buckets',
  {
    key: varchar('key', { length: 160 }).primaryKey(),
    count: integer('count').notNull(),
    resetAt: timestamp('reset_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    resetAtIndex: index('rate_limit_buckets_reset_at_idx').on(table.resetAt),
  }),
)

export interface StoredIssueDiagnosis {
  severity: 'low' | 'medium' | 'high' | 'critical'
  summary: string
  evidence: Array<{
    source: 'report' | 'twilio' | 'vercel'
    detail: string
  }>
  missingData: string[]
  needsAmpEscalation: boolean
  escalationReason: string | null
  twilioCallInfoRequested: boolean
  twilioCallContext: {
    phoneNumbers: string[]
    emailAddresses: string[]
    calls: Array<{
      callSid: string
      parentCallSid: string | null
      startedAt: string
      endedAt: string | null
      from: string
      to: string
      status: string
      durationSeconds: number
      direction: string
    }>
  } | null
}

export const reportedIssues = pgTable(
  'reported_issues',
  {
    reportId: varchar('report_id', { length: 12 }).primaryKey().notNull(),
    reporterId: varchar('reporter_id', { length: 21 }).references(
      () => user.id,
      { onDelete: 'set null' },
    ),
    reporterEmail: varchar('reporter_email', { length: 64 }).notNull(),
    title: varchar('title', { length: 120 }).notNull(),
    description: text('description').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    lookbackMinutes: integer('lookback_minutes').notNull(),
    diagnosis: jsonb('diagnosis').$type<StoredIssueDiagnosis>().notNull(),
    unavailableSources: jsonb('unavailable_sources')
      .$type<string[]>()
      .notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedById: varchar('resolved_by_id', { length: 21 }).references(
      () => user.id,
      { onDelete: 'set null' },
    ),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    createdAtIndex: index('reported_issues_created_at_idx').on(table.createdAt),
    resolvedAtIndex: index('reported_issues_resolved_at_idx').on(
      table.resolvedAt,
    ),
  }),
)

export type ReportedIssue = InferSelectModel<typeof reportedIssues>

export const callAssessments = pgTable(
  'call_assessments',
  {
    callSid: varchar('call_sid', { length: 34 }).primaryKey(),
    userId: varchar('user_id', { length: 21 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    transcript: jsonb('transcript').notNull(),
    rubricVersion: text('rubric_version').notNull(),
    model: text('model').notNull(),
    status: text('status').notNull().default('pending'),
    assessment: jsonb('assessment'),
    reason: text('reason'),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: text('lease_token'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    assessedAt: timestamp('assessed_at', { withTimezone: true }),
  },
  (table) => [
    index('call_assessments_user_date_idx').on(table.userId, table.startedAt),
    index('call_assessments_queue_idx').on(table.status, table.nextAttemptAt),
    check(
      'call_assessments_status_check',
      sql`${table.status} IN ('pending', 'processing', 'completed', 'failed', 'not_assessable')`,
    ),
  ],
)

export {
  leadRecords,
  leadCaptureRuns,
  leadDocuments,
  leadDocumentAttachments,
  leadNoteVersions,
  leadEmailVersions,
} from './attachment-schema'
