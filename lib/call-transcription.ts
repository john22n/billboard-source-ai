import { aiModels } from './ai-models'

export const callGlossary =
  'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.'

// Shared by token creation and the browser's session update.
export const callTranscriptionOptions = {
  model: aiModels.transcription,
  language: 'en',
  prompt: `A sales call about billboard advertising. Terms include ${callGlossary}`,
}
