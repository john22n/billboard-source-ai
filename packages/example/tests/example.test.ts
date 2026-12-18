import { expect, test } from 'vitest'
import { formatDuration } from '../index'

test('formats elapsed seconds without wrapping at an hour', () => {
  expect(formatDuration(65)).toBe('1:05')
  expect(formatDuration(3723)).toBe('62:03')
})
