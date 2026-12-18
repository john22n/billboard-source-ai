import { taskRouterWorkspace } from './taskrouter-client'

async function simulate() {
  console.log('═══════════════════════════════════════════')
  console.log('🔍 SIMULATING CALL ROUTING')
  console.log('═══════════════════════════════════════════\n')

  const allWorkers = await taskRouterWorkspace.workers.list()

  const mainQueueWorkers = await taskRouterWorkspace.workers.list({
    targetWorkersExpression: 'available == true AND role != "voicemail"',
    available: 'true',
  })

  console.log('📞 MAIN NUMBER CALL (+18338547126):')
  console.log('   Available workers for round-robin:')
  for (const w of mainQueueWorkers) {
    console.log(`      ✓ ${w.friendlyName}`)
  }
  if (mainQueueWorkers.length === 0) {
    console.log('      ⚠️ NO WORKERS AVAILABLE - would go to voicemail')
  }

  console.log('\n📞 SCENARIO: matt@ receives direct call to +17123773679')
  console.log('   His activity would change to: Unavailable')

  const withoutMatt = mainQueueWorkers.filter(
    (w) => w.friendlyName !== 'matt@billboardsource.com',
  )

  console.log('\n   If main number call comes in simultaneously:')
  console.log('   Available workers would be:')
  for (const w of withoutMatt) {
    console.log(`      ✓ ${w.friendlyName}`)
  }

  console.log('\n═══════════════════════════════════════════')
  console.log('⚡ ACTIVITY SIDS')
  console.log('═══════════════════════════════════════════\n')

  const activities = await taskRouterWorkspace.activities.list()

  for (const a of activities) {
    console.log(`${a.friendlyName}: ${a.sid} (available: ${a.available})`)
  }

  console.log('\n═══════════════════════════════════════════')
  console.log('🔒 WORKERS CURRENTLY BUSY (Unavailable activity)')
  console.log('═══════════════════════════════════════════\n')

  const busyWorkers = allWorkers.filter(
    (w) =>
      w.activityName === 'Unavailable' ||
      (w.activityName !== 'Available' && w.activityName !== 'Offline'),
  )

  if (busyWorkers.length === 0) {
    console.log('   No workers currently busy')
  } else {
    for (const w of busyWorkers) {
      console.log(`   🔴 ${w.friendlyName}: ${w.activityName}`)
    }
  }
}

simulate().catch((error) => {
  console.error('❌ Error:', error.message)
  process.exitCode = 1
})
