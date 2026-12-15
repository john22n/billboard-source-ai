import { aiModels } from './ai-models'

// Shared by token creation and the browser's session update.
// Avoid vocabulary prompts: the transcriber can repeat them as speech.
export const callTranscriptionOptions = {
  model: aiModels.transcription,
  language: 'en',
}
