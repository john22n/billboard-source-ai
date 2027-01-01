import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { after } from 'next/server'
import type { NoteDelivery } from '@/types/note-delivery'
import {
  claimLeadNoteRetry,
  finishLeadNoteRetry,
  getLeadNoteDelivery,
  upsertNutshellLead,
} from './dal'
import { scheduleTranscriptCapture } from './lead-transcript-capture'
import { nutshellRequest } from './nutshell'

export const noteHash = (text: string) =>
  createHash('sha256').update(text).digest('hex')

export function noteDeliveryResponse(
  leadId: number,
  text: string,
  noteDelivery: NoteDelivery | undefined,
  recoverable: boolean,
) {
  if (!recoverable || !noteDelivery || noteDelivery.state === 'verified')
    return { noteDelivery }
  return { noteDelivery, noteRecovery: { leadId, text } }
}

async function reconcileLeadNote(
  leadId: number,
  text: string,
  credentials: string,
  result: NoteDelivery,
) {
  const response = await nutshellRequest('getLead', { leadId }, credentials)
  const lead = response.result
  if (response.error || lead?.id !== leadId || !Array.isArray(lead.notes))
    throw new Error('Note listing unavailable')
  const matches = lead.notes.filter(
    (note: { id?: number; note?: string; lead?: { id: number } }) =>
      Number.isInteger(note.id) &&
      Number(note.id) > 0 &&
      (!note.lead || note.lead.id === leadId) &&
      (result.noteId === null || note.id === result.noteId) &&
      note.note === text,
  )
  if (matches.length === 1) {
    result.noteId = matches[0].id
    result.state = 'verified'
  }
  return matches.length
}

async function createAndVerifyNote(
  leadId: number,
  text: string,
  credentials: string,
  result: NoteDelivery,
) {
  const response = await nutshellRequest(
    'newNote',
    {
      entity: { id: leadId, entityType: 'Leads' },
      note: text,
    },
    credentials,
  )
  if (response.error) {
    console.error('Nutshell rejected lead note', {
      leadId,
      code: Number.isInteger(response.error.code) ? response.error.code : null,
    })
    result.state = 'rejected'
    return
  }
  const id = response.result?.id
  if (Number.isInteger(id) && id > 0) result.noteId = id
  await reconcileLeadNote(leadId, text, credentials, result)
}

async function deliverLeadNote(
  leadId: number,
  text: string,
  credentials: string,
  previous?: NoteDelivery,
  allowWrite = false,
): Promise<NoteDelivery> {
  const result: NoteDelivery = {
    state: 'unknown',
    noteId: previous?.noteId ?? null,
    contentHash: noteHash(text),
    checkedAt: new Date().toISOString(),
  }
  try {
    if (previous) {
      if (previous.contentHash !== result.contentHash) return result
      const matches = await reconcileLeadNote(
        leadId,
        text,
        credentials,
        result,
      ).catch(() => {
        if (previous.state === 'rejected') result.state = 'rejected'
        return null
      })
      if (matches !== 0) return result
    }
    if (!allowWrite) return result
    await createAndVerifyNote(leadId, text, credentials, result)
  } catch {}
  return result
}

type InitialNote = {
  lead: Parameters<typeof upsertNutshellLead>[0] & { createdByUserId: string }
  text: string
  credentials: string
  hasTranscript: boolean
}

export async function deliverInitialLeadNote(options: InitialNote) {
  const initial = await attemptInitialNote(options)
  if (!initial.noteDelivery || initial.noteDelivery.state === 'verified')
    return initial
  const { lead, text, credentials } = options
  const leadId = lead.nutshellLeadId
  async function retryDelivery() {
    let persisted = initial.recoverable
    for (const wait of [500, 2000]) {
      await delay(wait)
      if (!persisted) {
        const retry = await attemptInitialNote(options)
        persisted = retry.recoverable
        if (retry.noteDelivery?.state === 'verified') return
        continue
      }
      const result = await recoverLeadNote({
        leadId,
        userId: lead.createdByUserId,
        text,
        credentials,
      }).catch(() => null)
      if (result?.status === 'ok' && result.noteDelivery.state === 'verified')
        return
    }
    console.error('Nutshell note delivery unresolved', { leadId })
  }
  try {
    after(retryDelivery)
  } catch {
    await retryDelivery()
  }
  return initial
}

async function attemptInitialNote(
  options: InitialNote,
): Promise<{ noteDelivery?: NoteDelivery; recoverable: boolean }> {
  const { lead, text, credentials, hasTranscript } = options
  let noteDelivery: NoteDelivery | undefined = text
    ? {
        state: 'attempting',
        noteId: null,
        contentHash: noteHash(text),
        checkedAt: new Date().toISOString(),
      }
    : undefined
  let persisted = false
  try {
    const creation: typeof lead = {
      ...lead,
      noteDelivery,
      transcriptCapture: hasTranscript
        ? {
            state: 'pending',
            attempts: 0,
            nextAttemptAt: new Date().toISOString(),
          }
        : undefined,
      emailCapture: {
        state: 'idle',
        attempts: 0,
        nextAttemptAt: new Date().toISOString(),
      },
    }
    await upsertNutshellLead(creation).catch(() => upsertNutshellLead(creation))
    persisted = true
    if (noteDelivery) {
      noteDelivery = await deliverLeadNote(
        lead.nutshellLeadId,
        text,
        credentials,
        undefined,
        true,
      )
      await upsertNutshellLead({
        nutshellLeadId: lead.nutshellLeadId,
        noteDelivery,
      })
      if (hasTranscript && noteDelivery.state === 'verified')
        scheduleTranscriptCapture(lead.nutshellLeadId)
    }
  } catch {
    if (noteDelivery) noteDelivery = { ...noteDelivery, state: 'unknown' }
    console.error(
      persisted ? 'Lead note delivery failed' : 'Lead intake capture failed',
      {
        nutshellLeadId: lead.nutshellLeadId,
      },
    )
  }
  return { noteDelivery, recoverable: persisted }
}

export type RecoverLeadNoteResult =
  | { status: 'forbidden' }
  | { status: 'conflict' }
  | { status: 'ok'; noteDelivery: NoteDelivery }

export async function recoverLeadNote(options: {
  leadId: number
  userId: string
  text: string
  credentials: string
}): Promise<RecoverLeadNoteResult> {
  const { leadId, userId, text, credentials } = options
  const expectedHash = noteHash(text)
  const previous = await getLeadNoteDelivery(leadId, userId)
  if (!previous || previous.contentHash !== expectedHash)
    return { status: 'forbidden' }
  const claim = await claimLeadNoteRetry(leadId, userId, previous)
  if (previous.state === 'rejected' && !claim) return { status: 'conflict' }
  const noteDelivery = await deliverLeadNote(
    leadId,
    text,
    credentials,
    previous,
    !!claim,
  )
  if (claim || noteDelivery.state === 'verified') {
    const updated = await finishLeadNoteRetry(
      leadId,
      userId,
      claim ?? previous,
      noteDelivery,
    )
    if (!updated) {
      const current = await getLeadNoteDelivery(leadId, userId)
      if (current?.state === 'verified' && current.contentHash === expectedHash)
        return { status: 'ok', noteDelivery: current }
      return { status: 'conflict' }
    }
  }
  if (noteDelivery.state === 'verified') scheduleTranscriptCapture(leadId)
  return { status: 'ok', noteDelivery }
}
