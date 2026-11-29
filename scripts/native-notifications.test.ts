import { expect, test } from 'vitest'
import { assessDelivery } from './native-notifications.mjs'

test('native show is not proof of a visible banner', () => {
  const events = [
    { type: 'requested', title: 'test-lead', at: 10 },
    { type: 'show', title: 'test-lead', at: 11 },
  ]
  expect(assessDelivery(events, [], 'test-lead')).toEqual({
    requests: 1,
    nativeShowEvents: 1,
    visibleBanner: false,
  })
  expect(
    assessDelivery(
      events,
      [{ title: 'older-lead', visible: true }],
      'test-lead',
    ).visibleBanner,
  ).toBe(false)
  expect(
    assessDelivery(events, [{ title: 'test-lead', visible: true }], 'test-lead')
      .visibleBanner,
  ).toBe(true)
})
