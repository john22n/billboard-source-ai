import type { getDb } from '@/db'
import { nutshellWebhookInbox } from '@/db/schema'
import type { CallbackStore } from './storage'

export async function replayCapturedCallback(
  id: string,
  store: CallbackStore,
  db: Awaited<ReturnType<typeof getDb>>,
) {
  const record = await store.read(id)
  if (record.payload.provider !== 'nutshell')
    return { outcome: 'manual-review-required' }
  // One atomic insert. Existing processed rows and notifications/Clear state are
  // never updated. Recovered backlog follows the existing silent recovery path.
  if (record.payload.rows.length)
    await db
      .insert(nutshellWebhookInbox)
      .values(
        record.payload.rows.map((row) => ({
          ...row,
          origin: 'discovery',
          receivedAt: new Date(record.receivedAt),
        })),
      )
      .onConflictDoNothing()
  // If this receipt fails, retrying the insert is safe. Never erase the capture.
  await store.markReplayed(id)
  return { outcome: 'replayed' }
}
