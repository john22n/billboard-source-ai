import { aiModels } from '@/lib/ai-models'
import type { TranscriptItem } from '@/types/sales-call'

export const speechRmsFloor = 0.005
export const sellerBrands = Object.freeze(['Billboard Source'])
const sellerPattern = sellerBrands.join('|')
const sellerMention = new RegExp(`\\b(?:${sellerPattern})\\b`, 'i')
export const bareBrand = new RegExp(`^(?:${sellerPattern})[.!?,]*$`, 'i')

export function normalizeSeller(text: string) {
  return text.replace(/\bbill\s+board\s+source\b/gi, sellerBrands[0])
}

export function mentionsSeller(text: string) {
  return sellerMention.test(normalizeSeller(text.replace(/[^a-z0-9]+/gi, ' ')))
}

export const keywords = [
  ...sellerBrands,
  'Nutshell',
  'bulletin',
  'poster',
  'digital billboard',
  'static bulletin',
  'out-of-home',
  'OOH',
  'CPM',
  'impressions',
  'DEC',
  'daily effective circulation',
  'vinyl',
  'trivision',
  'LED',
]

type RecognitionHints = {
  keywords: string[]
  languages: string[]
  prompt?: never
  language?: never
}
const hints: RecognitionHints = { keywords, languages: ['en'] }

export type Speaker = NonNullable<TranscriptItem['speaker']>

export function liveSession(speaker: Speaker) {
  return {
    type: 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: 24000 },
        transcription: {
          ...hints,
          model: aiModels.transcription,
          delay: 'low',
        },
        noise_reduction: speaker === 'caller' ? null : { type: 'near_field' },
        turn_detection: null,
      },
    },
  } as const
}

export const fileOptions = {
  ...hints,
  model: aiModels.fileTranscription,
  response_format: 'json',
} as const
