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

CREATE FUNCTION public.email_attribution_at(cutoff timestamptz)
RETURNS TABLE (lead_id integer, record_id uuid, email_id text, version_id text, disputed boolean)
LANGUAGE sql STABLE
BEGIN ATOMIC
  WITH observations AS (
    SELECT account_id, lead_id, record_id, email_id, state, version_id, ended_at, run_id
    FROM public.email_manifest_observations WHERE ended_at <= cutoff
  ), claims AS (
    SELECT DISTINCT ON (lead_id, email_id) account_id, email_id, state
    FROM observations WHERE state IN ('association_conflict','rejected')
    ORDER BY lead_id, email_id, ended_at DESC, run_id DESC
  ), associations AS (
    SELECT DISTINCT ON (lead_id, email_id) account_id, lead_id, record_id, email_id, version_id, state
    FROM observations
    WHERE state IN ('uncertain','association_conflict','rejected') OR version_id IS NOT NULL
    ORDER BY lead_id, email_id, ended_at DESC, run_id DESC
  )
  SELECT a.lead_id, a.record_id, a.email_id, a.version_id,
         a.state IN ('uncertain','association_conflict','rejected') OR EXISTS (
           SELECT FROM claims x WHERE x.account_id = a.account_id AND x.email_id = a.email_id AND x.state = 'association_conflict'
         )
  FROM associations a;
END;
