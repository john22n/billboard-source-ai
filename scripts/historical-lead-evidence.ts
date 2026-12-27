import type { PoolClient } from 'pg'

export async function retainedEvidence(
  db: PoolClient,
  accountId: string,
  ids: number[],
) {
  const result = await db.query(
    `WITH cohort AS (
    SELECT t.lead_id,r.id AS record_id,
      EXISTS(SELECT FROM lead_tracking_history h WHERE h.lead_id=t.lead_id AND kind='baseline') AS observed,
      CASE WHEN t.channel='call' THEN l.email_capture ELSE w.email_capture END AS scan
    FROM tracking_candidates t LEFT JOIN nutshell_leads l ON l.nutshell_lead_id=t.lead_id
    LEFT JOIN web_leads w USING(lead_id)
    LEFT JOIN lead_records r ON r.nutshell_lead_id=t.lead_id AND r.account_id=$1
    WHERE t.lead_id=ANY($2::int[])
  ), coverage AS (
    SELECT *, (scan->>'initialScanComplete'='true' OR scan->>'paginationComplete'='true')
      AND scan->>'lastSyncedAt' IS NOT NULL AS scanned FROM cohort
  ), latest AS (
    SELECT DISTINCT ON(lead_id,email_id) lead_id,email_id,state,item,ended_at FROM email_manifest_observations
    WHERE account_id=$1 AND lead_id=ANY($2::int[]) ORDER BY lead_id,email_id,started_at DESC,run_id DESC
  ), discovered AS (
    SELECT email_id FROM latest
    UNION
    SELECT pending->>'emailId' FROM cohort
    CROSS JOIN LATERAL jsonb_array_elements(scan->'scan'->'pending') pending
  ), attribution AS (
    SELECT a.* FROM public.email_attribution_at('infinity') a JOIN cohort c USING(record_id)
  ), versions AS (
    SELECT e.email_id,e.content_state,NOT a.disputed AND a.version_id=e.id::text AS verified
    FROM lead_email_versions e JOIN cohort c ON c.record_id=e.lead_id
    LEFT JOIN attribution a ON a.record_id=e.lead_id AND a.email_id=e.email_id
  ), files AS (
    SELECT f.lead_id,f.email_id,f.file_id,f.state,NOT a.disputed AND a.version_id IS NOT NULL AS verified
    FROM lead_document_attachments f JOIN cohort c ON c.record_id=f.lead_id
    LEFT JOIN attribution a ON a.record_id=f.lead_id AND a.email_id=f.email_id
  ), retained AS (
    SELECT (SELECT count(*)::int FROM versions) AS "emailVersions",
      (SELECT count(*)::int FROM files WHERE state='captured') AS "attachmentVersions",
      (SELECT count(*)::int FROM lead_note_versions n JOIN cohort c ON c.record_id=n.lead_id) AS "noteVersions"
  ) SELECT count(*) FILTER(WHERE observed)::int AS observed,count(*) FILTER(WHERE scanned)::int AS scanned,
    count(*) FILTER(WHERE (observed AND scanned) IS NOT TRUE)::int AS pending,
    (SELECT count(email_id)::int FROM discovered) AS "discoveredMessages",
    (SELECT count(DISTINCT email_id)::int FROM versions) AS messages,
    (SELECT "emailVersions" FROM retained) AS "emailVersions",
    (SELECT "attachmentVersions" FROM retained) AS "attachmentVersions",
    (SELECT "noteVersions" FROM retained) AS "noteVersions",
    (SELECT "emailVersions" + "attachmentVersions" + "noteVersions" FROM retained) AS "sourceVersions",
    (SELECT count(*)::int FROM versions WHERE content_state='captured') AS "capturedBodies",
    (SELECT count(*)::int FROM versions WHERE content_state='captured' AND verified) AS "verifiedBodies",
    (SELECT count(DISTINCT (lead_id,email_id,file_id))::int FROM files WHERE state='captured' AND verified) AS attachments,
    (SELECT count(DISTINCT (lead_id,email_id,file_id))::int FROM files WHERE state='unsupported') AS "unsupportedFiles",
    (SELECT count(*)::int FROM attribution WHERE disputed) AS disputed,
    (SELECT count(*)::int FROM latest LEFT JOIN attribution USING(lead_id,email_id)
      WHERE ended_at IS NULL OR disputed OR state IS DISTINCT FROM 'completed' OR item->>'contentState' IS DISTINCT FROM 'captured'
      OR EXISTS (SELECT FROM jsonb_array_elements(item->'files') f WHERE f->>'state' IS DISTINCT FROM 'captured'))
       + count(*) FILTER(WHERE scan->>'lastError' IS NOT NULL)::int AS "captureGaps"
    FROM coverage`,
    [accountId, ids],
  )
  return result.rows[0]
}
