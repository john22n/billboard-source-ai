// @vitest-environment jsdom
import React, { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMockupSession } from './useMockupSession'
import { useMockupStore } from '@/stores/mockupStore'

let root: Root | null = null

function Harness() {
  useMockupSession()
  return createElement('div')
}

async function mountHarness() {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(createElement(Harness))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sessionStorage.clear()
  useMockupStore.getState().clear()
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = null
  }
  document.body.replaceChildren()
  sessionStorage.clear()
  useMockupStore.getState().clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('clears drafts and stops polling after a confirmed 401 response', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ key: 'rep-1:100' }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', fetchMock)

  await mountHarness()
  expect(useMockupStore.getState().sessionKey).toBe('rep-1:100')
  useMockupStore.getState().setDraft('Highway 75 bulletin')

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(useMockupStore.getState().sessionKey).toBeNull()
  expect(useMockupStore.getState().draft).toBe('')
  expect(fetchMock).toHaveBeenCalledTimes(2)

  // No further interval or focus requests fire after confirmed session expiry.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(180_000)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('preserves drafts on transient 503 or network failures and keeps polling', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ key: 'rep-1:100' }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ key: 'rep-1:100' }))
  vi.stubGlobal('fetch', fetchMock)

  await mountHarness()
  useMockupStore.getState().setDraft('Keep this draft')

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(useMockupStore.getState().sessionKey).toBe('rep-1:100')
  expect(useMockupStore.getState().draft).toBe('Keep this draft')

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(useMockupStore.getState().draft).toBe('Keep this draft')

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(useMockupStore.getState().sessionKey).toBe('rep-1:100')
})
