import { after } from 'next/server'
import twilio from 'twilio'
import type { TaskContext } from 'twilio/lib/rest/taskrouter/v1/workspace/task'
import { z } from 'zod'
import { serverConfig } from '@/lib/config'
import { startTwilioTranscription } from '@/packages/call-transcription/server'

export type CallChannel = 'browser' | 'cell'

export interface CurrentCall {
  taskSid: string
  callSid: string
  callerFrom: string
  status: 'ringing' | 'answered'
  channel: CallChannel | null
  transcriptionSession?: string
}

const offerSchema = z.object({
  workerSid: z.string(),
  reservationSid: z.string(),
  status: z.enum(['ringing', 'answered']),
  channel: z.enum(['browser', 'cell']).nullable(),
  mode: z.enum(['conference', 'simultaneous']).optional(),
  winningLegSid: z.string().optional(),
  transcriptionSession: z.string().optional(),
})

export function readCallOffer(attributes: Record<string, unknown>) {
  const result = offerSchema.safeParse(attributes.call_offer)
  return result.success ? result.data : null
}

function canRetryCapture(
  offer: z.infer<typeof offerSchema>,
  form: FormData,
  channel: CallChannel,
) {
  return (
    !!offer.winningLegSid &&
    offer.channel === channel &&
    offer.winningLegSid === form.get('CallSid') &&
    !offer.transcriptionSession
  )
}

function readAnswerableOffer(
  attributes: Record<string, unknown>,
  query: URLSearchParams,
  form: FormData,
  channel: CallChannel,
) {
  const offer = readCallOffer(attributes)
  const parentCallSid = form.get('ParentCallSid')
  if (
    !offer ||
    offer.workerSid !== query.get('workerSid') ||
    (query.has('reservationSid') &&
      offer.reservationSid !== query.get('reservationSid')) ||
    (parentCallSid && parentCallSid !== attributes.call_sid) ||
    (offer.status === 'answered' && !canRetryCapture(offer, form, channel))
  )
    return null
  return offer
}

function isPinnedDial(
  offer: z.infer<typeof offerSchema>,
  query: URLSearchParams,
) {
  return (
    offer.mode === 'simultaneous' &&
    query.get('transcriptionSession') === offer.reservationSid &&
    query.get('reservationSid') === offer.reservationSid
  )
}

function isRetryableTaskRouterError(error: unknown) {
  const status = (error as { status?: number }).status
  return status === 412 || status === 429 || (status ?? 0) >= 500
}

async function withTaskRetry(update: () => Promise<void>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await update()
    } catch (error) {
      if (attempt === 2 || !isRetryableTaskRouterError(error)) throw error
    }
  }
}

type ConferenceAnswerIdentity =
  | {
      conferenceSid: string
      event: string
      accountSid: FormDataEntryValue | null
    }
  | {
      workerSid: string
      reservationSid: string
    }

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
    return (
      offerSchema
        .extend({
          mode: z.literal('conference'),
          workerSid: z.literal(identity.workerSid),
          reservationSid: z.literal(identity.reservationSid),
        })
        .safeParse(attributes.call_offer).data ?? null
    )
  }
  const offer = readCallOffer(attributes)
  if (!offer || offer.mode === 'simultaneous') return null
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

async function captureConference(
  client: ReturnType<typeof twilio>,
  taskSid: string,
  attributes: Record<string, unknown>,
  offer: z.infer<typeof offerSchema>,
  accountSid: FormDataEntryValue | null,
  ended: boolean,
) {
  const conference = conferenceSchema.parse(attributes.conference)
  const { customer, worker } = conference.participants
  if (
    accountSid !== serverConfig.twilio.accountSid ||
    customer !== attributes.call_sid ||
    customer === worker
  )
    throw new Error('Ambiguous conference')
  const bridge = {
    taskSid,
    legSid: worker,
    parentCallSid: customer,
    workerSid: offer.workerSid,
    reservationSid: offer.reservationSid,
    inboundSpeaker: 'agent' as const,
  }
  if (ended) return startTwilioTranscription(bridge, 'ended')
  const participants = await client
    .conferences(conference.sid)
    .participants.list({ limit: 3 })
  const connected = participants
    .filter((p) => p.status === 'connected' && !p.hold)
    .map((p) => p.callSid)
  if (
    participants.length !== 2 ||
    !connected.includes(customer) ||
    !connected.includes(worker)
  )
    throw new Error('Unconfirmed conference participants')
  await startTwilioTranscription(bridge)
}

