import { z } from 'zod'

export type Participants = {
  customerEmails: ReadonlySet<string>
  customerEmailsComplete: boolean
  repEmails: ReadonlySet<string>
}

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
  recipients: string[],
  incomplete: boolean,
  { repEmails, customerEmails, customerEmailsComplete }: Participants,
): 'rep' | 'unmatched' | null {
  const external = recipients.filter((address) => !repEmails.has(address))
  if (external.some((address) => customerEmails.has(address))) return 'rep'
  if (incomplete || (external.length && !customerEmailsComplete)) return null
  return 'unmatched'
}

function inboundDirection(
  sender: string,
  recipients: string[],
  incomplete: boolean,
  { repEmails, customerEmails, customerEmailsComplete }: Participants,
): 'customer' | 'unmatched' | null {
  const toRep = recipients.some((address) => repEmails.has(address))
  if (customerEmails.has(sender)) {
    if (toRep) return 'customer'
    return incomplete ? null : 'unmatched'
  }
  if (!customerEmailsComplete && (toRep || incomplete)) return null
  return 'unmatched'
}

function emailDirection(
  { from, to }: Headers,
  participants: Participants,
): 'rep' | 'customer' | 'unmatched' | null {
  const sender = from?.length === 1 ? mailbox(from[0]) : ''
  if (!sender) return null
  const recipients = (to ?? []).map(mailbox)
  const incomplete = !recipients.length || recipients.includes('')
  return participants.repEmails.has(sender)
    ? outboundDirection(recipients, incomplete, participants)
    : inboundDirection(sender, recipients, incomplete, participants)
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
