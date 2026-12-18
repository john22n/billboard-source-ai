import { expect, test, vi } from 'vitest'

test('formats elapsed seconds without wrapping at an hour', async () => {
  const { formatDuration } = await vi.importActual<{
    formatDuration: (seconds: number) => string
  }>('../index')
  expect(formatDuration(65)).toBe('1:05')
  expect(formatDuration(3723)).toBe('62:03')
})
