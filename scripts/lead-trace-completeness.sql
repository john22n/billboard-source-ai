WITH cohort AS (
  SELECT t.lead_id, t.channel, t.created_at, r.id AS record_id,
         coalesce(l.email_capture, w.email_capture) AS scan,
         coalesce(l.email_capture_request_id, w.email_capture_request_id) IS NOT NULL AS queued,
         s.synced_at, s.snapshot->>'assigneeEmailIssue' AS assignee_issue,
         coalesce(s.snapshot->>'budget', l.intake->>'budget') IS NULL AS budget_missing,
         t.channel = 'call' AND NOT EXISTS (
           SELECT FROM lead_note_versions n
           WHERE n.lead_id = r.id AND n.content_kind = 'contains_transcript'
         ) AS transcript_missing
  FROM tracking_candidates t
  LEFT JOIN nutshell_leads l ON t.channel = 'call' AND l.nutshell_lead_id = t.lead_id
  LEFT JOIN web_leads w ON t.channel = 'web' AND w.lead_id = t.lead_id
  LEFT JOIN lead_tracking_state s ON s.lead_id = t.lead_id
  LEFT JOIN lead_records r ON r.nutshell_lead_id = t.lead_id
  WHERE t.created_at >= $1::timestamptz AND t.created_at < $2::timestamptz
    AND t.created_at <= now() AND (t.channel = 'call' OR w.enrolled_at <= now())
), attempts AS (
  SELECT l.account_id, l.nutshell_lead_id AS lead_id, item->>'emailId' AS email_id, item, r.started_at, r.ended_at, r.id
  FROM lead_records l JOIN lead_capture_runs r ON r.lead_id = l.id
  CROSS JOIN LATERAL jsonb_array_elements(r.manifest) item
  WHERE item ? 'emailId'
), latest_attempt AS (
  SELECT DISTINCT ON (lead_id, email_id) lead_id, email_id, item
  FROM attempts JOIN cohort USING (lead_id) ORDER BY lead_id, email_id, started_at DESC, attempts.id DESC
), claims AS (
  SELECT DISTINCT ON (lead_id, email_id) account_id, email_id, item->>'state' AS state
  FROM attempts WHERE item->>'state' IN ('association_conflict','rejected')
  ORDER BY lead_id, email_id, started_at DESC, id DESC
), association AS (
  SELECT DISTINCT ON (lead_id, email_id) lead_id, email_id, item->>'emailVersionId' AS version_id,
         item->>'state' IN ('uncertain','association_conflict','rejected') OR EXISTS (
           SELECT FROM claims x WHERE x.account_id = a.account_id AND x.email_id = a.email_id AND x.state = 'association_conflict'
         ) AS disputed
  FROM attempts a WHERE item->>'state' IN ('uncertain','association_conflict','rejected') OR (ended_at IS NOT NULL AND item ? 'emailVersionId')
  ORDER BY lead_id, email_id, started_at DESC, id DESC
), latest_email AS (
  SELECT c.lead_id, e.email_id, e.content_state,
         e.source_deleted_at IS NULL AND e.source_sent_at BETWEEN c.created_at AND now() AS in_window,
         e.communication_kind, e.pricing_signals,
         e.source_deleted_at IS NULL AND e.source_sent_at BETWEEN c.created_at AND now()
           AND e.customer_outreach IS TRUE AS contacted,
         e.source_deleted_at IS NULL AND (e.source_sent_at IS NULL OR
           (e.source_sent_at BETWEEN c.created_at AND now() AND e.customer_outreach IS NULL)) AS unclassified
  FROM cohort c JOIN association a USING (lead_id)
  JOIN lead_email_versions e ON e.lead_id = c.record_id AND e.email_id = a.email_id AND e.id::text = a.version_id
  WHERE NOT a.disputed
), evidence AS (
  SELECT lead_id, count(*) AS messages, bool_or(contacted) AS contacted,
         bool_or(in_window AND communication_kind = 'customer') AS inbound,
         bool_or(in_window AND communication_kind = 'automated_outbound') AS automated,
         bool_or(in_window AND communication_kind = 'rep' AND pricing_signals @> '{"pricing":true}') AS rep_pricing,
         bool_or(in_window AND communication_kind = 'customer' AND pricing_signals @> '{"budget":true}') AS customer_budget,
         bool_or(in_window AND pricing_signals @> '{"amount":true}') AS amount_mentioned,
         bool_or(in_window AND communication_kind IN ('rep','customer') AND pricing_signals IS NULL) AS pricing_unassessed,
         bool_or(item ? 'ignoredFileCount') AS extra_files,
         bool_or(unclassified) AS unclassified,
         bool_or(disputed) AS uncertain,
         bool_or(content_state = 'missing') AS missing_content,
         bool_or(item->>'state' IS DISTINCT FROM 'completed' OR content_state IS DISTINCT FROM 'captured') AS email_gap,
         bool_or(jsonb_array_length(item->'files') > 0) AS with_attachments,
         bool_or(item->>'state' = 'attachment_listing_failed' OR EXISTS (
           SELECT FROM jsonb_array_elements(item->'files') f WHERE f->>'state' IS DISTINCT FROM 'captured'
         )) AS attachment_gap
  FROM latest_attempt LEFT JOIN latest_email USING (lead_id, email_id)
  LEFT JOIN association USING (lead_id, email_id)
  GROUP BY lead_id
), coverage AS (
  SELECT c.*, e.messages, e.contacted, e.unclassified, e.uncertain, e.missing_content,
         e.inbound, e.automated, e.rep_pricing, e.customer_budget, e.amount_mentioned, e.pricing_unassessed, e.extra_files,
         e.with_attachments, e.attachment_gap,
         (scan @> '{"state":"idle","paginationComplete":true}' AND NOT queued
          AND scan->>'lastSyncedAt' IS NOT NULL
          AND scan->'knownEmailCount' = to_jsonb(coalesce(e.messages, 0))
          AND NOT coalesce(e.email_gap OR e.attachment_gap, false)) IS TRUE AS email_complete
  FROM cohort c LEFT JOIN evidence e USING (lead_id)
), classified AS (
  SELECT *, CASE WHEN contacted THEN 'observed'
                 WHEN email_complete AND NOT coalesce(unclassified, false) THEN 'not_observed'
                 ELSE 'unknown' END AS contact
  FROM coverage
)
SELECT coalesce(channel, 'all') AS channel, count(*)::int AS leads,
       count(*) FILTER (WHERE scan IS NULL)::int AS email_unscanned,
       count(*) FILTER (WHERE scan IS NOT NULL AND NOT email_complete)::int AS email_incomplete,
       count(*) FILTER (WHERE email_complete)::int AS email_complete,
       round(100.0 * count(*) FILTER (WHERE email_complete) / nullif(count(*), 0), 1)::float8 AS email_complete_pct,
       count(*) FILTER (WHERE email_complete AND messages IS NULL)::int AS email_empty,
       count(*) FILTER (WHERE queued)::int AS email_queued,
       count(*) FILTER (WHERE uncertain)::int AS email_uncertain,
       count(*) FILTER (WHERE missing_content)::int AS email_content_missing,
       count(*) FILTER (WHERE with_attachments)::int AS with_attachments,
       count(*) FILTER (WHERE attachment_gap)::int AS attachment_gap,
       count(*) FILTER (WHERE extra_files)::int AS unrelated_file_metadata,
       count(*) FILTER (WHERE inbound)::int AS customer_email_observed,
       count(*) FILTER (WHERE automated)::int AS automated_contact_observed,
       count(*) FILTER (WHERE automated AND contacted IS NOT TRUE)::int AS automated_without_observed_human,
       count(*) FILTER (WHERE rep_pricing)::int AS rep_pricing_observed,
       count(*) FILTER (WHERE customer_budget)::int AS customer_budget_observed,
       count(*) FILTER (WHERE amount_mentioned)::int AS email_amount_observed,
       count(*) FILTER (WHERE pricing_unassessed)::int AS pricing_unassessed,
       count(*) FILTER (WHERE contact = 'observed')::int AS contact_observed,
       count(*) FILTER (WHERE contact = 'not_observed')::int AS contact_not_observed,
       count(*) FILTER (WHERE contact = 'unknown')::int AS contact_unknown,
       count(*) FILTER (WHERE contacted AND (NOT email_complete OR unclassified))::int AS first_contact_uncertain,
       count(*) FILTER (WHERE synced_at IS NULL)::int AS outcome_missing,
       count(*) FILTER (WHERE synced_at < now() - interval '24 hours')::int AS outcome_stale,
       count(*) FILTER (WHERE assignee_issue IS NOT NULL)::int AS assignee_email_issue,
       count(*) FILTER (WHERE budget_missing)::int AS budget_missing,
       count(*) FILTER (WHERE transcript_missing)::int AS transcript_missing
FROM classified
GROUP BY GROUPING SETS ((), (channel))
ORDER BY grouping(channel) DESC, channel;
