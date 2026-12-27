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

function callerAmount(raw: string, monthly: boolean) {
  const duration =
    /\s+for\s+(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[1-9]\d*)\s+months?$/i
  const withoutDuration = raw.replace(duration, '')
  if (
    /\s+for\s+.*\b(?:campaigns?|years?|quarters?|weeks?|months?|days?|duration|term|annual|total)\b/i.test(
      withoutDuration,
    )
  )
    return undefined
  const text = withoutDuration.replace(/\s+for [a-z .'-]+$/i, '').trim()
  const amount = money(text)
  if (!amount || amount.period === 'month') return amount
  if (!monthly) return withoutDuration === raw ? amount : undefined
  if (amount.period) return undefined
  return {
    ...amount,
    period: 'month' as const,
    text: text.replace(/(\s+(?:per market|total))?$/i, ' per month$1'),
  }
}

function sameBudget(a: MoneyRange, b: MoneyRange) {
  return (
    a.low === b.low &&
    a.high === b.high &&
    a.currency === b.currency &&
    a.period === b.period &&
    a.scope === b.scope
  )
}

function suggestsCorrection(sentence: string, hasBudget: boolean) {
  const financial = /(?:\$|\busd\b)\s*\d|\d\s*(?:dollars?|usd)\b/i.test(
    sentence,
  )
  if (financial && /\b(?:budget|spend|spending)\b/i.test(sentence)) return true
  if (!hasBudget) return false
  const withoutQuantities = sentence.replace(
    /\b\d+\s*(?:billboards?|boards?|days?|weeks?|months?|years?)\b/gi,
    '',
  )
  if (
    /^(?:or|maybe|actually|instead|i meant|make that|correction)\b.*\d/i.test(
      withoutQuantities,
    )
  )
    return true
  const correction =
    /^(?:no|sorry|rather|scratch that|change that|change it)\b[,:]?\s*(?:to\s+)?(.*)$/i.exec(
      withoutQuantities,
    )
  if (!correction) return false
  return (
    money(correction[1].trim()) !== undefined ||
    /(?:\$|\busd\b|\bbudget\b|\bspend\b|\bmake that\b).*\d|\d\s*(?:dollars?|usd)\b/i.test(
      withoutQuantities,
    )
  )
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
      if (suggestsCorrection(sentence, Boolean(budget))) return undefined
      continue
    }
    const amount = callerAmount(match[2].trim(), Boolean(match[1]))
    if (!amount || (budget && !sameBudget(budget, amount))) return undefined
    budget ??= amount
  }
  return budget
}
