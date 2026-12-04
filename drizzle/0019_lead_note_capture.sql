CREATE TABLE "lead_note_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"capture_run_id" uuid NOT NULL,
	"note_id" integer NOT NULL,
	"source_revision" text,
	"version_hash" text NOT NULL,
	"content_hash" text NOT NULL,
	"content_kind" text DEFAULT 'unknown' NOT NULL,
	"encrypted_content" text NOT NULL,
	"source_author_id" integer,
	"source_origin_id" integer,
	"source_created_at" timestamp with time zone,
	"source_modified_at" timestamp with time zone,
	"source_logged_at" timestamp with time zone,
	"occurred_at" timestamp with time zone,
	"first_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_note_versions_source_unique" UNIQUE("lead_id","note_id","version_hash"),
	CONSTRAINT "lead_note_versions_kind_check" CHECK ("lead_note_versions"."content_kind" in ('unknown', 'note', 'summary', 'contains_transcript')),
	CONSTRAINT "lead_note_versions_hash_check" CHECK ("lead_note_versions"."content_hash" ~ '^[0-9a-f]{64}$' and "lead_note_versions"."version_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "lead_note_versions" ADD CONSTRAINT "lead_note_versions_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_note_versions" ADD CONSTRAINT "lead_note_versions_capture_run_id_lead_id_lead_capture_runs_id_lead_id_fk" FOREIGN KEY ("capture_run_id","lead_id") REFERENCES "public"."lead_capture_runs"("id","lead_id") ON DELETE cascade ON UPDATE no action;