ALTER TABLE "call_transcription_sessions" ADD COLUMN "nutshell_lead_id" integer;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "encrypted_submission" text;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "delivery_state" text;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "delivery_version" integer;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "delivery_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD CONSTRAINT "call_transcription_sessions_nutshell_lead_id_nutshell_leads_nutshell_lead_id_fk" FOREIGN KEY ("nutshell_lead_id") REFERENCES "public"."nutshell_leads"("nutshell_lead_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_transcription_delivery" ON "call_transcription_sessions" USING btree ("delivery_state","delivery_updated_at");--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD CONSTRAINT "call_transcription_sessions_nutshell_lead_id_unique" UNIQUE("nutshell_lead_id");--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD CONSTRAINT "call_transcription_delivery_state" CHECK ("call_transcription_sessions"."delivery_state" IN ('creating','pending','attempting','verified','unresolved'));