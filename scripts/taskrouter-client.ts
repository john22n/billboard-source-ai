import twilio from 'twilio'

export const workspaceSid = process.env.TASKROUTER_WORKSPACE_SID
if (!workspaceSid) throw new Error('TASKROUTER_WORKSPACE_SID is required')
if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
  throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
}

const client = twilio()
export const taskRouterWorkspace = client.taskrouter.v1.workspaces(workspaceSid)
export const voiceCalls = client.calls

export function reportDiagnosticFailure(error: unknown) {
  console.error(
    '❌ Error:',
    error instanceof Error ? error.message : String(error),
  )
  process.exitCode = 1
}

export function fetchConfiguredWorkflow() {
  const workflowSid = process.env.TASKROUTER_WORKFLOW_SID
  if (!workflowSid) throw new Error('TASKROUTER_WORKFLOW_SID is required')
  return taskRouterWorkspace.workflows(workflowSid).fetch()
}
