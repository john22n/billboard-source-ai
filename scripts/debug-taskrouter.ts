import { taskRouterWorkspace } from './taskrouter-client'

const workflowSid = process.env.TASKROUTER_WORKFLOW_SID
if (!workflowSid) throw new Error('TASKROUTER_WORKFLOW_SID is required')

async function debug(workflowSid: string) {
  console.log('═══════════════════════════════════════════')
  console.log('📋 WORKFLOW ASSIGNMENT CALLBACK')
  console.log('═══════════════════════════════════════════')

  const workflow = await taskRouterWorkspace.workflows(workflowSid).fetch()

  console.log('Assignment Callback URL:', workflow.assignmentCallbackUrl)
  console.log('Task Reservation Timeout:', workflow.taskReservationTimeout)

  console.log('\n═══════════════════════════════════════════')
  console.log('📋 AVAILABLE WORKERS')
  console.log('═══════════════════════════════════════════')

  const workers = await taskRouterWorkspace.workers.list({ available: 'true' })

  console.log(`Available workers: ${workers.length}`)
  for (const worker of workers) {
    const attrs = JSON.parse(worker.attributes || '{}')
    console.log(`  - ${worker.friendlyName}`)
    console.log(`    Email: ${attrs.email}`)
    console.log(`    Contact URI: ${attrs.contact_uri}`)
    console.log(`    Activity: ${worker.activityName} (${worker.activitySid})`)
  }

  console.log('\n═══════════════════════════════════════════')
  console.log('📋 ACTIVITIES')
  console.log('═══════════════════════════════════════════')

  const activities = await taskRouterWorkspace.activities.list()

  for (const activity of activities) {
    console.log(
      `  ${activity.friendlyName}: available=${activity.available} (${activity.sid})`,
    )
  }

  console.log('\n═══════════════════════════════════════════')
  console.log('📋 RECENT EVENTS (last 10)')
  console.log('═══════════════════════════════════════════')

  const events = await taskRouterWorkspace.events.list({ limit: 10 })

  for (const event of events) {
    console.log(`  ${event.eventType} - ${event.eventDateMs}`)
    console.log(
      `    Data: ${JSON.stringify(event.eventData).substring(0, 100)}...`,
    )
  }
}

debug(workflowSid)
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error:', err)
    process.exit(1)
  })
