export const aiModels = {
  text: 'gpt-6-luna',
  mockup: 'gpt-5.4-mini',
  image: 'gpt-image-2.5-sunburst',
  transcription: 'gpt-live-transcribe',
  fileTranscription: 'gpt-transcribe',
  embedding: 'text-embedding-3-small',
} as const

export const textProviderOptions = {
  openai: { reasoningEffort: 'none' },
} as const
