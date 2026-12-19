export type NoteDelivery = {
  state: 'attempting' | 'verified' | 'rejected' | 'unknown'
  noteId: number | null
  contentHash: string
  checkedAt: string
}
