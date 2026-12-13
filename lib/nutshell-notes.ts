import { createHash } from 'node:crypto'
import {
  claimLeadNoteRetry,
  finishLeadNoteRetry,
  getLeadNoteDelivery,
  upsertNutshellLead,
} from './dal'
import { scheduleTranscriptCapture } from './lead-transcript-capture'
import { nutshellRequest } from './nutshell'

export type NoteDelivery = {
  state: 'attempting' | 'verified' | 'rejected' | 'unknown'
  noteId: number | null
  contentHash: string
  checkedAt: string
}

export const noteHash = (text: string) =>
  createHash('sha256').update(text).digest('hex')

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
    result.state = 'rejected'
    return
  }
  const id = response.result?.id
  if (Number.isInteger(id) && id > 0) result.noteId = id
  await reconcileLeadNote(leadId, text, credentials, result)
}

/** Internal transport reconciliation: only sends when allowWrite is true. */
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
    // Never resend after a timeout or an interrupted attempt: absence from a
    // possibly delayed listing does not prove the original write failed.
    if (previous) {
      if (previous.contentHash !== result.contentHash) return result
      if (await reconcileLeadNote(leadId, text, credentials, result))
        return result
    }
    if (!allowWrite) return result
    await createAndVerifyNote(leadId, text, credentials, result)
  } catch {
    // A lost response may still have written the note. Leave recovery read-only.
  }
  return result
}

export async function deliverInitialLeadNote(options: {
  lead: Parameters<typeof upsertNutshellLead>[0]
  text: string
  credentials: string
  hasTranscript: boolean
}): Promise<{ noteDelivery?: NoteDelivery; recoverable: boolean }> {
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
    // Retry only the atomic local write with the same verified lead and inquiry IDs.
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
  // A read-only check must not overwrite an in-flight attempt's result.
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
