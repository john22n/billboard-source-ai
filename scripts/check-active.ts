import {
  reportDiagnosticFailure,
  taskRouterWorkspace,
  voiceCalls,
} from './taskrouter-client'

async function check() {
  console.log('═══════════════════════════════════════════')
  console.log('📞 IN-PROGRESS CALLS')
  console.log('═══════════════════════════════════════════\n')

  const inProgressCalls = await voiceCalls.list({
    status: 'in-progress',
    limit: 20,
  })

  if (inProgressCalls.length === 0) {
    console.log('No calls currently in progress')
  } else {
    for (const call of inProgressCalls) {
      console.log(`🔴 ACTIVE: ${call.from} → ${call.to}`)
      console.log(`   Started: ${call.startTime}`)
      console.log(`   Duration: ${call.duration}s`)
      console.log('')
    }
  }

  console.log('═══════════════════════════════════════════')
  console.log('📋 ACTIVE TASKS')
  console.log('═══════════════════════════════════════════\n')

  const tasks = await taskRouterWorkspace.tasks.list({
    assignmentStatus: ['assigned'],
    limit: 20,
  })

  if (tasks.length === 0) {
    console.log('No active tasks')
  } else {
    for (const t of tasks) {
      const attrs = JSON.parse(t.attributes)
      console.log(`🔴 TASK: ${t.sid.slice(-8)}`)
      console.log(`   From: ${attrs.from} → To: ${attrs.callTo}`)
      console.log(`   Created: ${t.dateCreated}`)
      console.log('')
    }
  }

  console.log('═══════════════════════════════════════════')
  console.log('👷 BUSY WORKERS (Unavailable)')
  console.log('═══════════════════════════════════════════\n')

  const workers = await taskRouterWorkspace.workers.list()

  const busyWorkers = workers.filter((w) => w.activityName === 'Unavailable')

  if (busyWorkers.length === 0) {
    console.log('No workers currently busy')
  } else {
    for (const w of busyWorkers) {
      console.log(`🔴 ${w.friendlyName}: Unavailable`)
    }
  }
}

check().catch(reportDiagnosticFailure)
