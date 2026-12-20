import assert from 'node:assert/strict'

export const ownerId = 15069297
export const requiredCiJobs = [
  'Lint, typecheck, and test',
  'Playwright browser tests',
  'Dependency security',
  'Rehearse migrations on disposable PostgreSQL',
]

export function assertProductionReleaseEnabled(env) {
  assert(
    ['', 'true'].includes(env.PROD_MIGRATIONS_ENABLED),
    'Production release blocked: set PROD_MIGRATIONS_ENABLED to true or remove the repository variable',
  )
}
