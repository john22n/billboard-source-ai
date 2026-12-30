CREATE TABLE "call_transcription_events" (
	"session_id" text NOT NULL,
	"account_sid" text NOT NULL,
	"transcription_sid" text NOT NULL,
	"sequence_id" integer NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"speech_at" timestamp with time zone,
	"track" text,
	"encrypted_text" text,
	CONSTRAINT "call_transcription_events_account_sid_transcription_sid_sequence_id_pk" PRIMARY KEY("account_sid","transcription_sid","sequence_id")
);
--> statement-breakpoint
CREATE TABLE "call_transcription_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"account_sid" text NOT NULL,
	"parent_call_sid" text NOT NULL,
	"leg_sid" text NOT NULL,
	"task_sid" text NOT NULL,
	"worker_sid" text NOT NULL,
	"owner_id" varchar(21) NOT NULL,
	"inbound_speaker" text NOT NULL,
	"transcription_sid" text,
	"start_failed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '7 days',
	CONSTRAINT "call_transcription_sessions_parent_call_sid_unique" UNIQUE("parent_call_sid"),
	CONSTRAINT "call_transcription_sessions_leg_sid_unique" UNIQUE("leg_sid"),
	CONSTRAINT "call_transcription_sessions_transcription_sid_unique" UNIQUE("transcription_sid"),
	CONSTRAINT "call_transcription_speaker" CHECK ("call_transcription_sessions"."inbound_speaker" IN ('agent','caller'))
);
--> statement-breakpoint
ALTER TABLE "call_transcription_events" ADD CONSTRAINT "call_transcription_events_session_id_call_transcription_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."call_transcription_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_transcription_sessions" ADD CONSTRAINT "call_transcription_sessions_owner_id_User_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."User"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_transcription_session_events" ON "call_transcription_events" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "call_transcription_expiry" ON "call_transcription_sessions" USING btree ("expires_at");