function conferenceActions(
  offer: z.infer<typeof offerSchema>,
  identity: ConferenceAnswerIdentity,
  assignmentStatus: string,
) {
  if (
    !['reserved', 'assigned', 'wrapping', 'completed'].includes(
      assignmentStatus,
    )
  )
    return null
  const event = 'event' in identity ? identity.event : 'reservation.accepted'
  const capture =
    offer.mode === 'conference' &&
    offer.transcriptionSession === offer.reservationSid &&
    (event === 'conference-end' ||
      ['reserved', 'assigned'].includes(assignmentStatus))
  const recordAnswer =
    offer.status === 'ringing' && event !== 'participant-join'
  return recordAnswer || capture
    ? { recordAnswer, capture, ended: event === 'conference-end' }
    : null
}

export async function recordConferenceAnswer(
  workspaceSid: string,
  taskSid: string,
  identity: ConferenceAnswerIdentity,
) {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const client = twilio(accountSid, authToken)
  const task = client.taskrouter.v1.workspaces(workspaceSid).tasks(taskSid)

  await withTaskRetry(async () => {
    const current = await task.fetch()
    const etag = z
      .string()
      .min(1)
      .parse(client.httpClient.lastResponse?.headers.etag)
    const attributes = JSON.parse(current.attributes || '{}')
    const offer = readConferenceOffer(attributes, identity)
    if (!offer) return
    const actions = conferenceActions(offer, identity, current.assignmentStatus)
    if (!actions) return
    if (
      'conferenceSid' in identity &&
      !(await hasAcceptedReservation(task, offer))
    )
      return
    if (actions.recordAnswer)
      await task.update({
        ifMatch: etag,
        attributes: JSON.stringify({
          ...attributes,
          call_offer: { ...offer, status: 'answered', channel: 'browser' },
        }),
      })
    if (actions.capture)
      await captureConference(
        client,
        taskSid,
        attributes,
        offer,
        'accountSid' in identity ? identity.accountSid : current.accountSid,
        actions.ended,
      ).catch(() => {
        console.error('Conference transcription unavailable or ambiguous')
      })
  })
}

async function captureDialAnswer(
  task: TaskContext,
  offer: z.infer<typeof offerSchema>,
  query: URLSearchParams,
  form: FormData,
  channel: CallChannel,
  etag?: string,
) {
  const bridge = z
    .object({
      AccountSid: z.literal(serverConfig.twilio.accountSid),
      ParentCallSid: z.string().min(1),
      CallSid: z.string().min(1),
    })
    .safeParse(Object.fromEntries(form)).data
  if (
    !etag ||
    !bridge ||
    bridge.CallSid === bridge.ParentCallSid ||
    !(await hasAcceptedReservation(task, offer))
  )
    throw new Error('Ambiguous dial answer')
  return startTwilioTranscription(
    {
      taskSid: query.get('taskSid')!,
      legSid: bridge.CallSid,
      parentCallSid: bridge.ParentCallSid,
      workerSid: offer.workerSid,
      reservationSid: offer.reservationSid,
      inboundSpeaker: 'agent',
    },
    channel === 'cell' ? after : undefined,
  )
}

function taskVersion(client: ReturnType<typeof twilio>) {
  return client.httpClient?.lastResponse?.headers?.etag
}

export async function recordCallAnswer(
  req: Request,
  formData: FormData,
  channel: CallChannel,
) {
  const query = new URL(req.url).searchParams
  const taskSid = query.get('taskSid')
  const workerSid = query.get('workerSid')
  if (!taskSid || !workerSid) return

  const workspaceSid =
    query.get('workspaceSid') ?? serverConfig.taskRouter.requireWorkspaceSid()
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const client = twilio(accountSid, authToken)
  const task = client.taskrouter.v1.workspaces(workspaceSid).tasks(taskSid)

  await withTaskRetry(async () => {
    const current = await task.fetch()
    const etag = taskVersion(client)
    if (current.assignmentStatus !== 'assigned') return
    const attributes = JSON.parse(current.attributes || '{}')
    const offer = readAnswerableOffer(attributes, query, formData, channel)
    if (!offer) return

    const capture = isPinnedDial(offer, query)
    if (capture)
      offer.winningLegSid = z
        .string()
        .min(1)
        .safeParse(formData.get('CallSid')).data
    if (offer.status === 'ringing')
      await task.update({
        ifMatch: etag,
        attributes: JSON.stringify({
          ...attributes,
          call_offer: { ...offer, status: 'answered', channel },
        }),
      })
    if (!capture) return
    const version = taskVersion(client)
    const accepted = await captureDialAnswer(
      task,
      offer,
      query,
      formData,
      channel,
      etag,
    ).catch(() => {
      console.error('Dial transcription unavailable or ambiguous')
    })
    if (!accepted || !version) return
    await task.update({
      ifMatch: version,
      attributes: JSON.stringify({
        ...attributes,
        call_offer: {
          ...offer,
          status: 'answered',
          channel,
          transcriptionSession: offer.reservationSid,
        },
      }),
    })
  })
}
