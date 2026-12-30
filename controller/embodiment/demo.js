import { context, runScriptedAgent } from './agent.js'
import { openSimulation } from './session.js'

const owner = openSimulation({ actions: ['look_at_commander', 'collect_nearest_drop'], budget: 2, ttlMs: 10_000 })
try {
  const trace = await runScriptedAgent(owner.exchange)
  console.log(JSON.stringify({ synthetic: true, context, trace }, null, 2))
  if (trace.length !== 5 || trace.at(-1).observation?.inventory[0]?.count !== 1) process.exitCode = 1
} finally {
  const result = await owner.stop()
  console.log(JSON.stringify(result))
  if (result.state !== 'HALT_ACKNOWLEDGED') process.exitCode = 1
}
