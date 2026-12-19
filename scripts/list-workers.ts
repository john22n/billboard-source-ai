import { taskRouterWorkspace, workspaceSid } from './taskrouter-client'

async function listWorkers() {
  console.log('═══════════════════════════════════════════')
  console.log('📋 TASKROUTER WORKERS')
  console.log('═══════════════════════════════════════════')
  console.log(`Workspace: ${workspaceSid}\n`)

  const workers = await taskRouterWorkspace.workers.list()

  if (workers.length === 0) {
    console.log('⚠️ No workers found in this workspace')
    return
  }

  console.log(`Found ${workers.length} worker(s):\n`)

  workers.forEach((worker, index) => {
    const attrs = JSON.parse(worker.attributes || '{}')

    console.log(`${index + 1}. ${worker.friendlyName}`)
    console.log(`   SID: ${worker.sid}`)
    console.log(`   Activity: ${worker.activityName}`)
    console.log(`   Available: ${worker.available ? '✅ Yes' : '❌ No'}`)
    console.log(`   Attrs.available: ${attrs.available ? '✅ Yes' : '❌ No'}`)
    console.log(`   Email: ${attrs.email || 'N/A'}`)
    console.log(`   Contact URI: ${attrs.contact_uri || 'N/A'}`)
    console.log(`   Phone Number: ${attrs.phoneNumber || 'N/A'}`)
    console.log('')
  })

  console.log('═══════════════════════════════════════════')
}

listWorkers()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('❌ Error:', error.message)
    process.exit(1)
  })
