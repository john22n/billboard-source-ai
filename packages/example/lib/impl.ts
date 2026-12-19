export function splitDuration(totalSeconds: number) {
  return { minutes: Math.floor(totalSeconds / 60), seconds: totalSeconds % 60 }
}
