CREATE TABLE "lead_analysis_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lead_id" uuid NOT NULL,
	"fact_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"encrypted_content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_analysis_fact_revision_unique" UNIQUE("fact_id","revision"),
	CONSTRAINT "lead_analysis_revision_positive" CHECK ("lead_analysis_revisions"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "lead_analysis_revisions" ADD CONSTRAINT "lead_analysis_revisions_lead_id_lead_records_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead_records"("id") ON DELETE cascade ON UPDATE no action;