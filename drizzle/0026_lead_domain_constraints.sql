CREATE UNIQUE INDEX "lead_tracking_history_baseline_unique" ON "lead_tracking_history" USING btree ("lead_id") WHERE "lead_tracking_history"."kind" = 'baseline';--> statement-breakpoint
ALTER TABLE "lead_capture_runs" ADD CONSTRAINT "lead_capture_runs_pages_check" CHECK ("lead_capture_runs"."pages_retrieved" >= 0);--> statement-breakpoint
ALTER TABLE "lead_capture_runs" ADD CONSTRAINT "lead_capture_runs_lifecycle_check" CHECK (("lead_capture_runs"."state" = 'running') = ("lead_capture_runs"."ended_at" IS NULL) AND ("lead_capture_runs"."ended_at" IS NULL OR "lead_capture_runs"."ended_at" >= "lead_capture_runs"."started_at"));--> statement-breakpoint
ALTER TABLE "lead_tracking_history" ADD CONSTRAINT "lead_tracking_history_previous_check" CHECK (("lead_tracking_history"."kind" = 'baseline') = ("lead_tracking_history"."previous" IS NULL));--> statement-breakpoint
ALTER TABLE "lead_tracking_history" ADD CONSTRAINT "lead_tracking_history_current_check" CHECK ((
    jsonb_typeof("lead_tracking_history"."current") = 'object'
    AND "lead_tracking_history"."current" ?& ARRAY['rev','description','stageId','stageName','pipelineId','pipelineName','status','isComplete','completePipelineId','completeStageId','assigneeId','assigneeEmail','value','currency','sourceIds','createdAt','closedAt']
    AND jsonb_typeof("lead_tracking_history"."current"->'rev') = 'string' AND length("lead_tracking_history"."current"->>'rev') > 0
    AND jsonb_typeof("lead_tracking_history"."current"->'status') = 'string'
    AND "lead_tracking_history"."current"->>'status' IN ('open','pending','won','lost','cancelled')
    AND jsonb_typeof("lead_tracking_history"."current"->'description') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."current"->'stageName') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."current"->'pipelineName') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."current"->'assigneeEmail') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."current"->'createdAt') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."current"->'closedAt') IN ('string','null')
    AND ("lead_tracking_history"."current"->'stageId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_history"."current"->'stageId') = 'number' AND ("lead_tracking_history"."current"->'stageId')::text ~ '^[1-9][0-9]*$')) AND ("lead_tracking_history"."current"->'pipelineId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_history"."current"->'pipelineId') = 'number' AND ("lead_tracking_history"."current"->'pipelineId')::text ~ '^[1-9][0-9]*$'))
    AND (jsonb_typeof("lead_tracking_history"."current"->'completePipelineId') = 'number' AND ("lead_tracking_history"."current"->'completePipelineId')::text ~ '^[1-9][0-9]*$') AND (jsonb_typeof("lead_tracking_history"."current"->'completeStageId') = 'number' AND ("lead_tracking_history"."current"->'completeStageId')::text ~ '^[1-9][0-9]*$')
    AND jsonb_typeof("lead_tracking_history"."current"->'isComplete') = 'boolean'
    AND ("lead_tracking_history"."current"->'isComplete' = 'true'::jsonb) =
      ("lead_tracking_history"."current"->'pipelineId' = "lead_tracking_history"."current"->'completePipelineId' AND "lead_tracking_history"."current"->'stageId' = "lead_tracking_history"."current"->'completeStageId')
    AND ("lead_tracking_history"."current"->'assigneeId' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."current"->'assigneeId') = 'string' AND "lead_tracking_history"."current"->>'assigneeId' ~ '^(Users|Teams):[1-9][0-9]*$'))
    AND ("lead_tracking_history"."current"->'value' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."current"->'value') = 'string' AND "lead_tracking_history"."current"->>'value' ~ '^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$'))
    AND ("lead_tracking_history"."current"->'currency' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."current"->'currency') = 'string' AND length("lead_tracking_history"."current"->>'currency') = 3))
    AND jsonb_typeof("lead_tracking_history"."current"->'sourceIds') = 'array'
    AND NOT jsonb_path_exists("lead_tracking_history"."current", 'strict $.sourceIds[*] ? (@.type() != "number" || @ <= 0 || @ != @.floor())', '{}', true)
  ) IS TRUE);--> statement-breakpoint
