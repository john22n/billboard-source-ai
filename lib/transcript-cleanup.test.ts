import { expect, it } from 'vitest'
import { cleanTranscript } from './transcript-cleanup'

const glossary =
  'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.'

it('keeps unfinished speech intact and removes only complete glossary sentences', () => {
  const partial = 'Billboard Source, Nutshell, bulletin, '
  expect(cleanTranscript(partial)).toBe(partial)
  expect(cleanTranscript(glossary)).toBe('')
  expect(cleanTranscript(`Yes. ${glossary} Billboard Source.`)).toBe(
    'Yes. Billboard Source.',
  )
})
