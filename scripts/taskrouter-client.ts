import twilio from 'twilio'

export const client = twilio()
export const WORKSPACE_SID = process.env.TASKROUTER_WORKSPACE_SID!
