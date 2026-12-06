CREATE TABLE "lead_email_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"capture_run_id" uuid NOT NULL,
	"email_id" text NOT NULL,
	"source_revision" text,
	"content_hash" text NOT NULL,
	"version_hash" text NOT NULL,
	"content_state" text NOT NULL,
	"encrypted_content" text NOT NULL,
	"source_created_at" timestamp with time zone,
	"source_modified_at" timestamp with time zone,
	"source_sent_at" timestamp with time zone,
	"source_deleted_at" timestamp with time zone,
	"first_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_email_versions_source_unique" UNIQUE("lead_id","email_id","version_hash"),
	CONSTRAINT "lead_email_versions_state_check" CHECK ("lead_email_versions"."content_state" in ('captured', 'missing')),
	CONSTRAINT "lead_email_versions_hash_check" CHECK ("lead_email_versions"."content_hash" ~ '^[0-9a-f]{64}$' and "lead_email_versions"."version_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "lead_email_versions" ADD CONSTRAINT "lead_email_versions_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_email_versions" ADD CONSTRAINT "lead_email_versions_capture_run_id_lead_id_lead_capture_runs_id_lead_id_fk" FOREIGN KEY ("capture_run_id","lead_id") REFERENCES "public"."lead_capture_runs"("id","lead_id") ON DELETE cascade ON UPDATE no action;