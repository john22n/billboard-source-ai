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
    assessDelivery(events, [{ observedTitles: ['older-lead'] }], 'test-lead')
      .visibleBanner,
  ).toBe(false)
  expect(
    assessDelivery(events, [{ observedTitles: ['test-lead'] }], 'test-lead')
      .visibleBanner,
  ).toBe(true)
})

test.each([
  ['AMP MAC TEST — control-20261129-extra', false],
  ['Previous AMP MAC TEST — control-20261129', false],
  ['AMP MAC TEST — control-20261129', true],
] as const)(
  'matches the observed native title exactly: %s',
  (observedTitle, visible) => {
    const title = 'AMP MAC TEST — control-20261129'
    expect(
      assessDelivery(
        [],
        [{ observedTitles: ['Google Chrome', observedTitle] }],
        title,
      ).visibleBanner,
    ).toBe(visible)
  },
)

test('legacy samples without observed identity are not banner evidence', () => {
  expect(
    assessDelivery([], [{ title: 'test-lead', visible: true }], 'test-lead')
      .visibleBanner,
  ).toBe(false)
})
