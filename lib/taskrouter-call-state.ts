import twilio from 'twilio'
import type { TaskContext } from 'twilio/lib/rest/taskrouter/v1/workspace/task'
import { z } from 'zod'
import { serverConfig } from '@/lib/config'

export type CallChannel = 'browser' | 'cell'

export interface CurrentCall {
  taskSid: string
  callSid: string
  callerFrom: string
  status: 'ringing' | 'answered'
  channel: CallChannel | null
}

const offerSchema = z.object({
  workerSid: z.string(),
  reservationSid: z.string(),
  status: z.enum(['ringing', 'answered']),
  channel: z.enum(['browser', 'cell']).nullable(),
  mode: z.enum(['conference', 'simultaneous']).optional(),
})

export function readCallOffer(attributes: Record<string, unknown>) {
  const result = offerSchema.safeParse(attributes.call_offer)
  return result.success ? result.data : null
}

function readAnswerableOffer(
  attributes: Record<string, unknown>,
  query: URLSearchParams,
  parentCallSid: FormDataEntryValue | null,
) {
  const offer = readCallOffer(attributes)
  if (
    !offer ||
    offer.workerSid !== query.get('workerSid') ||
    (query.has('reservationSid') &&
      offer.reservationSid !== query.get('reservationSid')) ||
    (parentCallSid && parentCallSid !== attributes.call_sid) ||
    offer.status === 'answered'
  )
    return null
  return offer
}

function isRetryableTaskRouterError(error: unknown) {
  const status = (error as { status?: number }).status
  return status === 412 || status === 429 || (status ?? 0) >= 500
}

type ConferenceAnswerIdentity =
  | { conferenceSid: string }
  | { workerSid: string; reservationSid: string }

const conferenceSchema = z.object({
  sid: z.string().min(1),
  participants: z.object({
    worker: z.string().min(1),
    customer: z.string().min(1),
  }),
})

function readConferenceOffer(
  attributes: Record<string, unknown>,
  identity: ConferenceAnswerIdentity,
) {
  if ('reservationSid' in identity) {
    // Redirect instructions accept before dialing; only native conference
    // acceptance proves an answer. Legacy offers need the callback fallback.
    return (
      offerSchema
        .extend({
          mode: z.literal('conference'),
          status: z.literal('ringing'),
          workerSid: z.literal(identity.workerSid),
          reservationSid: z.literal(identity.reservationSid),
        })
        .safeParse(attributes.call_offer).data ?? null
    )
  }
  const offer = readCallOffer(attributes)
  if (!offer || offer.status === 'answered' || offer.mode === 'simultaneous')
    return null
  const conference = conferenceSchema.safeParse(attributes.conference).data
  if (
    !conference ||
    conference.sid !== identity.conferenceSid ||
    conference.participants.customer !== attributes.call_sid
  )
    return null
  return offer
}

async function hasAcceptedReservation(
  task: TaskContext,
  offer: z.infer<typeof offerSchema>,
) {
  const reservation = await task.reservations(offer.reservationSid).fetch()
  return (
    reservation.workerSid === offer.workerSid &&
    ['accepted', 'wrapping', 'completed'].includes(
      reservation.reservationStatus,
    )
  )
}

// Conference-wide URLs retain the first participant's reservation identity.
// Use the signed acceptance event, or verify the current offer's reservation
// against Twilio when a matching conference callback arrives first.
export async function recordConferenceAnswer(
  workspaceSid: string,
  taskSid: string,
  identity: ConferenceAnswerIdentity,
) {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const client = twilio(accountSid, authToken)
  const task = client.taskrouter.v1.workspaces(workspaceSid).tasks(taskSid)

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = await task.fetch()
      // Capture before fetching a reservation, whose response has another ETag.
      const etag = z
        .string()
        .min(1)
        .parse(client.httpClient.lastResponse?.headers.etag)
      if (
        !['reserved', 'assigned', 'wrapping', 'completed'].includes(
          current.assignmentStatus,
        )
      )
        return
      const attributes = JSON.parse(current.attributes || '{}')
      const offer = readConferenceOffer(attributes, identity)
      if (!offer) return
      if (
        'conferenceSid' in identity &&
        !(await hasAcceptedReservation(task, offer))
      )
        return
      await task.update({
        ifMatch: etag,
        attributes: JSON.stringify({
          ...attributes,
          call_offer: { ...offer, status: 'answered', channel: 'browser' },
        }),
      })
      return
    } catch (error) {
      if (attempt === 2 || !isRetryableTaskRouterError(error)) throw error
    }
  }
}

// The task owns the offer's lifetime. Completing/canceling it removes the call
// from the roster, so a late child-leg callback cannot resurrect an old call.
export async function recordCallAnswer(
  req: Request,
  formData: FormData,
  channel: CallChannel,
) {
  const query = new URL(req.url).searchParams
  const taskSid = query.get('taskSid')
  const workerSid = query.get('workerSid')
  if (!taskSid || !workerSid) return // Calls started before this deployment.

  const workspaceSid =
    query.get('workspaceSid') ?? serverConfig.taskRouter.requireWorkspaceSid()
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const client = twilio(accountSid, authToken)
  const task = client.taskrouter.v1.workspaces(workspaceSid).tasks(taskSid)

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = await task.fetch()
      const etag = client.httpClient?.lastResponse?.headers?.etag
      if (current.assignmentStatus !== 'assigned') return
      const attributes = JSON.parse(current.attributes || '{}')
      const offer = readAnswerableOffer(
        attributes,
        query,
        formData.get('ParentCallSid'),
      )
      if (!offer) return

      await task.update({
        ifMatch: etag,
        attributes: JSON.stringify({
          ...attributes,
          call_offer: { ...offer, status: 'answered', channel },
        }),
      })
      return
    } catch (error) {
      // Re-read after conflicts and transient REST failures, so retries cannot
      // overwrite a newer reservation or resurrect a completed call.
      if (attempt === 2 || !isRetryableTaskRouterError(error)) throw error
    }
  }
}
