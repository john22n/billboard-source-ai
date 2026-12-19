import { serverConfig } from '@/lib/config'

export interface MissedAttemptRouting {
  excludedWorkers: string[]
  attemptCount: number
  directFallbackOffered: boolean
  shouldOverflow: boolean
  nextTaskAttributes: Record<string, unknown>
}

export function computeMissedAttemptRouting(
  taskAttributes: Record<string, unknown>,
  workerSid?: string | null,
): MissedAttemptRouting {
  const previouslyExcluded = Array.isArray(taskAttributes.excluded_workers)
    ? (taskAttributes.excluded_workers as string[])
    : []
  const excludedWorkers = workerSid
    ? [...new Set([...previouslyExcluded, workerSid])]
    : [...previouslyExcluded]

  const attemptCount = excludedWorkers.length
  const directFallbackOffered = taskAttributes.direct_fallback_offered === true

  return {
    excludedWorkers,
    attemptCount,
    directFallbackOffered,
    shouldOverflow: attemptCount >= 2 || directFallbackOffered,
    nextTaskAttributes: {
      ...taskAttributes,
      excluded_workers: excludedWorkers,
      attempt_count: attemptCount,
    },
  }
}

function appendBypass(u: URL): URL {
  return serverConfig.app.addVercelBypassToken(u)
}

export function buildOverflowRedirectTwiml(
  appUrl: string,
  params: {
    taskSid?: string | null
    workspaceSid?: string | null
    callSid?: string | null
    callerFrom?: string | null
  },
): string {
  const overflowUrl = new URL(`${appUrl}/api/taskrouter/overflow`)
  if (params.taskSid) overflowUrl.searchParams.set('taskSid', params.taskSid)
  if (params.workspaceSid)
    overflowUrl.searchParams.set('workspaceSid', params.workspaceSid)
  if (params.callSid) overflowUrl.searchParams.set('callSid', params.callSid)
  if (params.callerFrom)
    overflowUrl.searchParams.set('callerFrom', params.callerFrom)
  appendBypass(overflowUrl)

  const escaped = overflowUrl.toString().replace(/&/g, '&amp;')
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Redirect method="POST">${escaped}</Redirect>
</Response>`
}

export function buildRequeueTwiml(
  appUrl: string,
  nextTaskAttributes: Record<string, unknown>,
): string {
  const waitUrlObj = new URL(`${appUrl}/api/taskrouter/wait`)
  waitUrlObj.searchParams.set('retry', 'true')
  appendBypass(waitUrlObj)

  const enqueueActionUrlObj = appendBypass(
    new URL(`${appUrl}/api/taskrouter/enqueue-complete`),
  )

  const escapedWaitUrl = waitUrlObj.toString().replace(/&/g, '&amp;')
  const escapedEnqueueActionUrl = enqueueActionUrlObj
    .toString()
    .replace(/&/g, '&amp;')
  const workflowSid = serverConfig.taskRouter.requireWorkflowSid()

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Enqueue workflowSid="${workflowSid}"
           action="${escapedEnqueueActionUrl}"
           method="POST"
           waitUrl="${escapedWaitUrl}"
           waitUrlMethod="POST">
    <Task>${JSON.stringify(nextTaskAttributes)}</Task>
  </Enqueue>
</Response>`
}
