import { createHash } from 'node:crypto'
import { nutshellRequest } from './nutshell'

export type NoteDelivery = {
  state: 'attempting' | 'verified' | 'rejected' | 'unknown'
  noteId: number | null
  contentHash: string
  checkedAt: string
}

export const noteHash = (text: string) =>
  createHash('sha256').update(text).digest('hex')

/** Recovery is read-only unless the caller has claimed a definitively rejected attempt. */
export async function deliverLeadNote(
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
  const reconcile = async () => {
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
  try {
    // Never resend after a timeout or an interrupted attempt: absence from a
    // possibly delayed listing does not prove the original write failed.
    if (previous) {
      if (previous.contentHash !== result.contentHash) return result
      const matches = await reconcile()
      if (matches || !allowWrite) return result
    } else if (!allowWrite) return result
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
      return result
    }
    const id = response.result?.id
    if (Number.isInteger(id) && id > 0) result.noteId = id
    await reconcile()
  } catch {
    // A lost response may still have written the note. Leave recovery read-only.
  }
  return result
}
