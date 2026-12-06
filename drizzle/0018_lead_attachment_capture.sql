CREATE TABLE "lead_capture_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"scope" jsonb NOT NULL,
	"manifest" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"pages_retrieved" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "lead_capture_runs_id_lead_unique" UNIQUE("id","lead_id"),
	CONSTRAINT "lead_capture_runs_state_check" CHECK ("lead_capture_runs"."state" in ('running', 'completed', 'partial', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "lead_document_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"capture_run_id" uuid NOT NULL,
	"document_id" uuid,
	"email_id" text NOT NULL,
	"file_id" text NOT NULL,
	"version_hash" text NOT NULL,
	"source_revision" text,
	"filename" text NOT NULL,
	"media_type" text NOT NULL,
	"state" text NOT NULL,
	"source_created_at" timestamp with time zone,
	"source_modified_at" timestamp with time zone,
	"source_deleted_at" timestamp with time zone,
	"occurred_at" timestamp with time zone,
	"first_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_document_attachments_version_unique" UNIQUE("lead_id","email_id","file_id","version_hash"),
	CONSTRAINT "lead_document_attachments_state_check" CHECK ("lead_document_attachments"."state" in ('captured', 'unsupported', 'unavailable', 'inaccessible', 'truncated', 'quarantined')),
	CONSTRAINT "lead_document_attachments_document_check" CHECK (("lead_document_attachments"."state" = 'captured') = ("lead_document_attachments"."document_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "lead_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"byte_length" integer NOT NULL,
	"media_type" text DEFAULT 'application/pdf' NOT NULL,
	"encrypted_bytes" text NOT NULL,
	"first_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_documents_lead_hash_unique" UNIQUE("lead_id","sha256"),
	CONSTRAINT "lead_documents_id_lead_unique" UNIQUE("id","lead_id"),
	CONSTRAINT "lead_documents_size_check" CHECK ("lead_documents"."byte_length" > 0 and "lead_documents"."byte_length" <= 10485760),
	CONSTRAINT "lead_documents_hash_check" CHECK ("lead_documents"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "lead_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"nutshell_lead_id" integer,
	"provider" text DEFAULT 'nutshell' NOT NULL,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_records_nutshell_lead_id_unique" UNIQUE("nutshell_lead_id")
);
--> statement-breakpoint
ALTER TABLE "lead_capture_runs" ADD CONSTRAINT "lead_capture_runs_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_document_attachments" ADD CONSTRAINT "lead_document_attachments_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_document_attachments" ADD CONSTRAINT "lead_document_attachments_document_id_lead_id_lead_documents_id_lead_id_fk" FOREIGN KEY ("document_id","lead_id") REFERENCES "public"."lead_documents"("id","lead_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_document_attachments" ADD CONSTRAINT "lead_document_attachments_capture_run_id_lead_id_lead_capture_runs_id_lead_id_fk" FOREIGN KEY ("capture_run_id","lead_id") REFERENCES "public"."lead_capture_runs"("id","lead_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_documents" ADD CONSTRAINT "lead_documents_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;