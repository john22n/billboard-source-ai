CREATE TABLE "lead_market_inquiries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lead_id" integer NOT NULL,
	"location_id" integer,
	"inquiry" jsonb NOT NULL,
	CONSTRAINT "lead_market_inquiries_id_check" CHECK ((("lead_market_inquiries"."inquiry"->>'id')::uuid = "lead_market_inquiries"."id") IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "lead_tracking_history" DROP CONSTRAINT "lead_tracking_history_kind";--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD COLUMN "intake" jsonb;--> statement-breakpoint
ALTER TABLE "lead_market_inquiries" ADD CONSTRAINT "lead_market_inquiries_lead_id_nutshell_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."nutshell_leads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_market_inquiries" ADD CONSTRAINT "lead_market_inquiries_location_id_billboard_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."billboard_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_market_inquiries_lead_idx" ON "lead_market_inquiries" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "lead_market_inquiries_location_idx" ON "lead_market_inquiries" USING btree ("location_id");--> statement-breakpoint
ALTER TABLE "lead_tracking_history" ADD CONSTRAINT "lead_tracking_history_kind" CHECK ("lead_tracking_history"."kind" IN ('baseline', 'stage', 'status', 'value'));--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD CONSTRAINT "nutshell_leads_intake_check" CHECK ("nutshell_leads"."intake" IS NULL OR ("nutshell_leads"."platform_created_at" IS NOT NULL AND "nutshell_leads"."intake" @> '{"version":1}'::jsonb));