import { AsyncLocalStorage } from 'node:async_hooks'

export type DatabaseDiagnostics = {
  phase?: 'initialize' | 'acquire' | 'query'
  acquireMs?: number
  pool?: { total: number; idle: number; waiting: number; max: number }
}

export const databaseDiagnostics = new AsyncLocalStorage<DatabaseDiagnostics>()
