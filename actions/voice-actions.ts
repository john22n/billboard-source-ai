'use server'

import { createOpenAI } from '@ai-sdk/openai'
import { generateText, streamText, Output } from 'ai'
import { z } from 'zod'
import OpenAI from 'openai'
import { serverConfig } from '@/lib/config'
import { getSession } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { aiModels, textProviderOptions } from '@/lib/ai-models'
import { transcribeRecordedCall } from '@/packages/call-transcription/server'

const MAX_TEXT = 100_000
const MAX_BASE64_AUDIO = Math.ceil((25 * 1024 * 1024 * 4) / 3) + 4
const textSchema = z.string().max(MAX_TEXT)
const audioInputSchema = z.object({
  audioBase64: z.string().min(1).max(MAX_BASE64_AUDIO).base64(),
  filename: z.string().min(1).max(255),
})
const messagesSchema = z
  .array(
    z.object({
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string(),
    }),
  )
  .max(100)

function prepareAudioFile(audioBase64: string, filename: string) {
  const input = audioInputSchema.safeParse({ audioBase64, filename })
  if (!input.success) return { error: 'Invalid audio input' } as const
  const buffer = Buffer.from(input.data.audioBase64, 'base64')
  if (buffer.byteLength > 25 * 1024 * 1024) {
    return { error: 'Input too large' } as const
  }
  return {
    file: new File([buffer], input.data.filename, { type: 'audio/wav' }),
  }
}

function parseMessages(
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
) {
  const input = messagesSchema.safeParse(messages)
  if (!input.success) return null
  const totalLength = input.data.reduce(
    (total, message) => total + message.content.length,
    0,
  )
  return totalLength <= MAX_TEXT ? input.data : null
}

async function authorizeAIAction() {
  const session = await getSession()
  if (!session?.userId)
    return { success: false, error: 'Unauthorized' } as const
  const attempt = await rateLimit('ai-actions', session.userId, 20, 60)
  if (!attempt.allowed) {
    return { success: false, error: 'Rate limit exceeded' } as const
  }
  return null
}

let openaiClient: OpenAI | null = null

function getOpenAIClient() {
  openaiClient ??= new OpenAI({
    apiKey: serverConfig.openai.requireApiKey(),
  })
  return openaiClient
}

function getOpenAIProvider() {
  return createOpenAI({
    apiKey: serverConfig.openai.requireApiKey(),
  })
}

export async function generateTextResponse(prompt: string) {
  try {
    const denied = await authorizeAIAction()
    if (denied) return denied
    const input = textSchema.safeParse(prompt)
    if (!input.success) return { success: false, error: 'Input too large' }
    const { text } = await generateText({
      model: getOpenAIProvider()(aiModels.text),
      providerOptions: textProviderOptions,
      prompt: input.data,
    })

    return {
      success: true,
      text,
    }
  } catch {
    console.error('Error generating text')
    return {
      success: false,
      error: 'Request failed',
    }
  }
}

export async function streamTextResponse(prompt: string) {
  try {
    const denied = await authorizeAIAction()
    if (denied) return denied
    const input = textSchema.safeParse(prompt)
    if (!input.success) return { success: false, error: 'Input too large' }
    const result = await streamText({
      model: getOpenAIProvider()(aiModels.text),
      providerOptions: textProviderOptions,
      prompt: input.data,
    })

    return result.toTextStreamResponse()
  } catch {
    console.error('Error streaming text')
    return { success: false, error: 'Request failed' }
  }
}

export async function generateStructuredResponse(prompt: string) {
  try {
    const denied = await authorizeAIAction()
    if (denied) return denied
    const input = textSchema.safeParse(prompt)
    if (!input.success) return { success: false, error: 'Input too large' }
    const { output } = await generateText({
      model: getOpenAIProvider()(aiModels.text),
      output: Output.object({
        schema: z.object({
          summary: z.string().describe('A brief summary of the response'),
          keyPoints: z
            .array(z.string())
            .describe('Key points from the conversation'),
          sentiment: z
            .enum(['positive', 'neutral', 'negative'])
            .describe('Overall sentiment'),
        }),
      }),
      prompt: input.data,
      providerOptions: textProviderOptions,
    })

    return {
      success: true,
      data: output,
    }
  } catch {
    console.error('Error generating structured response')
    return {
      success: false,
      error: 'Request failed',
    }
  }
}

export async function transcribeAudio(
  audioBase64: string,
  filename: string = 'audio.wav',
) {
  try {
    const denied = await authorizeAIAction()
    if (denied) return denied
    const prepared = prepareAudioFile(audioBase64, filename)
    if ('error' in prepared) return { success: false, error: prepared.error }

    const transcription = await transcribeRecordedCall(
      prepared.file,
      (options) => getOpenAIClient().audio.transcriptions.create(options),
    )

    return {
      success: true,
      ...transcription,
    }
  } catch {
    console.error('Error transcribing audio')
    return {
      success: false,
      error: 'Request failed',
    }
  }
}

export async function chatCompletion(
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
) {
  try {
    const denied = await authorizeAIAction()
    if (denied) return denied
    const input = parseMessages(messages)
    if (!input) {
      return { success: false, error: 'Input too large' }
    }
    const { text } = await generateText({
      model: getOpenAIProvider()(aiModels.text),
      providerOptions: textProviderOptions,
      allowSystemInMessages: true,
      messages: input.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    })

    return {
      success: true,
      response: text,
    }
  } catch {
    console.error('Error in chat completion')
    return {
      success: false,
      error: 'Request failed',
    }
  }
}
