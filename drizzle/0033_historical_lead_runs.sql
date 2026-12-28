CREATE TABLE "historical_lead_runs" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"environment" text NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"last_day" text,
	"manifest" text NOT NULL,
	"receipts" text,
	"audit" jsonb NOT NULL,
	CONSTRAINT "historical_lead_account_day" UNIQUE("account_id","last_day"),
	CONSTRAINT "historical_lead_status" CHECK ("historical_lead_runs"."status" IN ('scheduled','completed','expired','paused'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "historical_lead_active_account" ON "historical_lead_runs" USING btree ("account_id") WHERE "historical_lead_runs"."status" = 'scheduled';