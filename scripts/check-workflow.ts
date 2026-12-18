import { taskRouterWorkspace } from './taskrouter-client'

const WORKFLOW_SID = process.env.TASKROUTER_WORKFLOW_SID!

async function checkWorkflow() {
  console.log('═══════════════════════════════════════════')
  console.log('📋 WORKFLOW CONFIGURATION')
  console.log('═══════════════════════════════════════════')

  const workflow = await taskRouterWorkspace.workflows(WORKFLOW_SID).fetch()

  console.log('Name:', workflow.friendlyName)
  console.log('Assignment Callback URL:', workflow.assignmentCallbackUrl)
  console.log(
    'Fallback Assignment Callback URL:',
    workflow.fallbackAssignmentCallbackUrl,
  )
  console.log('Task Reservation Timeout:', workflow.taskReservationTimeout)
  console.log('\nConfiguration:')
  console.log(JSON.stringify(JSON.parse(workflow.configuration), null, 2))

  console.log('\n═══════════════════════════════════════════')
  console.log('📋 TASK QUEUES')
  console.log('═══════════════════════════════════════════')

  const queues = await taskRouterWorkspace.taskQueues.list()

  for (const queue of queues) {
    console.log(`\n${queue.friendlyName} (${queue.sid})`)
    console.log(`  Target Workers: ${queue.targetWorkers}`)
    console.log(`  Reservation Activity SID: ${queue.reservationActivitySid}`)
    console.log(`  Assignment Activity SID: ${queue.assignmentActivitySid}`)

    const realtime = await taskRouterWorkspace
      .taskQueues(queue.sid)
      .realTimeStatistics()
      .fetch()

    console.log(`  Eligible Workers: ${realtime.totalEligibleWorkers}`)
    console.log(`  Available Workers: ${realtime.totalAvailableWorkers}`)
  }
}

checkWorkflow()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error:', err.message)
    process.exit(1)
  })
