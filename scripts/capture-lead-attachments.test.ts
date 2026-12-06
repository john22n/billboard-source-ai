import { afterEach, expect, it, vi } from 'vitest'
import { captureLocalAttachments } from './capture-lead-attachments'

afterEach(() => vi.unstubAllEnvs())

it('requires explicit local opt-in and a Unix socket even when DATABASE_URL is configured', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://user:synthetic@shared.example/app')
  vi.stubEnv('LEAD_CAPTURE_LOCAL', '')
  vi.stubEnv('LEAD_CAPTURE_PG_SOCKET', '/unused')
  await expect(
    captureLocalAttachments(['--scope', 'unused.json']),
  ).rejects.toThrow('Local capture requires')
  vi.stubEnv('LEAD_CAPTURE_LOCAL', '1')
  vi.stubEnv('LEAD_CAPTURE_PG_SOCKET', 'shared.example')
  await expect(
    captureLocalAttachments(['--scope', 'unused.json']),
  ).rejects.toThrow('Local capture requires')
  vi.stubEnv('LEAD_CAPTURE_PG_SOCKET', '/unused')
  await expect(captureLocalAttachments([])).rejects.toThrow('explicit --scope')
})
