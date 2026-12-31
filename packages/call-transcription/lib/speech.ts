import { keywords, normalizeSeller } from './config'

const terms = new RegExp(
  `\\b(?:${keywords.join('|').replaceAll('-', ' ')}|billboard advertising|billboard)s?\\b`,
  'gi',
)
const noise =
  /^(?:[^\p{L}\p{N}]*|\[(?:blank[_ ]audio|silence|music|inaudible)\])$/iu
const assistant =
  /^(?:what do you need help with|how (?:can|may) i (?:help|assist) you) (?:regarding|with|in) (?:billboard advertising|out-of-home advertising) sales\??$/i
const promotion =
  /^(?:billboard source offers (?:a range of|various) advertising options,? including bulletin, poster, (?:and digital billboard formats|digital billboard, static bulletin, and led)|our out-of-home \(ooh\) solutions ensure maximum impressions and daily effective circulation(?: \(dec\))?|choose from static bulletins, vinyl displays, trivision, and led options to suit your advertising needs)[.!]?$/i
const definition =
  /^(?:(?:a|an|the) )?(?:out[- ]of[- ]home(?: \(ooh\))?(?: advertising)?|ooh(?: advertising)?|billboards?|digital billboards?|static bulletins?|bulletins?|posters?|trivision|vinyl|impressions|daily effective circulation|dec|cpm|led)(?: \([^)]+\))? (?:(?:is|are) (?:defined as|(?:(?:a|an|the) )?(?:(?:type|form|kind) of|(?:printed |outdoor |digital |large )*(?:advertisements?|displays?|signs?|advertising|formats?|medium|metric|number of)))|refers? to|stands? for|measures?|represents?|includes?|encompasses?)\b/i
const continuation =
  /^(?:it|these|they|this (?:format|type|form|metric)|these (?:formats|displays|ads)) (?:(?:is|are) (?:defined as|used to|designed to|a type of|a form of)|(?:can )?(?:include|includes|encompasses|provide|offer|display|allow|reach|help|measure|refers))\b/i
const personal =
  /\b(?:we|i|my|our|you|your|me|us|here|there|today|tomorrow)\b|[?$\d]/i

function glossary(text: string) {
  if (text.endsWith('?')) return false
  if (/^a sales call about billboard advertising[.!]?$/i.test(text)) return true
  const list = text
    .replace(/^terms include:?\s*/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(?:and (?:much )?more|etc|and so on)\s*$/i, '')
  return (
    (list.match(terms)?.length ?? 0) >= 4 &&
    !/[\p{L}\p{N}]/u.test(list.replace(terms, '').replace(/\band\b/gi, ''))
  )
}

function repair(text: string) {
  let fixed = normalizeSeller(text)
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
    .replace(
      /\btry vision(?=\s+(?:billboards?|bulletins?|displays?|panels?|formats?)\b)/gi,
      'trivision',
    )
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

function boilerplate(text: string, next: string): Reason | undefined {
  if (noise.test(text)) return 'noise'
  if (
    assistant.test(text) ||
    (/^(?:sure|certainly|of course)[!.]$/i.test(text) && assistant.test(next))
  )
    return 'assistant'
  if (glossary(text)) return 'glossary'
  if (promotion.test(text)) return 'lecture'
}

export function sentences(raw: string, verbatim = false) {
  const parts = raw
    .trim()
    .split(/(?<!\b[A-Z]\.[A-Z]\.[A-Z]\.)(?<=[.!?])\s+|\r?\n+/i)
    .filter(Boolean)
  return verbatim ? parts : parts.map(repair)
}

type Sentence = {
  readonly text: string
  readonly speaker?: string
  boilerplateCheck?: { next: string; reason?: Reason }
  definitionCheck?: { next: string; inLecture: boolean; matches: boolean }
}

function nextText(items: Sentence[], index: number) {
  const next = items[index + 1]
  return next && next.speaker === items[index].speaker ? next.text : ''
}

export function cleanSpeech<T extends Sentence>(
  items: T[],
  discard?: (item: T, reason: Reason) => void,
  continuing = false,
) {
  const candidates = items.filter((item, index) => {
    const next = nextText(items, index)
    if (item.boilerplateCheck?.next !== next)
      item.boilerplateCheck = { next, reason: boilerplate(item.text, next) }
    const { reason } = item.boilerplateCheck
    if (reason) discard?.(item, reason)
    return !reason
  })
  let lecture: T | undefined
  const speech = candidates.filter((item, index) => {
    const inLecture =
      index === 0 ? continuing : !!lecture && lecture.speaker === item.speaker
    const next = nextText(candidates, index)
    if (
      item.definitionCheck?.next !== next ||
      item.definitionCheck.inLecture !== inLecture
    )
      item.definitionCheck = {
        next,
        inLecture,
        matches: isDefinition(item.text, next, inLecture),
      }
    if (item.definitionCheck.matches) {
      lecture = item
      discard?.(item, 'lecture')
      return false
    }
    lecture = undefined
    return true
  })
  return { speech, lecture }
}

export function partialText(raw: string, continuing: boolean) {
  const chunks = raw.split(/(?=\S)(?<=[.!?]\s+)/)
  const suffix = /[.!?]\s*$/.test(raw) ? '' : (chunks.pop() ?? '')
  const complete = chunks.map((chunk) => ({ chunk, text: chunk.trim() }))
  const { speech } = cleanSpeech(complete, undefined, continuing)
  return (
    speech.map(({ chunk }) => chunk).join('') +
    (noise.test(suffix.trim()) ? '' : suffix)
  )
}
