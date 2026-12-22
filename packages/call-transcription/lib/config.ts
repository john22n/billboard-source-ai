import { aiModels } from '@/lib/ai-models'

export const speechRmsFloor = 0.005
export const sellerBrands = Object.freeze(['Billboard Source'])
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

export const liveSession = {
  type: 'transcription',
  audio: {
    input: {
      format: { type: 'audio/pcm', rate: 24000 },
      transcription: { ...hints, model: aiModels.transcription, delay: 'low' },
      noise_reduction: { type: 'near_field' },
      turn_detection: null,
    },
  },
} as const

export const fileOptions = {
  ...hints,
  model: aiModels.fileTranscription,
  response_format: 'json',
} as const
