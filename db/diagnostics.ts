import { AsyncLocalStorage } from 'node:async_hooks'

export type DatabaseDiagnostics = {
  phase?: 'initialize' | 'acquire' | 'query'
  acquireMs?: number
  pool?: { total: number; idle: number; waiting: number; max: number }
}

// An observer for one operation, never shared state on the cached pool.
// No SQL, connection options, credentials or account data belongs here.
export const databaseDiagnostics = new AsyncLocalStorage<DatabaseDiagnostics>()
