const legacyGlossary =
  'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.'
const legacyPrompt = `A sales call about billboard advertising. Terms include ${legacyGlossary}`

const normalizeWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

// Only match entire known echoes. A company name alone can be genuine speech.
const boilerplate = new Set(
  [
    legacyPrompt,
    ...legacyPrompt.split('. '),
    legacyGlossary,
    'Billboard Source offers a range of advertising options, including bulletin, poster, and digital billboard formats.',
    'Our out-of-home (OOH) solutions ensure maximum impressions and daily effective circulation (DEC).',
    'Choose from static bulletins, vinyl displays, trivision, and LED options to suit your advertising needs.',
    'Billboard Source offers various advertising options, including bulletin, poster, digital billboard, static bulletin, and LED.',
  ].map(normalizeWords),
)

function cleanLine(line: string) {
  const label = line.match(/^\s*(?:Sales Rep|Caller):\s*/i)?.[0] ?? ''
  const speech = line.slice(label.length)
  if (boilerplate.has(normalizeWords(speech))) return []
  const sentences = speech.split(/(?<=[.!?])\s+/u)
  const kept = sentences.filter(
    (sentence) => !boilerplate.has(normalizeWords(sentence)),
  )
  if (kept.length === sentences.length) return [line]
  return kept.length ? [label + kept.join(' ')] : []
}

export function cleanTranscript(transcript: string) {
  return transcript.split('\n').flatMap(cleanLine).join('\n')
}
