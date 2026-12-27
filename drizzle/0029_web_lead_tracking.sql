CREATE TABLE "web_leads" (
	"lead_id" integer PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"enrolled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_id" varchar(80) NOT NULL,
	"source_ids" integer[] NOT NULL,
	"initial_assignee" varchar(80) NOT NULL,
	"assignment_event_id" varchar(80) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lead_tracking_history" DROP CONSTRAINT "lead_tracking_history_kind";--> statement-breakpoint
ALTER TABLE "lead_tracking_history" ADD CONSTRAINT "lead_tracking_history_kind" CHECK ("lead_tracking_history"."kind" IN ('baseline', 'stage', 'status', 'value', 'details'));--> statement-breakpoint
CREATE VIEW "public"."tracking_candidates" AS (
  SELECT nutshell_lead_id AS lead_id, platform_created_at AS created_at, 'call' AS channel
  FROM nutshell_leads WHERE platform_created_at IS NOT NULL
  UNION ALL
  SELECT w.lead_id, w.created_at, 'web' AS channel FROM web_leads w
  WHERE NOT EXISTS (SELECT FROM nutshell_leads l WHERE l.nutshell_lead_id = w.lead_id AND l.platform_created_at IS NOT NULL)
);