ALTER TABLE "lead_tracking_history" ADD CONSTRAINT "lead_tracking_history_previous_snapshot_check" CHECK ("lead_tracking_history"."previous" IS NULL OR ((
    jsonb_typeof("lead_tracking_history"."previous") = 'object'
    AND "lead_tracking_history"."previous" ?& ARRAY['rev','description','stageId','stageName','pipelineId','pipelineName','status','isComplete','completePipelineId','completeStageId','assigneeId','assigneeEmail','value','currency','sourceIds','createdAt','closedAt']
    AND jsonb_typeof("lead_tracking_history"."previous"->'rev') = 'string' AND length("lead_tracking_history"."previous"->>'rev') > 0
    AND jsonb_typeof("lead_tracking_history"."previous"->'status') = 'string'
    AND "lead_tracking_history"."previous"->>'status' IN ('open','pending','won','lost','cancelled')
    AND jsonb_typeof("lead_tracking_history"."previous"->'description') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."previous"->'stageName') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."previous"->'pipelineName') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."previous"->'assigneeEmail') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."previous"->'createdAt') IN ('string','null') AND jsonb_typeof("lead_tracking_history"."previous"->'closedAt') IN ('string','null')
    AND ("lead_tracking_history"."previous"->'stageId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_history"."previous"->'stageId') = 'number' AND ("lead_tracking_history"."previous"->'stageId')::text ~ '^[1-9][0-9]*$')) AND ("lead_tracking_history"."previous"->'pipelineId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_history"."previous"->'pipelineId') = 'number' AND ("lead_tracking_history"."previous"->'pipelineId')::text ~ '^[1-9][0-9]*$'))
    AND (jsonb_typeof("lead_tracking_history"."previous"->'completePipelineId') = 'number' AND ("lead_tracking_history"."previous"->'completePipelineId')::text ~ '^[1-9][0-9]*$') AND (jsonb_typeof("lead_tracking_history"."previous"->'completeStageId') = 'number' AND ("lead_tracking_history"."previous"->'completeStageId')::text ~ '^[1-9][0-9]*$')
    AND jsonb_typeof("lead_tracking_history"."previous"->'isComplete') = 'boolean'
    AND ("lead_tracking_history"."previous"->'isComplete' = 'true'::jsonb) =
      ("lead_tracking_history"."previous"->'pipelineId' = "lead_tracking_history"."previous"->'completePipelineId' AND "lead_tracking_history"."previous"->'stageId' = "lead_tracking_history"."previous"->'completeStageId')
    AND ("lead_tracking_history"."previous"->'assigneeId' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."previous"->'assigneeId') = 'string' AND "lead_tracking_history"."previous"->>'assigneeId' ~ '^(Users|Teams):[1-9][0-9]*$'))
    AND ("lead_tracking_history"."previous"->'value' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."previous"->'value') = 'string' AND "lead_tracking_history"."previous"->>'value' ~ '^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$'))
    AND ("lead_tracking_history"."previous"->'currency' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_history"."previous"->'currency') = 'string' AND length("lead_tracking_history"."previous"->>'currency') = 3))
    AND jsonb_typeof("lead_tracking_history"."previous"->'sourceIds') = 'array'
    AND NOT jsonb_path_exists("lead_tracking_history"."previous", 'strict $.sourceIds[*] ? (@.type() != "number" || @ <= 0 || @ != @.floor())', '{}', true)
  ) IS TRUE));--> statement-breakpoint
