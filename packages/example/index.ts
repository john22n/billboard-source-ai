import { splitDuration } from './lib/impl'

export function formatDuration(totalSeconds: number) {
  const { minutes, seconds } = splitDuration(totalSeconds)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
