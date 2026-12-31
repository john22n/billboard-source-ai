CREATE TABLE "call_transcription_versions" (
	"session_id" text NOT NULL,
	"version" integer NOT NULL,
	"finalized_at" timestamp with time zone DEFAULT now() NOT NULL,
	"encrypted_evidence" text NOT NULL,
	"capture_gaps" jsonb NOT NULL,
	CONSTRAINT "call_transcription_versions_session_id_version_pk" PRIMARY KEY("session_id","version")
);
--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "disconnected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "recovery_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "finalization_claim" uuid;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "completed_version" integer;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "encrypted_provider" text;--> statement-breakpoint
ALTER TABLE "call_transcription_versions" ADD CONSTRAINT "call_transcription_versions_session_id_call_transcription_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."call_transcription_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_transcription_due" ON "call_transcription_sessions" USING btree ("next_attempt_at");