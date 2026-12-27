ALTER TABLE "lead_email_versions" ADD COLUMN "customer_outreach" boolean;--> statement-breakpoint
ALTER TABLE "web_leads" ADD COLUMN "email_capture" jsonb;--> statement-breakpoint
ALTER TABLE "web_leads" ADD COLUMN "email_capture_request_id" varchar(36);--> statement-breakpoint
ALTER TABLE "web_leads" ADD CONSTRAINT "web_leads_email_checkpoint_check" CHECK ("web_leads"."email_capture" IS NULL OR ((
    jsonb_typeof("web_leads"."email_capture") = 'object'
    AND "web_leads"."email_capture" ?& ARRAY['state','attempts','nextAttemptAt']
    AND jsonb_typeof("web_leads"."email_capture"->'state') = 'string'
    AND "web_leads"."email_capture"->>'state' IN ('idle','running','partial')
    AND jsonb_typeof("web_leads"."email_capture"->'attempts') = 'number'
    AND ("web_leads"."email_capture"->'attempts')::text ~ '^(0|[1-9][0-9]*)$'
    AND jsonb_typeof("web_leads"."email_capture"->'nextAttemptAt') = 'string'
    AND "web_leads"."email_capture"->>'nextAttemptAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
    AND pg_input_is_valid("web_leads"."email_capture"->>'nextAttemptAt', 'timestamp with time zone')
  ) IS TRUE));