import { expect, it } from 'vitest'
import { communicationKind } from './email-classification'

const rep = 'rep@example.test'
const contact = 'buyer@example.test'
const stranger = 'other@example.test'

it.each([
  [rep, [contact], true, false, 'automated_outbound'],
  [rep, [stranger], true, true, 'automation'],
  [rep, [stranger], true, false, null],
  [rep, ['invalid'], true, true, null],
  ['invalid', [contact], true, true, null],
  [rep, [stranger], false, true, 'unmatched'],
  [rep, ['Buyer <BUYER@example.test>', 'invalid'], false, false, 'rep'],
  [contact, ['invalid', rep], false, false, 'customer'],
  [contact, ['invalid', stranger], false, true, null],
  [contact, null, false, true, null],
  [stranger, [rep], false, false, null],
  [stranger, null, false, false, null],
  [stranger, ['invalid'], false, false, null],
  [stranger, [rep], false, true, 'unmatched'],
] as const)(
  'classifies %s to %j (automated %s, complete Contacts %s) as %s',
  (from, to, isEmailAutomation, customerEmailsComplete, expected) => {
    const kind = communicationKind(
      {
        links: { from: [from], to },
        sentTime: 1,
        isEmailAutomation,
        isAutomatedReply: false,
        failedToSend: false,
      },
      {
        customerEmailsComplete,
        customerEmails: new Set([contact]),
        repEmails: new Set([rep]),
      },
    )
    expect(kind).toBe(expected)
  },
)
