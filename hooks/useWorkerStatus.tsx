'use client'

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode,
} from 'react'
import { clearPersistedIssueReport } from '@/lib/issue-report-storage'

export type WorkerActivity = 'available' | 'unavailable' | 'offline'

const WORKER_STATUS_CHANNEL = 'worker-status'

function isWorkerActivity(value: unknown): value is WorkerActivity {
  return value === 'available' || value === 'unavailable' || value === 'offline'
}

function readBroadcastStatus(event: MessageEvent): WorkerActivity | null {
  const status = (event.data as { status?: unknown } | null)?.status
  return isWorkerActivity(status) ? status : null
}

function openWorkerStatusChannel() {
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    return new BroadcastChannel(WORKER_STATUS_CHANNEL)
  } catch {
    return null
  }
}

function clearIssueReportWhenOffline(status: WorkerActivity) {
  if (status === 'offline') clearPersistedIssueReport()
}

async function fetchWorkerStatus(): Promise<WorkerActivity | null> {
  const response = await fetch('/api/taskrouter/worker-status', {
    cache: 'no-store',
  })
  if (response.status === 401) return null
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Failed to fetch status')
  return data.status || 'offline'
}

interface WorkerStatusContextType {
  status: WorkerActivity
  isLoading: boolean
  error: string | null
  isSessionExpired: boolean
  updateStatus: (status: WorkerActivity) => Promise<void>
  refresh: () => Promise<void>
  reconnect: () => void
}

const WorkerStatusContext = createContext<WorkerStatusContextType | null>(null)

/**
 * Hook to access worker status - must be used within WorkerStatusProvider
 */
export function useWorkerStatus(): WorkerStatusContextType {
  const context = useContext(WorkerStatusContext)
  if (!context) {
    throw new Error('useWorkerStatus must be used within WorkerStatusProvider')
  }
  return context
}

interface WorkerStatusProviderProps {
  children: ReactNode
}

/**
 * Provider that manages worker status state via polling
 */
export function WorkerStatusProvider({ children }: WorkerStatusProviderProps) {
  const [status, setStatusState] = useState<WorkerActivity>('offline')
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [isSessionExpired, setIsSessionExpired] = useState(false)
  const authFailedRef = useRef(false)
  const requestVersion = useRef(0)
  const updatingRef = useRef(false)
  const channelRef = useRef<BroadcastChannel | null>(null)

  /* ---------------------------------------------------- */
  /* Handle session expiration                            */
  /* ---------------------------------------------------- */
  const handleSessionExpired = useCallback(() => {
    if (authFailedRef.current) return
    authFailedRef.current = true
    setIsSessionExpired(true)
    setError('Session expired - please log in again')
    setIsLoading(false)
    clearPersistedIssueReport()
    // This tab cannot authenticate. It must not change another tab's worker.
    setStatusState('offline')
  }, [])

  /* ---------------------------------------------------- */
  /* Load current status                                  */
  /* ---------------------------------------------------- */
  const refresh = useCallback(async () => {
    if (authFailedRef.current || updatingRef.current) return
    const version = ++requestVersion.current

    try {
      const newStatus = await fetchWorkerStatus()
      if (version !== requestVersion.current) return

      if (newStatus === null) {
        handleSessionExpired()
        return
      }

      clearIssueReportWhenOffline(newStatus)
      setStatusState(newStatus)
      setError(null)
    } catch (err) {
      if (version !== requestVersion.current) return
      console.error('Failed to fetch worker status:', err)
      setError(err instanceof Error ? err.message : 'Unknown error')
    } finally {
      if (version === requestVersion.current) setIsLoading(false)
    }
  }, [handleSessionExpired])

  /* ---------------------------------------------------- */
  /* Update status                                        */
  /* ---------------------------------------------------- */
  const updateStatus = useCallback(
    async (newStatus: WorkerActivity) => {
      if (authFailedRef.current) {
        throw new Error('Session expired - please log in again')
      }

      // Ignore reads started before this explicit choice; do not poll mid-write.
      ++requestVersion.current
      updatingRef.current = true
      try {
        setIsLoading(true)
        setError(null)

        const res = await fetch('/api/taskrouter/worker-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: newStatus }),
        })
        const data = await res.json()

        if (res.status === 401) {
          handleSessionExpired()
          throw new Error('Session expired - please log in again')
        }

        if (!res.ok) {
          throw new Error(data.error || 'Failed to update status')
        }

        clearIssueReportWhenOffline(newStatus)
        setStatusState(newStatus)
        channelRef.current?.postMessage({ status: newStatus })
      } catch (err) {
        console.error('Failed to update worker status:', err)
        setError(err instanceof Error ? err.message : 'Unknown error')
        throw err
      } finally {
        updatingRef.current = false
        setIsLoading(false)
      }
    },
    [handleSessionExpired],
  )

  /* ---------------------------------------------------- */
  /* Manual reconnect                                     */
  /* ---------------------------------------------------- */
  const reconnect = useCallback(() => {
    authFailedRef.current = false
    setIsSessionExpired(false)
    setError(null)
    setIsLoading(true)

    void refresh()
  }, [refresh])

  /* ---------------------------------------------------- */
  /* Availability belongs to the rep, not a mounted tab.  */
  /* ---------------------------------------------------- */
  useEffect(() => {
    const requests = requestVersion
    const refreshVisible = () => {
      if (!document.hidden) void refresh()
    }
    const channel = openWorkerStatusChannel()
    channelRef.current = channel
    if (channel) {
      channel.onmessage = (event) => {
        const nextStatus = readBroadcastStatus(event)
        if (!nextStatus || authFailedRef.current || updatingRef.current) return
        ++requests.current
        clearIssueReportWhenOffline(nextStatus)
        setStatusState(nextStatus)
        setError(null)
      }
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh()
    const interval = setInterval(refreshVisible, 60_000)
    window.addEventListener('focus', refreshVisible)
    window.addEventListener('online', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      ++requests.current
      clearInterval(interval)
      channel?.close()
      if (channelRef.current === channel) channelRef.current = null
      window.removeEventListener('focus', refreshVisible)
      window.removeEventListener('online', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [refresh])

  const value: WorkerStatusContextType = {
    status,
    isLoading,
    error,
    isSessionExpired,
    updateStatus,
    refresh,
    reconnect,
  }

  return (
    <WorkerStatusContext.Provider value={value}>
      {children}
    </WorkerStatusContext.Provider>
  )
}
