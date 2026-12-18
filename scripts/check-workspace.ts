import { client, WORKSPACE_SID } from './taskrouter-client'

async function checkWorkspace() {
  console.log('═══════════════════════════════════════════')
  console.log('📋 WORKSPACE CONFIGURATION')
  console.log('═══════════════════════════════════════════')

  const workspace = await client.taskrouter.v1.workspaces(WORKSPACE_SID).fetch()

  console.log('Name:', workspace.friendlyName)
  console.log('SID:', workspace.sid)
  console.log('Event Callback URL:', workspace.eventCallbackUrl)
  console.log('Events Filter:', workspace.eventsFilter)
  console.log('Default Activity SID:', workspace.defaultActivitySid)
  console.log('Timeout Activity SID:', workspace.timeoutActivitySid)
}

async function checkQueueWorkers() {
  console.log('\n═══════════════════════════════════════════')
  console.log('📋 SALES QUEUE WORKERS')
  console.log('═══════════════════════════════════════════')

  const queues = await client.taskrouter.v1
    .workspaces(WORKSPACE_SID)
    .taskQueues.list()

  const salesQueue = queues.find((q) => q.friendlyName === 'Sales Queue')
  if (!salesQueue) {
    console.log('❌ Sales Queue not found')
    return
  }

  console.log(`Sales Queue SID: ${salesQueue.sid}`)
  console.log(`Target Workers Expression: ${salesQueue.targetWorkers}`)

  const workers = await client.taskrouter.v1
    .workspaces(WORKSPACE_SID)
    .workers.list()

  console.log(`\nTotal workers: ${workers.length}`)
  console.log('Workers in Available activity:')

  for (const worker of workers) {
    if (worker.available) {
      const attrs = JSON.parse(worker.attributes || '{}')
      console.log(`  - ${worker.friendlyName} (${attrs.email})`)
      console.log(`    Activity: ${worker.activityName}`)
      console.log(`    SID: ${worker.sid}`)
    }
  }
}

checkWorkspace()
  .then(checkQueueWorkers)
  .catch((error) => {
    console.error('❌ Error:', error.message)
    process.exitCode = 1
  })
