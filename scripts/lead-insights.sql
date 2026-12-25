WITH cohort AS (
  SELECT l.id, t.lead_id, t.channel, t.created_at, l.created_by_user_id AS creator_id, l.intake,
         w.source_ids AS web_source_ids, w.initial_assignee, w.enrolled_at AS web_enrolled_at,
         t.created_at + $4::integer * interval '24 hours' AS deadline
  FROM tracking_candidates t LEFT JOIN nutshell_leads l
    ON t.channel = 'call' AND l.nutshell_lead_id = t.lead_id
  LEFT JOIN web_leads w ON t.channel = 'web' AND w.lead_id = t.lead_id
  WHERE t.created_at >= $1::timestamptz AND t.created_at < $2::timestamptz
    AND (t.channel = 'call' OR w.enrolled_at <= $3::timestamptz)
    AND t.created_at <= $3::timestamptz AND $4::integer > 0
), observations_by_email AS (
  SELECT l.account_id, r.lead_id, item->>'emailId' AS email_id, item, r.ended_at, r.id
  FROM lead_records l JOIN lead_capture_runs r ON r.lead_id = l.id
  CROSS JOIN LATERAL jsonb_array_elements(r.manifest) item
  WHERE r.ended_at <= $3 AND item ? 'emailId'
), claims AS (
  SELECT DISTINCT ON (lead_id, email_id) account_id, email_id, item->>'state' AS state
  FROM observations_by_email WHERE item->>'state' IN ('association_conflict','rejected')
  ORDER BY lead_id, email_id, ended_at DESC, id DESC
), association AS (
  SELECT DISTINCT ON (lead_id, email_id) account_id, lead_id, email_id, item->>'emailVersionId' AS version_id
  FROM observations_by_email
  WHERE item->>'state' IN ('uncertain','association_conflict','rejected') OR item ? 'emailVersionId'
  ORDER BY lead_id, email_id, ended_at DESC, id DESC
), email_evidence AS (
  SELECT c.lead_id, c.created_at,
         e.source_sent_at, e.customer_outreach, e.source_deleted_at, e.communication_kind, e.pricing_signals
  FROM cohort c JOIN lead_records r ON r.nutshell_lead_id = c.lead_id
  JOIN association a ON a.lead_id = r.id
  JOIN lead_email_versions e ON e.lead_id = a.lead_id AND e.email_id = a.email_id AND e.id::text = a.version_id
  WHERE NOT EXISTS (SELECT FROM claims x WHERE x.account_id = a.account_id AND x.email_id = a.email_id AND x.state = 'association_conflict')
), contact AS (
  SELECT lead_id, min(source_sent_at) FILTER (WHERE customer_outreach) AS first_email_contact_at,
         min(source_sent_at) FILTER (WHERE communication_kind = 'automated_outbound') AS first_automated_email_at,
         min(source_sent_at) FILTER (WHERE communication_kind = 'customer') AS first_customer_email_at,
         count(*) FILTER (WHERE customer_outreach)::int AS human_outbound_emails,
         count(*) FILTER (WHERE communication_kind = 'customer')::int AS customer_emails,
         count(*) FILTER (WHERE communication_kind = 'rep' AND pricing_signals @> '{"pricing":true}')::int AS rep_pricing_emails,
         count(*) FILTER (WHERE communication_kind = 'customer' AND pricing_signals @> '{"budget":true}')::int AS customer_budget_emails,
         count(*) FILTER (WHERE pricing_signals @> '{"amount":true}')::int AS email_amount_mentions
  FROM email_evidence
  WHERE source_deleted_at IS NULL AND source_sent_at BETWEEN created_at AND $3
  GROUP BY lead_id
), requests AS (
  SELECT c.lead_id, i.id, inquiry,
         ARRAY[lower(trim(inquiry->>'city')), lower(trim(inquiry->>'state')),
               lower(trim(inquiry->>'area'))] AS target_market
  FROM cohort c JOIN lead_market_inquiries i ON i.lead_id = c.id
), market_size AS (
  SELECT target_market, count(DISTINCT lead_id) AS leads
  FROM requests GROUP BY target_market
), markets AS (
  SELECT lead_id, count(*)::int AS market_count,
         count(*) FILTER (WHERE inquiry->>'status' = 'available')::int AS priced_count,
         jsonb_agg(inquiry || jsonb_build_object('marketLeadCount', leads)
                   ORDER BY (inquiry->>'primary')::boolean DESC, id) AS inquiries
  FROM requests JOIN market_size USING (target_market)
  GROUP BY lead_id
), observations AS (
  SELECT h.lead_id, h.id, h.observed_at, h.kind, h.previous, h.current AS snapshot
  FROM lead_tracking_history h JOIN cohort c USING (lead_id)
  WHERE h.observed_at BETWEEN c.created_at AND $3
  UNION ALL
  SELECT s.lead_id, NULL, s.synced_at, 'state', NULL, s.snapshot
  FROM lead_tracking_state s JOIN cohort c USING (lead_id)
  WHERE s.synced_at BETWEEN c.created_at AND $3
), checks AS (
  SELECT lead_id, observed_at FROM observations
  UNION
  SELECT s.lead_id, checked_at
  FROM lead_tracking_state s JOIN cohort c USING (lead_id)
  CROSS JOIN LATERAL unnest(s.prior_syncs) AS checked_at
  WHERE checked_at BETWEEN c.created_at AND $3
), gaps AS (
  SELECT lead_id, deadline, observed_at,
         lag(observed_at, 1, c.created_at) OVER (PARTITION BY lead_id ORDER BY observed_at) AS prior_at
  FROM checks JOIN cohort c USING (lead_id)
), followup AS (
  SELECT lead_id, max(observed_at) AS last_observed_at,
         max(observed_at - prior_at) FILTER (WHERE prior_at < deadline) AS max_gap
  FROM gaps GROUP BY lead_id
), timeline AS (
  SELECT o.*, c.deadline,
         snapshot @> '{"status":"won","isComplete":true}' AS qualified
  FROM observations o JOIN cohort c USING (lead_id)
), conversions AS (
  SELECT DISTINCT ON (lead_id) lead_id, observed_at AS first_conversion_at,
         (snapshot->>'value')::numeric AS first_amount, snapshot->>'currency' AS first_currency,
         snapshot->>'closedAt' AS first_crm_closed_at
  FROM timeline
  WHERE kind IN ('stage','status') AND qualified
    AND NOT previous @> '{"status":"won","isComplete":true}'
  ORDER BY lead_id, observed_at, id
), latest AS (
  SELECT DISTINCT ON (lead_id) lead_id, observed_at AS snapshot_at,
         snapshot->>'status' AS status, (snapshot->>'isComplete')::boolean AS complete,
         qualified, (snapshot->>'value')::numeric AS latest_amount,
         snapshot->'budget' AS nutshell_budget,
         snapshot->'rateEstimate' AS nutshell_rate_estimate,
         snapshot->'outcome' AS outcome, snapshot->'campaign' AS campaign,
         snapshot->'sourceIds' AS source_ids,
         snapshot->>'currency' AS latest_currency, snapshot->>'closedAt' AS crm_closed_at,
         snapshot->>'assigneeId' AS assignee_id, snapshot->>'assigneeEmailIssue' AS assignee_email_issue
  FROM timeline ORDER BY lead_id, observed_at DESC, id DESC NULLS FIRST
), coverage AS (
  SELECT lead_id, min(observed_at) FILTER (WHERE kind = 'baseline') AS baseline_at,
         bool_or(qualified) FILTER (WHERE kind = 'baseline') AS baseline_qualified,
         bool_or(qualified AND observed_at <= deadline) AS qualified_in_window
  FROM timeline GROUP BY lead_id
), results AS (
  SELECT lead_id, c.channel, c.created_at, c.creator_id, c.intake,
         first_email_contact_at, first_automated_email_at, first_customer_email_at,
         coalesce(human_outbound_emails, 0) AS human_outbound_emails,
         coalesce(customer_emails, 0) AS customer_emails,
         coalesce(rep_pricing_emails, 0) AS rep_pricing_emails,
         coalesce(customer_budget_emails, 0) AS customer_budget_emails,
         coalesce(email_amount_mentions, 0) AS email_amount_mentions,
         extract(epoch FROM first_email_contact_at - c.created_at)::double precision AS first_email_contact_seconds,
         c.web_source_ids, c.initial_assignee, c.web_enrolled_at, l.assignee_email_issue,
         c.intake->'budget' AS original_budget, c.intake->'rateEstimate' AS original_estimate,
         l.nutshell_budget, l.nutshell_rate_estimate, l.outcome, l.campaign, l.source_ids,
         CASE WHEN l.qualified THEN l.latest_amount END AS won_amount,
         coalesce(l.nutshell_budget, budget, c.intake->'rateEstimate') AS budget_signal,
         CASE WHEN l.nutshell_budget IS NOT NULL THEN 'nutshell'
              WHEN budget IS NOT NULL THEN coalesce(c.intake->>'budgetSource', 'explicit')
              WHEN c.intake->'rateEstimate' IS NOT NULL THEN 'ballpark' END AS budget_signal_source,
         coalesce(m.market_count, 0) AS market_count, coalesce(m.priced_count, 0) AS priced_count,
         coalesce(m.inquiries, '[]') AS inquiries,
         CASE WHEN market_count = 1 AND priced_count = 1 AND budget->>'scope' = 'market'
                AND pricing->>'matchPrecision' = 'city_state'
                AND lower(trim(m.inquiries->0->>'city')) = lower(trim(pricing->>'city'))
                AND lower(trim(m.inquiries->0->>'state')) = lower(trim(pricing->>'state'))
                AND pricing->>'source' = 'four_week' AND jsonb_array_length(pricing->'ranges') = 1
                AND budget->>'period' = 'four_week' AND rate->>'period' = 'four_week'
                AND budget->>'currency' = rate->>'currency' AND rate->>'currency' <> ''
                AND (rate->>'low')::numeric > 0
              THEN (budget->>'low')::numeric >= (rate->>'low')::numeric END AS budget_fit,
         f.first_conversion_at, f.first_conversion_at - c.created_at AS elapsed,
         f.first_amount, f.first_currency, f.first_crm_closed_at,
         p.last_observed_at, l.snapshot_at, coalesce(l.status, 'unknown') AS status, l.complete, l.qualified,
         l.latest_amount, l.latest_currency, l.crm_closed_at, l.assignee_id,
         c.deadline, b.baseline_at, b.baseline_qualified, p.max_gap,
         p.last_observed_at < $3 - interval '24 hours' AS stale,
         CASE WHEN l.snapshot_at IS NULL THEN 'unavailable'
              WHEN b.baseline_qualified THEN 'baseline_qualified'
              WHEN f.first_conversion_at <= c.deadline THEN 'positive'
              WHEN $3 < c.deadline THEN 'immature'
              WHEN b.baseline_at IS NULL OR b.baseline_at > c.created_at + interval '1 hour'
                OR b.qualified_in_window
                OR p.max_gap > interval '24 hours' OR p.last_observed_at < c.deadline
                OR EXISTS (SELECT FROM lead_tracking_inbox i WHERE i.lead_id = c.lead_id
                           AND i.received_at <= c.deadline AND (i.processed_at IS NULL OR i.processed_at > $3))
                THEN 'coverage_gap'
              ELSE 'negative' END AS target
  FROM cohort c LEFT JOIN markets m USING (lead_id)
  LEFT JOIN contact USING (lead_id)
  LEFT JOIN conversions f USING (lead_id) LEFT JOIN latest l USING (lead_id)
  LEFT JOIN coverage b USING (lead_id)
  LEFT JOIN followup p USING (lead_id)
  CROSS JOIN LATERAL (SELECT c.intake->'budget' AS budget, m.inquiries->0->'pricing' AS pricing) inputs
  CROSS JOIN LATERAL (SELECT pricing->'ranges'->0 AS rate) tier
)
SELECT results.*,
       sum(latest_amount) FILTER (WHERE qualified AND latest_currency IS NOT NULL)
         OVER (PARTITION BY latest_currency) AS current_won_total,
       count(*) FILTER (WHERE qualified AND latest_amount IS NULL) OVER ()::int AS won_missing_amount,
       count(*) FILTER (WHERE qualified AND latest_currency IS NULL) OVER ()::int AS won_missing_currency,
       count(*) FILTER (WHERE target IN ('positive','negative')) OVER ()::int AS denominator,
       count(*) FILTER (WHERE target NOT IN ('positive','negative')) OVER ()::int AS excluded
FROM results ORDER BY lead_id;
