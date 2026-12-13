import Decimal from 'decimal.js'
import type { Pool } from 'pg'
import type { LeadOutcomeSnapshot } from '@/db/schema'

function observation(snapshot?: LeadOutcomeSnapshot | null, at?: Date | null) {
  if (snapshot?.value == null || !snapshot.currency || !at) return null
  return {
    amount: snapshot.value,
    currency: snapshot.currency,
    observedAt: at.toISOString(),
    status: snapshot.status,
  }
}

// Keep the outcome, current amount and historical observations on one database snapshot.
export async function readLeadValues(pool: Pool, leadId: number) {
  const { rows } = await pool.query<{
    snapshot: LeadOutcomeSnapshot
    syncedAt: Date
    baseline: LeadOutcomeSnapshot | null
    initialAt: Date | null
    closing: LeadOutcomeSnapshot | null
    closingAt: Date | null
  }>(
    `SELECT s.snapshot, s.synced_at AS "syncedAt",
        b.current AS baseline, b.observed_at AS "initialAt",
        c.current AS closing, c.observed_at AS "closingAt"
      FROM lead_tracking_state s
      LEFT JOIN lead_tracking_history b ON b.lead_id=s.lead_id AND b.kind='baseline'
      LEFT JOIN LATERAL (
        SELECT current, observed_at FROM lead_tracking_history
        WHERE lead_id=s.lead_id AND kind='status'
          AND current->>'status' IN ('won','lost','cancelled')
        ORDER BY id DESC LIMIT 1
      ) c ON true WHERE s.lead_id=$1`,
    [leadId],
  )
  const outcome = rows.at(0)
  const leadValue = {
    initial: observation(outcome?.baseline, outcome?.initialAt),
    current: observation(outcome?.snapshot, outcome?.syncedAt),
    atClose: observation(outcome?.closing, outcome?.closingAt),
  }
  return { outcome, leadValue }
}

// Decimal arithmetic avoids binary rounding; keep source precision for totals.
const Money = Decimal.clone({ precision: 40 })
function statistics(currency: string, amounts: Decimal[]) {
  amounts.sort((a, b) => a.comparedTo(b))
  const leads = amounts.length
  const total = amounts.reduce((sum, amount) => sum.plus(amount))
  const middle = Math.floor(leads / 2)
  const median =
    leads % 2
      ? amounts[middle]
      : amounts[middle - 1].plus(amounts[middle]).div(2)
  return {
    currency,
    leads,
    total: total.toString(),
    average: total.div(leads).toDecimalPlaces(2).toString(),
    median: median.toString(),
    minimum: amounts[0].toString(),
    maximum: amounts[leads - 1].toString(),
  }
}

export function summarizeValues(
  rows: { leadValue: ReturnType<typeof observation> }[],
) {
  const groups = new Map<string, Decimal[]>()
  let unknown = 0
  for (const { leadValue } of rows) {
    if (!leadValue) {
      unknown++
      continue
    }
    const { currency, amount } = leadValue
    const amounts = groups.get(currency) ?? []
    amounts.push(new Money(amount))
    groups.set(currency, amounts)
  }
  return {
    unknown,
    byCurrency: [...groups.keys()]
      .sort()
      .map((currency) => statistics(currency, groups.get(currency)!)),
  }
}
