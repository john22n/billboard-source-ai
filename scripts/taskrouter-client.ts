import twilio from 'twilio'

const workspaceSid = process.env.TASKROUTER_WORKSPACE_SID
if (!workspaceSid) throw new Error('TASKROUTER_WORKSPACE_SID is required')

const client = twilio()
export const taskRouterWorkspace = client.taskrouter.v1.workspaces(workspaceSid)
export const voiceCalls = client.calls
