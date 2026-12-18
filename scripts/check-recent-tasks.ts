import { taskRouterWorkspace } from './taskrouter-client'

async function checkRecentTasks() {
  console.log('═══════════════════════════════════════════')
  console.log('📋 RECENT TASKS')
  console.log('═══════════════════════════════════════════')

  const tasks = await taskRouterWorkspace.tasks.list({
    limit: 5,
    ordering: 'DateCreated:desc',
  })

  if (tasks.length === 0) {
    console.log('No recent tasks found')
    return
  }

  for (const task of tasks) {
    console.log(`\nTask ${task.sid}`)
    console.log(`  Status: ${task.assignmentStatus}`)
    console.log(`  Reason: ${task.reason || 'N/A'}`)
    console.log(`  Queue: ${task.taskQueueFriendlyName}`)
    console.log(`  Created: ${task.dateCreated}`)
    console.log(`  Attributes: ${task.attributes}`)
  }
}

checkRecentTasks()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error:', err.message)
    process.exit(1)
  })
