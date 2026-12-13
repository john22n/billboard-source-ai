import { z } from 'zod'

// Zod's offset syntax also matches unparseable offsets such as +99:99.
export const evidenceTimestamp = z
  .string()
  .datetime({ offset: true })
  .refine((at) => Number.isFinite(Date.parse(at)))
