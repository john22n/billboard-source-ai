import type { LeadIntake } from './lead-intake'

function moneyScope(period: string, scope: string) {
  if (scope === 'per market') return 'market'
  if (scope === 'total' || period === 'campaign') return 'campaign'
}

function minorUnits(amount: string) {
  const [whole, fraction = ''] = amount.split('.')
  return BigInt(whole + fraction.padEnd(2, '0'))
}

// Preserve ambiguous form text without making up a comparable amount or period.
export function money(text?: string): LeadIntake['budget'] {
  if (!text) return undefined
  const match =
    /^(USD\s*|\$)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?(?:\s*(?:-|–|to)\s*\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?)?(?:\s*(?:per\s+|a\s+|\/\s*)?(month|monthly|4[- ]weeks?|campaign))?(?:\s+(per market|total))?$/i.exec(
      text,
    )
  if (!match) return { text }
  const [
    ,
    unit,
    first,
    cents = '',
    last,
    lastCents = '',
    period = '',
    scope = '',
  ] = match
  const low = first.replaceAll(',', '') + cents
  const high = last ? last.replaceAll(',', '') + lastCents : low
  if (minorUnits(low) > minorUnits(high)) return { text }
  return {
    text,
    low,
    high,
    currency: unit ? 'USD' : undefined,
    period: period.startsWith('4')
      ? 'four_week'
      : period.toLowerCase().replace('monthly', 'month') || undefined,
    scope: moneyScope(period.toLowerCase(), scope.toLowerCase()),
  }
}

// Only a caller's explicit statement qualifies. Never retain surrounding speech.
export function spokenBudget(transcript?: string | null) {
  if (!transcript) return undefined
  const statement =
    /(?:^|[.,!]\s+)(?:(?:my|our|the) |(?:we|I) have a )?budget(?: is|:| of)\s*(?:about |around )?((?:\$|USD)[^!?;\n]{1,100}?)(?=\s+for\s+|[.,!](?:\s|$)|$)/i
  for (const line of transcript.split('\n').reverse()) {
    const caller = /^(?:Caller|Client):\s*(.*)$/i.exec(line.trim())
    if (!caller) continue
    const match = statement.exec(caller[1])
    const amount = money(match?.[1].trim())
    if (amount?.low !== undefined) return amount
  }
}
