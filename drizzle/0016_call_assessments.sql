CREATE TABLE "call_assessments" (
	"call_sid" varchar(34) PRIMARY KEY NOT NULL,
	"user_id" varchar(21) NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"transcript" jsonb NOT NULL,
	"rubric_version" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"assessment" jsonb,
	"reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"assessed_at" timestamp with time zone,
	CONSTRAINT "call_assessments_status_check" CHECK ("call_assessments"."status" IN ('pending', 'processing', 'completed', 'failed', 'not_assessable'))
);
--> statement-breakpoint
ALTER TABLE "call_assessments" ADD CONSTRAINT "call_assessments_user_id_User_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."User"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_assessments_user_date_idx" ON "call_assessments" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "call_assessments_queue_idx" ON "call_assessments" USING btree ("status","next_attempt_at");