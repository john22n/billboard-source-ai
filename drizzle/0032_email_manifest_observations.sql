CREATE VIEW "public"."email_manifest_observations" AS (
  SELECT l.account_id, l.nutshell_lead_id AS lead_id, l.id AS record_id,
         r.id AS run_id, r.started_at, r.ended_at, email_id,
         item->>'state' AS state, item->>'emailVersionId' AS version_id, item
  FROM lead_records l JOIN lead_capture_runs r ON r.lead_id = l.id
  CROSS JOIN LATERAL (
    SELECT item->>'emailId' AS email_id, item
    FROM jsonb_array_elements(r.manifest) item WHERE item ? 'emailId'
    UNION ALL
    SELECT source->>'emailId', NULL::jsonb
    FROM jsonb_array_elements(r.scope) source
    WHERE (r.ended_at IS NULL OR r.state = 'failed') AND source ? 'emailId'
      AND NOT r.manifest @> jsonb_build_array(jsonb_build_object('emailId', source->>'emailId'))
  ) attempts
);
