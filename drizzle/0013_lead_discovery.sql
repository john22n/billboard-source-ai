CREATE TABLE "lead_discovery_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"cutoff" timestamp with time zone NOT NULL,
	"upper_bound" timestamp with time zone NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"page" integer DEFAULT 0 NOT NULL,
	"sweep" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_reason" text,
	CONSTRAINT "lead_discovery_singleton" CHECK ("lead_discovery_state"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "lead_notifications" ADD COLUMN "desktop_eligible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "nutshell_webhook_inbox" ADD COLUMN "origin" varchar(20) DEFAULT 'webhook' NOT NULL;