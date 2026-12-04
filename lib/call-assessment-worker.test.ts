import { expect, it, vi } from 'vitest'
import { processCallAssessments } from './call-assessment-worker'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/config', () => ({
  serverConfig: { callAssessments: { enabled: false } },
}))
vi.mock('@/lib/dal', () => ({ logOpenAITokenUsage: vi.fn() }))
vi.mock('./call-assessment-store', () => ({
  claimCallAssessment: () => {
    throw new Error('Disabled assessments must not access the database')
  },
}))

it('leaves queued calls untouched when disabled, including direct processing', async () => {
  expect(await processCallAssessments()).toBe(0)
  expect(await processCallAssessments(`CA${'a'.repeat(32)}`)).toBe(0)
})
