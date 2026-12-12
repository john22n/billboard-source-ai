import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { z } from 'zod'
import type { analysisApproval } from './lead-analysis-approval'
import type { factSchema } from './lead-evidence-facts'
import type { referenceValidator } from './lead-evidence-references'

export type Stored = Omit<z.infer<typeof factSchema>, 'references'> & {
  references: Awaited<ReturnType<ReturnType<typeof referenceValidator>>>
  factId: string
  revisionId: string
  revision: number
  supersedesRevisionId: string | null
  leadId: number
  reviewerId: string | null
  recordedBy: string
  extractedAt: string
  reviewedAt: string | null
  provenance: { kind: 'human'; model: null; definitionVersion: string }
  approval: NonNullable<ReturnType<typeof analysisApproval>>
}

export function revisionStore(accountId: string, key: Buffer) {
  const aad = (recordId: string, revisionId: string) =>
    Buffer.from(`${accountId}:${recordId}:analysis:${revisionId}`)

  function decode(row: {
    id: string
    lead_id: string
    encrypted_content: string
  }): Stored {
    const [version, nonce, tag, data] = row.encrypted_content.split('.')
    if (version !== 'v1') throw new Error('Invalid analysis envelope')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(nonce, 'base64'),
    )
    decipher.setAAD(aad(row.lead_id, row.id))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')),
        decipher.final(),
      ]).toString('utf8'),
    )
  }
  async function load(connection: Pool | PoolClient, recordId?: string) {
    const history = recordId
      ? (
          await connection.query(
            'SELECT * FROM lead_analysis_revisions WHERE lead_id=$1 ORDER BY revision, created_at, id',
            [recordId],
          )
        ).rows.map(decode)
      : []
    return {
      history,
      latest: new Map(history.map((revision) => [revision.factId, revision])),
    }
  }

  async function append(client: PoolClient, recordId: string, stored: Stored) {
    const { revisionId } = stored
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad(recordId, revisionId))
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(stored), 'utf8'),
      cipher.final(),
    ])
    const envelope = [
      'v1',
      nonce.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      encrypted.toString('base64'),
    ].join('.')
    await client.query(
      'INSERT INTO lead_analysis_revisions (id,lead_id,fact_id,revision,encrypted_content) VALUES ($1,$2,$3,$4,$5)',
      [revisionId, recordId, stored.factId, stored.revision, envelope],
    )
  }
  return { load, append }
}
