import {
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import type { Brand, MockupImage } from './state'

export type WizardReply = UIMessage<{
  image: MockupImage | null
  brand: Brand | null
}>

export function replyText(message: WizardReply | undefined) {
  const text = (message?.parts ?? []).filter((part) => part.type === 'text')
  const answer = text.filter(
    (part) => part.providerMetadata?.openai?.phase === 'final_answer',
  )
  return (answer.some((part) => part.text.trim()) ? answer : text)
    .map((part) => part.text)
    .join('')
}

export async function readWizardReply(
  body: ReadableStream<Uint8Array>,
  onUpdate: (message: WizardReply) => void = () => {},
) {
  let message: WizardReply | undefined
  for await (const update of readUIMessageStream<WizardReply>({
    stream: uiMessageChunks(body),
    terminateOnError: true,
  })) {
    message = update
    onUpdate(update)
  }
  return message
}

function uiMessageChunks(body: ReadableStream<Uint8Array>) {
  return parseJsonEventStream({
    stream: body,
    schema: uiMessageChunkSchema,
  }).pipeThrough(
    new TransformStream<
      | { success: true; value: UIMessageChunk }
      | { success: false; error: Error },
      UIMessageChunk
    >({
      transform(part, controller) {
        if (!part.success) throw part.error
        controller.enqueue(part.value)
      },
    }),
  )
}
