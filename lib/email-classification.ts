import { z } from 'zod'

export type Participants = {
  contactEmails: ReadonlySet<string>
  contactEmailsComplete: boolean
  repEmails: ReadonlySet<string>
}

type Recipients = { addresses: string[]; incomplete: boolean }

type Headers = {
  from: readonly string[] | null
  to: readonly string[] | null
}

type Email = {
  links: Headers
  failedToSend: boolean | null
  isAutomatedReply: boolean | null
  isEmailAutomation: boolean | null
  sentTime?: number | null
  deletedTime?: number | null
}

function mailbox(value: string) {
  const address = value.trim().match(/^(?:[^<>@]*<([^<>]+)>|([^<>]+))$/)
  const normalized = (address?.[1] ?? address?.[2] ?? '').trim().toLowerCase()
  return z.email().safeParse(normalized).success ? normalized : ''
}

function outboundDirection(
  { addresses, incomplete }: Recipients,
  { repEmails, contactEmails, contactEmailsComplete }: Participants,
): 'rep' | 'unmatched' | null {
  const external = addresses.filter((address) => !repEmails.has(address))
  if (external.some((address) => contactEmails.has(address))) return 'rep'
  if (incomplete || (external.length && !contactEmailsComplete)) return null
  return 'unmatched'
}

function inboundDirection(
  sender: string,
  { addresses, incomplete }: Recipients,
  { repEmails, contactEmails, contactEmailsComplete }: Participants,
): 'customer' | 'unmatched' | null {
  const toRep = addresses.some((address) => repEmails.has(address))
  if (contactEmails.has(sender)) {
    if (toRep) return 'customer'
    return incomplete ? null : 'unmatched'
  }
  if (!contactEmailsComplete && (toRep || incomplete)) return null
  return 'unmatched'
}

function emailDirection(
  { from, to }: Headers,
  participants: Participants,
): 'rep' | 'customer' | 'unmatched' | null {
  const sender = from?.length === 1 ? mailbox(from[0]) : ''
  if (!sender) return null
  const addresses = (to ?? []).map(mailbox)
  const recipients = {
    addresses,
    incomplete: !addresses.length || addresses.includes(''),
  }
  return participants.repEmails.has(sender)
    ? outboundDirection(recipients, participants)
    : inboundDirection(sender, recipients, participants)
}

export function communicationKind(email: Email, participants?: Participants) {
  if (!participants) return null
  if (email.failedToSend || email.deletedTime != null) return 'excluded'
  if (email.isAutomatedReply) return 'automated_reply'
  if (
    [
      email.sentTime,
      email.failedToSend,
      email.isAutomatedReply,
      email.isEmailAutomation,
    ].some((value) => value == null)
  )
    return null
  const direction = emailDirection(email.links, participants)
  if (!direction || !email.isEmailAutomation) return direction
  return direction === 'rep' ? 'automated_outbound' : 'automation'
}
