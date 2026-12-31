import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { serverConfig } from '@/lib/config'

export function evidenceKey() {
  const key = Buffer.from(
    serverConfig.transcriptCapture.encryptionKey ?? '',
    'base64',
  )
  if (key.length !== 32) throw new Error('Invalid evidence configuration')
  return key
}

export function encrypt(text: string, id: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', evidenceKey(), nonce)
  cipher.setAAD(Buffer.from(id))
  const ciphertext = Buffer.concat([
    cipher.update(text, 'utf8'),
    cipher.final(),
  ])
  return [
    'v1',
    nonce.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join('.')
}

export function decrypt(envelope: string, id: string) {
  const [version, nonce, tag, ciphertext] = envelope.split('.')
  if (version !== 'v1') throw new Error('Unsupported evidence format')
  const decipher = createDecipheriv(
    'aes-256-gcm',
    evidenceKey(),
    Buffer.from(nonce, 'base64'),
  )
  decipher.setAAD(Buffer.from(id))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}

const event = z.object({
  AccountSid: z.string().min(1),
  CallSid: z.string().min(1),
  TranscriptionSid: z.string().min(1),
  SequenceId: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().max(2147483647)),
  Timestamp: z.coerce.date(),
  TranscriptionEvent: z.enum([
    'transcription-started',
    'transcription-content',
    'transcription-stopped',
    'transcription-error',
  ]),
})

function jsonField(value: FormDataEntryValue | null) {
  try {
    return JSON.parse(String(value)) as unknown
  } catch {
    return null
  }
}

function speechTime(form: FormData) {
  const data = z
    .object({
      ProviderConnectTime: z.coerce.date(),
      ProviderData: z.object({ start: z.number().nonnegative() }),
    })
    .safeParse(jsonField(form.get('TranscriptionProviderData'))).data
  if (!data) return null
  return new Date(
    data.ProviderConnectTime.getTime() + data.ProviderData.start * 1000,
  )
}

export function parseEvent(form: FormData, sessionId: string) {
  const keys = [...form.keys()]
  if (new Set(keys).size !== keys.length) return null
  const parsed = event.safeParse(Object.fromEntries(form)).data
  if (!parsed || parsed.AccountSid !== serverConfig.twilio.accountSid)
    return null
  const kind = parsed.TranscriptionEvent.slice('transcription-'.length)
  const base = {
    accountSid: parsed.AccountSid,
    transcriptionSid: parsed.TranscriptionSid,
    legSid: parsed.CallSid,
    sequenceId: parsed.SequenceId,
    occurredAt: parsed.Timestamp,
    kind,
    track: null,
    encryptedText: null,
    speechAt: null,
  }
  const track = form.get('Track')
  if (kind === 'started')
    return { ...base, track: typeof track === 'string' ? track : null }
  if (kind !== 'content') return base
  if (track !== 'inbound_track' && track !== 'outbound_track') return null
  if (form.get('Final') === 'false') return { ...base, track, kind: 'partial' }
  const content = z
    .object({ transcript: z.string() })
    .safeParse(jsonField(form.get('TranscriptionData'))).data
  if (!content || form.get('Final') !== 'true') return null
  return {
    ...base,
    track,
    speechAt: speechTime(form),
    encryptedText: encrypt(
      content.transcript,
      `${sessionId}:${base.transcriptionSid}:${base.sequenceId}:${track}`,
    ),
  }
}
