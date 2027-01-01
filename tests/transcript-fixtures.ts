export const greeting = 'Welcome to Billboard Source. What market do you need?'
export const market =
  'Dallas, Texas for three months. My name is Robin. J-A-Y, L.E.D. billboards, $5,000,'
export const correction = '$5,000. Actually $7,500.'
export const interruptedDialogue = `Sales Rep: ${greeting}\nCaller: ${market}\nSales Rep: Yes.\nCaller: ${correction}`

export function mediaSentences(fragments: [number, string, number, number][]) {
  return fragments.map(
    ([mediaChannel, transcript, start, end], sentenceIndex) => ({
      sid: `GX${sentenceIndex}`,
      sentenceIndex,
      mediaChannel,
      transcript,
      startTime: String(start),
      endTime: String(end),
    }),
  )
}
