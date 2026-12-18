// @vitest-environment jsdom
import React, { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkerStatusProvider, useWorkerStatus } from './useWorkerStatus'
import { useAutoLogout } from './useAutoLogout'

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock('@/lib/issue-report-storage', () => ({
  clearPersistedIssueReport: vi.fn(),
}))
vi.mock('@/stores/mockupStore', () => ({ clearMockupSession: vi.fn() }))

let worker = 'available'
const roots: Root[] = []
const tabs: Record<string, ReturnType<typeof useWorkerStatus>> = {}
const sessionIssuedAt = Math.floor(Date.now() / 1000)
function Probe({ id }: { id: string }) {
  const status = useWorkerStatus()
  useEffect(() => {
    tabs[id] = status
  }, [id, status])
  useAutoLogout(sessionIssuedAt)
  return createElement('output', null, status.status)
}
async function openTab(id: string) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () =>
    root.render(
      createElement(WorkerStatusProvider, null, createElement(Probe, { id })),
    ),
  )
}
beforeEach(() => {
  worker = 'available'
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'POST')
        worker = JSON.parse(String(options.body)).status
      return { ok: true, status: 200, json: async () => ({ status: worker }) }
    }),
  )
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: vi.fn((_url: string, body: string) => {
      worker = JSON.parse(body).status
      return true
    }),
  })
})
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()))
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('preserves shared availability on mount and page exit and reads changes from other tabs', async () => {
  await openTab('first')
  expect(tabs.first.status).toBe('available')
  await openTab('second')
  expect(worker).toBe('available')
  window.dispatchEvent(new Event('pagehide'))
  expect(worker).toBe('available')
  await act(async () => tabs.second.updateStatus('unavailable'))
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(tabs.first.status).toBe('unavailable')
  await act(async () => tabs.second.updateStatus('offline'))
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(tabs.first.status).toBe('offline')
})

it('preserves availability during a service outage and recovers on focus without signing in', async () => {
  await openTab('first')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(fetch).mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'Service unavailable' }), {
      status: 503,
    }),
  )
  await act(async () => tabs.first.refresh())
  expect(tabs.first.isSessionExpired).toBe(false)
  expect(tabs.first.status).toBe('available')
  expect(tabs.first.error).toBe('Service unavailable')
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(tabs.first.error).toBeNull()
  expect(worker).toBe('available')
})

it('marks a genuinely unauthorized tab expired without writing to shared availability', async () => {
  await openTab('first')
  vi.mocked(fetch).mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
  )
  await act(async () => tabs.first.refresh())
  expect(tabs.first.isSessionExpired).toBe(true)
  expect(tabs.first.status).toBe('offline')
  expect(worker).toBe('available')
})

it('does not let an older read overwrite a successful availability change', async () => {
  await openTab('first')
  let finishRead!: (response: Response) => void
  vi.mocked(fetch).mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finishRead = resolve
    }),
  )
  let read!: Promise<void>
  await act(async () => {
    read = tabs.first.refresh()
  })
  await act(async () => tabs.first.updateStatus('unavailable'))
  await act(async () => {
    finishRead(new Response(JSON.stringify({ status: 'available' })))
    await read
  })
  expect(tabs.first.status).toBe('unavailable')
  expect(worker).toBe('unavailable')
})

it('polls worker status every 60 seconds while visible, skips hidden tabs, and refreshes on focus, online, and visibility', async () => {
  vi.useFakeTimers()
  const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
  let isHidden = false
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => isHidden,
  })
  try {
    await openTab('first')
    expect(fetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_999)
    })
    expect(fetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(fetch).toHaveBeenCalledTimes(2)

    isHidden = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(fetch).toHaveBeenCalledTimes(2)

    isHidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(fetch).toHaveBeenCalledTimes(3)

    await act(async () => {
      window.dispatchEvent(new Event('online'))
      await Promise.resolve()
    })
    expect(fetch).toHaveBeenCalledTimes(4)

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
    })
    expect(fetch).toHaveBeenCalledTimes(5)
  } finally {
    if (hiddenDescriptor) {
      Object.defineProperty(document, 'hidden', hiddenDescriptor)
    } else {
      delete (document as unknown as Record<string, unknown>).hidden
    }
    vi.useRealTimers()
  }
})

it('makes no periodic or event refreshes after a 401 expires the session', async () => {
  vi.useFakeTimers()
  try {
    await openTab('first')
    expect(fetch).toHaveBeenCalledTimes(1)

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(tabs.first.isSessionExpired).toBe(true)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000)
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})
