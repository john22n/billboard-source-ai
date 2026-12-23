export type MoneyRange = {
  text: string
  low?: string
  high?: string
  currency?: string
  period?: 'month' | 'four_week' | 'campaign'
  scope?: 'market' | 'campaign'
}

function moneyPeriod(raw: string): MoneyRange['period'] {
  if (!raw) return undefined
  if (raw.startsWith('4')) return 'four_week'
  return raw.toLowerCase() === 'campaign' ? 'campaign' : 'month'
}

function moneyScope(period: string, scope: string) {
  if (scope === 'per market') return 'market'
  if (scope === 'total' || period === 'campaign') return 'campaign'
}

function minorUnits(amount: string) {
  const [whole, fraction = ''] = amount.split('.')
  return BigInt(whole + fraction.padEnd(2, '0'))
}

export function money(text?: string): MoneyRange | undefined {
  if (!text) return undefined
  const match =
    /^(USD\s*|\$)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?(?:\s*(?:-|–|to)\s*\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?)?(?:\s*(?:per\s+|a\s+|\/\s*)?(month|monthly|4[- ]weeks?|campaign))?(?:\s+(per market|total))?$/i.exec(
      text,
    )
  if (!match) return undefined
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
  if (minorUnits(low) > minorUnits(high)) return undefined
  return {
    text,
    low,
    high,
    currency: unit ? 'USD' : undefined,
    period: moneyPeriod(period),
    scope: moneyScope(period.toLowerCase(), scope.toLowerCase()),
  }
}

function callerAmount(text: string, monthly: boolean) {
  const amount = money(text)
  if (!amount || !monthly || amount.period === 'month') return amount
  if (amount.period) return undefined
  return {
    ...amount,
    period: 'month' as const,
    text: text.replace(/(\s+(?:per market|total))?$/i, ' per month$1'),
  }
}

export function spokenBudget(transcript?: string | null) {
  if (!transcript) return undefined
  const statement =
    /^(?:(?:(?:my|our|the) |(?:we|I) have a )?(monthly )?budget(?: is|:| of)|(?:I|we) can spend)\s+(.+)$/i
  const sentences = transcript.split('\n').flatMap((line) => {
    const caller = /^(?:Caller|Client):\s*(.*)$/i.exec(line.trim())
    return caller ? caller[1].split(/[.!](?:\s+|$)/) : []
  })
  let budget: MoneyRange | undefined
  for (const sentence of sentences) {
    const match = statement.exec(sentence)
    if (!match) {
      if (budget && /^(?:or|maybe|actually|instead)\b.*\d/i.test(sentence))
        return undefined
      continue
    }
    if (
      /\s+for\s+.*\b(?:campaigns?|years?|quarters?|weeks?|months?|days?|duration|term|annual|total)\b/i.test(
        match[2],
      )
    )
      return undefined
    const text = match[2].replace(/\s+for [a-z .'-]+$/i, '').trim()
    const amount = callerAmount(text, Boolean(match[1]))
    if (!amount || (budget && budget.text !== amount.text)) return undefined
    budget = amount
  }
  return budget
}
