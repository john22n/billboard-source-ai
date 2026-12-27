import { expect, it } from 'vitest'
import { emailPricingSignals } from './email-pricing-signals'

it.each([
  'On Monday, Sales\r\n<sales@example.test> wrote:',
  'Begin forwarded message:',
  '---------- Forwarded message ---------',
])('ignores the previous sender after %s', (header) => {
  const quoted = `${header}\nOur budget is $400. Price $700.`
  expect(emailPricingSignals(`Thanks\n${quoted}`, null)).toEqual({
    pricing: false,
    amount: false,
    budget: false,
  })
  expect(emailPricingSignals(quoted, null)).toBeNull()
})

it('discards raw quoted text following nested HTML reply markers', () => {
  const quote =
    '<div><div id="divRplyFwdMsg">From: Sales</div>Rate $900</div>Budget $400'
  expect(emailPricingSignals(null, quote)).toBeNull()
  expect(emailPricingSignals(null, `<p>Thanks</p>${quote}`)).toEqual({
    pricing: false,
    budget: false,
    amount: false,
  })
})

it('keeps new HTML pricing separate from the forwarded budget', () => {
  expect(
    emailPricingSignals(
      null,
      '<p>Rate $800</p><div class="moz-cite-prefix">On Monday:</div><p>Budget $900</p>',
    ),
  ).toEqual({ pricing: true, amount: true, budget: false })
})