ALTER TABLE "lead_tracking_state" ADD CONSTRAINT "lead_tracking_state_snapshot_check" CHECK ((
    jsonb_typeof("lead_tracking_state"."snapshot") = 'object'
    AND "lead_tracking_state"."snapshot" ?& ARRAY['rev','description','stageId','stageName','pipelineId','pipelineName','status','isComplete','completePipelineId','completeStageId','assigneeId','assigneeEmail','value','currency','sourceIds','createdAt','closedAt']
    AND jsonb_typeof("lead_tracking_state"."snapshot"->'rev') = 'string' AND length("lead_tracking_state"."snapshot"->>'rev') > 0
    AND jsonb_typeof("lead_tracking_state"."snapshot"->'status') = 'string'
    AND "lead_tracking_state"."snapshot"->>'status' IN ('open','pending','won','lost','cancelled')
    AND jsonb_typeof("lead_tracking_state"."snapshot"->'description') IN ('string','null') AND jsonb_typeof("lead_tracking_state"."snapshot"->'stageName') IN ('string','null') AND jsonb_typeof("lead_tracking_state"."snapshot"->'pipelineName') IN ('string','null') AND jsonb_typeof("lead_tracking_state"."snapshot"->'assigneeEmail') IN ('string','null') AND jsonb_typeof("lead_tracking_state"."snapshot"->'createdAt') IN ('string','null') AND jsonb_typeof("lead_tracking_state"."snapshot"->'closedAt') IN ('string','null')
    AND ("lead_tracking_state"."snapshot"->'stageId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_state"."snapshot"->'stageId') = 'number' AND ("lead_tracking_state"."snapshot"->'stageId')::text ~ '^[1-9][0-9]*$')) AND ("lead_tracking_state"."snapshot"->'pipelineId' = 'null'::jsonb OR (jsonb_typeof("lead_tracking_state"."snapshot"->'pipelineId') = 'number' AND ("lead_tracking_state"."snapshot"->'pipelineId')::text ~ '^[1-9][0-9]*$'))
    AND (jsonb_typeof("lead_tracking_state"."snapshot"->'completePipelineId') = 'number' AND ("lead_tracking_state"."snapshot"->'completePipelineId')::text ~ '^[1-9][0-9]*$') AND (jsonb_typeof("lead_tracking_state"."snapshot"->'completeStageId') = 'number' AND ("lead_tracking_state"."snapshot"->'completeStageId')::text ~ '^[1-9][0-9]*$')
    AND jsonb_typeof("lead_tracking_state"."snapshot"->'isComplete') = 'boolean'
    AND ("lead_tracking_state"."snapshot"->'isComplete' = 'true'::jsonb) =
      ("lead_tracking_state"."snapshot"->'pipelineId' = "lead_tracking_state"."snapshot"->'completePipelineId' AND "lead_tracking_state"."snapshot"->'stageId' = "lead_tracking_state"."snapshot"->'completeStageId')
    AND ("lead_tracking_state"."snapshot"->'assigneeId' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_state"."snapshot"->'assigneeId') = 'string' AND "lead_tracking_state"."snapshot"->>'assigneeId' ~ '^(Users|Teams):[1-9][0-9]*$'))
    AND ("lead_tracking_state"."snapshot"->'value' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_state"."snapshot"->'value') = 'string' AND "lead_tracking_state"."snapshot"->>'value' ~ '^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$'))
    AND ("lead_tracking_state"."snapshot"->'currency' = 'null'::jsonb OR
      (jsonb_typeof("lead_tracking_state"."snapshot"->'currency') = 'string' AND length("lead_tracking_state"."snapshot"->>'currency') = 3))
    AND jsonb_typeof("lead_tracking_state"."snapshot"->'sourceIds') = 'array'
    AND NOT jsonb_path_exists("lead_tracking_state"."snapshot", 'strict $.sourceIds[*] ? (@.type() != "number" || @ <= 0 || @ != @.floor())', '{}', true)
  ) IS TRUE);--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD CONSTRAINT "nutshell_leads_transcript_checkpoint_check" CHECK ("nutshell_leads"."transcript_capture" IS NULL OR ((
    jsonb_typeof("nutshell_leads"."transcript_capture") = 'object'
    AND "nutshell_leads"."transcript_capture" ?& ARRAY['state','attempts','nextAttemptAt']
    AND jsonb_typeof("nutshell_leads"."transcript_capture"->'state') = 'string'
    AND "nutshell_leads"."transcript_capture"->>'state' IN ('pending','running','captured')
    AND jsonb_typeof("nutshell_leads"."transcript_capture"->'attempts') = 'number'
    AND ("nutshell_leads"."transcript_capture"->'attempts')::text ~ '^(0|[1-9][0-9]*)$'
    AND jsonb_typeof("nutshell_leads"."transcript_capture"->'nextAttemptAt') = 'string'
    AND "nutshell_leads"."transcript_capture"->>'nextAttemptAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
    AND pg_input_is_valid("nutshell_leads"."transcript_capture"->>'nextAttemptAt', 'timestamp with time zone')
  ) IS TRUE));--> statement-breakpoint
ALTER TABLE "nutshell_leads" ADD CONSTRAINT "nutshell_leads_email_checkpoint_check" CHECK ("nutshell_leads"."email_capture" IS NULL OR ((
    jsonb_typeof("nutshell_leads"."email_capture") = 'object'
    AND "nutshell_leads"."email_capture" ?& ARRAY['state','attempts','nextAttemptAt']
    AND jsonb_typeof("nutshell_leads"."email_capture"->'state') = 'string'
    AND "nutshell_leads"."email_capture"->>'state' IN ('idle','running','partial')
    AND jsonb_typeof("nutshell_leads"."email_capture"->'attempts') = 'number'
    AND ("nutshell_leads"."email_capture"->'attempts')::text ~ '^(0|[1-9][0-9]*)$'
    AND jsonb_typeof("nutshell_leads"."email_capture"->'nextAttemptAt') = 'string'
    AND "nutshell_leads"."email_capture"->>'nextAttemptAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
    AND pg_input_is_valid("nutshell_leads"."email_capture"->>'nextAttemptAt', 'timestamp with time zone')
  ) IS TRUE));