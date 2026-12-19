import { z } from 'zod'
import type { CreativeAttachment } from './attachments'
import { mockupPage } from './formats'

export const MAX_MESSAGES = 80
export const chatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().max(4000),
})
export type ChatMessage = z.infer<typeof chatMessageSchema>

export const brandSchema = z.object({
  website: z.string().max(2000),
  logo: z.string().max(410_000).nullable(),
  receipt: z.string().max(6000).nullable(),
})
export type Brand = z.infer<typeof brandSchema>

export const imageSchema = z.object({
  id: z.string().uuid(),
  advertiser: z.string().max(2000),
  dataUrl: z.string().max(2_800_000).startsWith('data:image/jpeg;base64,'),
  posterDataUrl: z
    .string()
    .max(1_500_000)
    .startsWith('data:image/jpeg;base64,')
    .optional(),
  backdropDataUrl: z
    .string()
    .max(200_000)
    .startsWith('data:image/jpeg;base64,')
    .optional(),
  receipt: z.string().max(6000),
})
export type MockupImage = z.infer<typeof imageSchema>

export function mockupFiles(image: MockupImage) {
  return image.posterDataUrl
    ? [
        {
          label: 'Bulletin',
          dataUrl: image.dataUrl,
          name: `billboard-bulletin-${image.id}.jpg`,
          dimensions: mockupPage,
        },
        {
          label: 'Poster',
          dataUrl: image.posterDataUrl,
          name: `billboard-poster-${image.id}.jpg`,
          dimensions: mockupPage,
        },
      ]
    : [
        {
          label: 'Selected mockup',
          dataUrl: image.dataUrl,
          name: `billboard-concept-${image.id}.jpg`,
          dimensions: { width: 1536, height: 1024 },
        },
      ]
}

export function imageReceiptData(
  image: Pick<MockupImage, 'dataUrl' | 'posterDataUrl' | 'backdropDataUrl'>,
) {
  if (image.backdropDataUrl)
    return JSON.stringify([
      image.dataUrl,
      image.posterDataUrl,
      image.backdropDataUrl,
    ])
  return image.posterDataUrl
    ? JSON.stringify([image.dataUrl, image.posterDataUrl])
    : image.dataUrl
}

export type LeadTarget = {
  id: number
  name: string
  advertiser: string
  receipt?: string
}

export const WIZARD_ERROR =
  'The wizard could not respond. Your conversation and selected image are unchanged. Please try again.'
export const MOCKUP_READY =
  'Your mockup is ready. Check every word before sharing, then tell me what you’d like to change.'
export type MockupState = {
  messages: ChatMessage[]
  attachments: CreativeAttachment[]
  brand: Brand | null
  image: MockupImage | null
  lastLead: (LeadTarget & { image?: MockupImage }) | null
  attachmentFailed: boolean
}

export function restart(): MockupState {
  return {
    messages: [],
    attachments: [],
    brand: null,
    image: null,
    lastLead: null,
    attachmentFailed: false,
  }
}

export const START_COMMAND = /^(start|start mockup)[.!]?$/i

export function leadFormContext(lead: Record<string, unknown> = {}) {
  const value = (key: string) =>
    typeof lead[key] === 'string' && lead[key].trim() ? lead[key].trim() : ''
  const facts = [
    ['Advertiser', value('entityName')],
    ['Website', value('website')],
    ['Goal', value('billboardPurpose')],
    [
      'Market',
      ['targetCity', 'state', 'targetArea', 'targetAudience']
        .map(value)
        .filter(Boolean)
        .join(', '),
    ],
    ['Focus', value('accomplishDetails')],
    ['Board type', value('boardType')],
  ].filter(([, fact]) => fact)
  return facts
    .map(([label, fact]) => `${label}: ${fact}`)
    .join('\n')
    .slice(0, 8000)
}

export function sameAdvertiser(a: string, b: string) {
  const normalize = (s: string) =>
    s.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
  return !!normalize(a) && normalize(a) === normalize(b)
}
