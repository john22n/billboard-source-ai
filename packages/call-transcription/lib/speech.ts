import { keywords } from './config'

const terms = new RegExp(
  `\\b(?:${keywords.join('|')}|billboard advertising|billboard)s?\\b`,
  'gi',
)
const noise =
  /^(?:[^\p{L}\p{N}]*|\[(?:blank[_ ]audio|silence|music|inaudible)\])$/iu
const assistant =
  /^(?:what do you need help with|how (?:can|may) i (?:help|assist) you) (?:regarding|with|in) (?:billboard advertising|out-of-home advertising) sales\??$/i
const promotion =
  /^(?:billboard source offers (?:a range of|various) advertising options,? including bulletin, poster, (?:and digital billboard formats|digital billboard, static bulletin, and led)|our out-of-home \(ooh\) solutions ensure maximum impressions and daily effective circulation(?: \(dec\))?|choose from static bulletins, vinyl displays, trivision, and led options to suit your advertising needs)[.!]?$/i
const definition =
  /^(?:(?:a|an|the) )?(?:out[- ]of[- ]home(?: \(ooh\))?(?: advertising)?|ooh(?: advertising)?|billboards?|digital billboards?|static bulletins?|bulletins?|posters?|trivision|vinyl|impressions|daily effective circulation|dec|cpm|led)(?: \([^)]+\))? (?:(?:is|are) (?:a|an|the|defined as|(?:printed |outdoor |digital )?(?:advertisements|displays|signs|advertising|formats))|refers? to|stands? for|measures?|represents?|includes?|encompasses?)\b/i
const continuation =
  /^(?:it|these|they|this (?:format|type|form|metric)|these (?:formats|displays|ads)) (?:(?:is|are) (?:defined as|used to|designed to|a type of|a form of)|(?:can )?(?:include|includes|encompasses|provide|offer|display|allow|reach|help|measure|refers))\b/i
const personal =
  /\b(?:we|i|my|our|you|your|me|us|here|there|today|tomorrow)\b|[?$\d]/i

function glossary(text: string) {
  if (/^a sales call about billboard advertising[.!]?$/i.test(text)) return true
  const list = text.replace(/^terms include:?\s*/i, '')
  return (
    (list.match(terms)?.length ?? 0) >= 4 &&
    !/[\p{L}\p{N}]/u.test(list.replace(terms, '').replace(/\band\b/gi, ''))
  )
}

function repair(text: string) {
  let fixed = text.replace(/\bbill board source\b/gi, 'Billboard Source')
  if (
    /\b(?:crm|lead|contact record|pipeline|log (?:it|this)|account record)\b/i.test(
      fixed,
    )
  ) {
    fixed = fixed.replace(/(?<!\bin a )\bnut shell\b/gi, 'Nutshell')
  }
  if (
    !/\b(?:billboards?|advertising|bulletins?|posters?|out[- ]of[- ]home|OOH|CPM|impressions|O\.O\.H)\b/i.test(
      fixed,
    )
  )
    return fixed
  return fixed
    .replace(/\btry vision\b/gi, 'trivision')
    .replace(/\b(?:O\.O\.H|D\.E\.C|C\.P\.M|L\.E\.D)\b\.?/gi, (acronym) =>
      acronym.replaceAll('.', '').toUpperCase(),
    )
}

export type Reason =
  | 'interrupted'
  | 'noise'
  | 'assistant'
  | 'glossary'
  | 'lecture'
  | 'silence'
  | 'repetition'

function isDefinition(text: string, next = '', inLecture: boolean) {
  if (personal.test(text)) return false
  if (inLecture && continuation.test(text)) return true
  if (!definition.test(text)) return false
  if (
    inLecture ||
    /\((?:OOH|DEC|CPM|LED|daily effective circulation|out-of-home|cost per (?:mille|thousand))\)/i.test(
      text,
    )
  )
    return true
  return (
    !personal.test(next) && (definition.test(next) || continuation.test(next))
  )
}

function classify(
  sentences: string[],
  index: number,
  inLecture: boolean,
): Reason | undefined {
  const text = sentences[index]
  if (
    assistant.test(text) ||
    (/^(?:sure|certainly|of course)[!.]$/i.test(text) &&
      assistant.test(sentences[index + 1]))
  )
    return 'assistant'
  if (glossary(text)) return 'glossary'
  if (
    promotion.test(text) ||
    isDefinition(text, sentences[index + 1], inLecture)
  )
    return 'lecture'
}

export function cleanSpeech(
  raw: string,
  discard: (reason: Reason, fragment: string) => void,
) {
  const sentences = raw
    .trim()
    .split(/(?<!\b[A-Z]\.[A-Z]\.[A-Z]\.)(?<=[.!?])\s+|\r?\n+/i)
    .filter((text) => {
      if (!text) return false
      if (!noise.test(text)) return true
      discard('noise', text)
      return false
    })
    .map(repair)
  let lecture = false
  return sentences.filter((text, index) => {
    const reason = classify(sentences, index, lecture)
    lecture = reason === 'lecture'
    if (reason) discard(reason, text)
    return !reason
  })
}

export function partialText(raw: string) {
  if (noise.test(raw.trim())) return ''
  const chunks = raw
    .split(/(?=\S)(?<=[.!?]\s+)/)
    .filter((chunk) => !noise.test(chunk.trim()))
  const sentences = chunks.map((chunk) =>
    /[.!?]$/.test(chunk.trim()) ? chunk.trim() : '',
  )
  let lecture = false
  return chunks
    .filter((_, index) => {
      if (!sentences[index]) return true
      const reason = classify(sentences, index, lecture)
      lecture = reason === 'lecture'
      return !reason
    })
    .join('')
}
