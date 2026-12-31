ALTER TABLE "call_transcription_sessions" ADD COLUMN "delivery_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD COLUMN "delivery_result" jsonb;--> statement-breakpoint
UPDATE "call_transcription_sessions" SET "expires_at" = NULL WHERE "encrypted_submission" IS NOT NULL;
