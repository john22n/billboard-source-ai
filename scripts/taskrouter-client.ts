import twilio from 'twilio'

const workspaceSid = process.env.TASKROUTER_WORKSPACE_SID
if (!workspaceSid) throw new Error('TASKROUTER_WORKSPACE_SID is required')

export const taskRouterWorkspace =
  twilio().taskrouter.v1.workspaces(workspaceSid)
