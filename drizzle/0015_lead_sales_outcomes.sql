ALTER TABLE "nutshell_leads" ADD COLUMN "stage_name" text;--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD COLUMN "sale_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD COLUMN "call_transcript" text;