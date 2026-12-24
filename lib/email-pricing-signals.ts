import { load } from 'cheerio'

function unquotedHtmlText(html: string) {
  const $ = load(html)
  $('blockquote, .gmail_quote, .yahoo_quoted, script, style, head').remove()
  $('#divRplyFwdMsg').each((_, element) => {
    $(element).nextAll().remove()
    $(element).remove()
  })
  $('br, p, div, tr').before('\n')
  return $('body').text()
}

export function emailPricingSignals(body: string | null, html: string | null) {
  const text = body?.trim() || (html && unquotedHtmlText(html))
  if (!text) return null
  const fresh = text
    .split(
      /^[ \t]*(?:>|On [^\n]{1,260}wrote:|From:\s|[-_]{4,}[ \t]*(?:Original Message|Forwarded message)|Sent from my )/im,
      1,
    )[0]
    .trim()
  if (!fresh) return null
  return {
    pricing:
      /\b(?:prices?|pricing|rates?|costs?|quotes?|estimates?|rental|per month|per 4 weeks)\b/i.test(
        fresh,
      ),
    budget: /\bbudget(?:s|ed|ing)?\b/i.test(fresh),
    amount: /\$\s*\d|\bUSD\s*\d|\b\d[\d,.]{0,20}\s*(?:dollars|USD)\b/i.test(
      fresh,
    ),
  }
}
