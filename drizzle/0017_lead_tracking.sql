CREATE TABLE "lead_tracking_state" (
  "lead_id" integer PRIMARY KEY NOT NULL,
  "version" text NOT NULL,
  "snapshot" jsonb NOT NULL,
  "synced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "lead_tracking_state_sync_idx" ON "lead_tracking_state" USING btree ("synced_at");
--> statement-breakpoint
CREATE TABLE "lead_tracking_history" (
  "id" serial PRIMARY KEY NOT NULL,
  "lead_id" integer NOT NULL CONSTRAINT "lead_tracking_history_lead_id_lead_tracking_state_lead_id_fk" REFERENCES "lead_tracking_state"("lead_id"),
  "kind" text NOT NULL,
  "previous" jsonb,
  "current" jsonb NOT NULL,
  "occurred_at" timestamp with time zone,
  "observed_at" timestamp with time zone NOT NULL,
  "trigger_event_id" text,
  "trigger_event_at" timestamp with time zone,
  "received_at" timestamp with time zone,
  CONSTRAINT "lead_tracking_history_kind" CHECK ("lead_tracking_history"."kind" IN ('baseline', 'stage', 'status'))
);
--> statement-breakpoint
CREATE INDEX "lead_tracking_history_lead_idx" ON "lead_tracking_history" USING btree ("lead_id", "id");
--> statement-breakpoint
CREATE TABLE "lead_tracking_inbox" (
  "key" text PRIMARY KEY NOT NULL,
  "lead_id" integer NOT NULL,
  "event_id" text,
  "event_at" timestamp with time zone,
  "received_at" timestamp with time zone DEFAULT now() NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "processed_at" timestamp with time zone,
  "lease_token" text
);
--> statement-breakpoint
CREATE INDEX "lead_tracking_inbox_retry_idx" ON "lead_tracking_inbox" USING btree ("processed_at", "next_attempt_at");
