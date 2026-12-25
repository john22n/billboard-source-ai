SELECT t.channel, count(*)::int AS leads,
       count(*) FILTER (WHERE s.snapshot @> '{"status":"won","isComplete":true}')::int AS won_complete,
       count(*) FILTER (WHERE s.snapshot @> '{"status":"won","isComplete":false}')::int AS won_incomplete,
       count(*) FILTER (WHERE s.snapshot->>'status' = 'lost')::int AS lost,
       count(*) FILTER (WHERE s.snapshot->>'status' = 'cancelled')::int AS cancelled,
       count(*) FILTER (WHERE s.snapshot->>'status' = 'open')::int AS open,
       count(*) FILTER (WHERE s.snapshot->>'status' = 'pending')::int AS pending,
       count(*) FILTER (WHERE s.lead_id IS NULL)::int AS unobserved
FROM tracking_candidates t
LEFT JOIN lead_tracking_state s ON s.lead_id = t.lead_id
LEFT JOIN web_leads w ON t.channel = 'web' AND w.lead_id = t.lead_id
WHERE t.created_at >= $1::timestamptz AND t.created_at < $2::timestamptz
  AND t.created_at <= now() AND (t.channel = 'call' OR w.enrolled_at <= now())
GROUP BY t.channel
HAVING count(*) >= 5
ORDER BY t.channel;
