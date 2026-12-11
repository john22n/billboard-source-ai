import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  jsonb,
  unique,
  foreignKey,
  check,
} from 'drizzle-orm/pg-core'

export type AttachmentCaptureState =
  | 'captured'
  | 'unsupported'
  | 'unavailable'
  | 'inaccessible'
  | 'truncated'
  | 'quarantined'

// Separate from the legacy reporting cache and the integer-keyed outcome history.
export const leadRecords = pgTable('lead_records', {
  id: uuid('id').defaultRandom().primaryKey(),
  nutshellLeadId: integer('nutshell_lead_id').unique(),
  provider: text('provider').notNull().default('nutshell'),
  accountId: text('account_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
})

export const leadCaptureRuns = pgTable(
  'lead_capture_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    scope: jsonb('scope').notNull(),
    manifest: jsonb('manifest').notNull().default([]),
    state: text('state').notNull().default('running'),
    pagesRetrieved: integer('pages_retrieved').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    unique('lead_capture_runs_id_lead_unique').on(t.id, t.leadId),
    check(
      'lead_capture_runs_state_check',
      sql`${t.state} in ('running', 'completed', 'partial', 'failed')`,
    ),
    check('lead_capture_runs_pages_check', sql`${t.pagesRetrieved} >= 0`),
    check(
      'lead_capture_runs_lifecycle_check',
      sql`(${t.state} = 'running') = (${t.endedAt} IS NULL) AND (${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt})`,
    ),
  ],
)

export const leadDocuments = pgTable(
  'lead_documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    sha256: text('sha256').notNull(),
    byteLength: integer('byte_length').notNull(),
    mediaType: text('media_type').notNull().default('application/pdf'),
    // Local private storage: AES-256-GCM envelope, never plaintext or public URLs.
    encryptedBytes: text('encrypted_bytes').notNull(),
    firstObservedAt: timestamp('first_observed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('lead_documents_lead_hash_unique').on(t.leadId, t.sha256),
    unique('lead_documents_id_lead_unique').on(t.id, t.leadId),
    check(
      'lead_documents_size_check',
      sql`${t.byteLength} > 0 and ${t.byteLength} <= 10485760`,
    ),
    check('lead_documents_hash_check', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
)

export const leadDocumentAttachments = pgTable(
  'lead_document_attachments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    captureRunId: uuid('capture_run_id').notNull(),
    documentId: uuid('document_id'),
    emailId: text('email_id').notNull(),
    fileId: text('file_id').notNull(),
    versionHash: text('version_hash').notNull(),
    sourceRevision: text('source_revision'),
    filename: text('filename').notNull(),
    mediaType: text('media_type').notNull(),
    state: text('state').$type<AttachmentCaptureState>().notNull(),
    sourceCreatedAt: timestamp('source_created_at', { withTimezone: true }),
    sourceModifiedAt: timestamp('source_modified_at', { withTimezone: true }),
    sourceDeletedAt: timestamp('source_deleted_at', { withTimezone: true }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    firstObservedAt: timestamp('first_observed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('lead_document_attachments_version_unique').on(
      t.leadId,
      t.emailId,
      t.fileId,
      t.versionHash,
    ),
    foreignKey({
      columns: [t.documentId, t.leadId],
      foreignColumns: [leadDocuments.id, leadDocuments.leadId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.captureRunId, t.leadId],
      foreignColumns: [leadCaptureRuns.id, leadCaptureRuns.leadId],
    }).onDelete('cascade'),
    check(
      'lead_document_attachments_state_check',
      sql`${t.state} in ('captured', 'unsupported', 'unavailable', 'inaccessible', 'truncated', 'quarantined')`,
    ),
    check(
      'lead_document_attachments_document_check',
      sql`(${t.state} = 'captured') = (${t.documentId} is not null)`,
    ),
  ],
)

// Original notes can contain a transcript, a summary, or both. Never overwrite
// their text with extracted dialogue or infer authorship from the note's owner.
// Derived revisions hold no duplicate original body; passages and interpretations
// are sensitive and live inside the authenticated encryption envelope.
export const leadAnalysisRevisions = pgTable(
  'lead_analysis_revisions',
  {
    id: uuid('id').primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    factId: uuid('fact_id').notNull(),
    revision: integer('revision').notNull(),
    encryptedContent: text('encrypted_content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('lead_analysis_fact_revision_unique').on(t.factId, t.revision),
    check('lead_analysis_revision_positive', sql`${t.revision} > 0`),
  ],
)

export const leadNoteVersions = pgTable(
  'lead_note_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    captureRunId: uuid('capture_run_id').notNull(),
    noteId: integer('note_id').notNull(),
    sourceRevision: text('source_revision'),
    versionHash: text('version_hash').notNull(),
    contentHash: text('content_hash').notNull(),
    contentKind: text('content_kind').notNull().default('unknown'),
    encryptedContent: text('encrypted_content').notNull(),
    sourceAuthorId: integer('source_author_id'),
    sourceOriginId: integer('source_origin_id'),
    sourceCreatedAt: timestamp('source_created_at', { withTimezone: true }),
    sourceModifiedAt: timestamp('source_modified_at', { withTimezone: true }),
    sourceLoggedAt: timestamp('source_logged_at', { withTimezone: true }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    firstObservedAt: timestamp('first_observed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('lead_note_versions_source_unique').on(
      t.leadId,
      t.noteId,
      t.versionHash,
    ),
    foreignKey({
      columns: [t.captureRunId, t.leadId],
      foreignColumns: [leadCaptureRuns.id, leadCaptureRuns.leadId],
    }).onDelete('cascade'),
    check(
      'lead_note_versions_kind_check',
      sql`${t.contentKind} in ('unknown', 'note', 'summary', 'contains_transcript')`,
    ),
    check(
      'lead_note_versions_hash_check',
      sql`${t.contentHash} ~ '^[0-9a-f]{64}$' and ${t.versionHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
)

export const leadEmailVersions = pgTable(
  'lead_email_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leadRecords.id, { onDelete: 'cascade' }),
    captureRunId: uuid('capture_run_id').notNull(),
    emailId: text('email_id').notNull(),
    sourceRevision: text('source_revision'),
    contentHash: text('content_hash').notNull(),
    versionHash: text('version_hash').notNull(),
    contentState: text('content_state').notNull(),
    encryptedContent: text('encrypted_content').notNull(),
    sourceCreatedAt: timestamp('source_created_at', { withTimezone: true }),
    sourceModifiedAt: timestamp('source_modified_at', { withTimezone: true }),
    sourceSentAt: timestamp('source_sent_at', { withTimezone: true }),
    sourceDeletedAt: timestamp('source_deleted_at', { withTimezone: true }),
    firstObservedAt: timestamp('first_observed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('lead_email_versions_source_unique').on(
      t.leadId,
      t.emailId,
      t.versionHash,
    ),
    foreignKey({
      columns: [t.captureRunId, t.leadId],
      foreignColumns: [leadCaptureRuns.id, leadCaptureRuns.leadId],
    }).onDelete('cascade'),
    check(
      'lead_email_versions_state_check',
      sql`${t.contentState} in ('captured', 'missing')`,
    ),
    check(
      'lead_email_versions_hash_check',
      sql`${t.contentHash} ~ '^[0-9a-f]{64}$' and ${t.versionHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
)
