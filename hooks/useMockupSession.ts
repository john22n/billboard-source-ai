'use client'

import { useEffect } from 'react'
import { useMockupStore } from '@/stores/mockupStore'

async function fetchMockupSession(): Promise<
  | { status: 'ok'; key: string }
  | { status: 'unauthorized' }
  | { status: 'error' }
> {
  try {
    const response = await fetch('/api/mockup/session', { cache: 'no-store' })
    if (response.status === 401) return { status: 'unauthorized' }
    if (!response.ok) return { status: 'error' }
    const session = await response.json()
    return { status: 'ok', key: session.key }
  } catch {
    /* A temporary network outage is not logout. */
    return { status: 'error' }
  }
}

export function useMockupSession() {
  useEffect(() => {
    let active = true
    let interval: ReturnType<typeof setInterval> | undefined
    const stopPolling = () => {
      active = false
      clearInterval(interval)
      interval = undefined
      window.removeEventListener('focus', check)
    }
    const check = async () => {
      if (!active) return
      const result = await fetchMockupSession()
      if (!active) return
      if (result.status === 'unauthorized') {
        stopPolling()
        useMockupStore.getState().clear()
        return
      }
      if (result.status === 'ok')
        useMockupStore.getState().initialize(result.key)
    }
    interval = setInterval(check, 60_000)
    window.addEventListener('focus', check)
    void check()
    const channel =
      typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('billboard-mockup-logout')
        : null
    if (channel) channel.onmessage = () => useMockupStore.getState().clear()
    return () => {
      stopPolling()
      channel?.close()
    }
  }, [])
}
