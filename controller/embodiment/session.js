import { SIMULATION_TARGET } from '../src/controller.js'
import { enableMovement } from '../connection/movement.js'
import { syntheticWorld } from '../connection/synthetic-world.js'
import { facing, observeGameplay } from '../connection/gameplay.js'
import { assessNavigation } from '../navigation/safety.js'
import { createMcpServer } from './mcp.js'

const commands = Object.freeze({
  look_at_commander: 'look', come_to_commander: 'comeHere',
  collect_nearest_drop: 'collect', follow_commander: 'follow'
})
const rejected = reason => ({ state: 'REJECTED', reason })

// Owner side only. An explicit grant is bound to ONE private channel.
// No bearer string, identity, approval, target or deadline comes from the agent.
export function openSimulation({ actions, budget, ttlMs, scenario = 'present' } = {}) {
  if (!Array.isArray(actions) || actions.length > 3 ||
      !Number.isSafeInteger(budget) || budget < 0 || budget > 3 ||
      !['present', 'absent', 'interrupt'].includes(scenario) ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 60_000) {
    throw new RangeError('Invalid simulation grant')
  }
  const allowed = new Set(actions)
  // Continuous follow is retained only for a separate interruption regression.
  if (allowed.size !== actions.length || (allowed.has('follow_commander') && allowed.size !== 1) ||
      [...allowed].some(name => typeof name !== 'string' || !Object.hasOwn(commands, name))) {
    throw new RangeError('Invalid simulation action')
  }

  const lifetime = new AbortController()
  let dispatch, protocolVersion, expires, timer, closed, stopping
  let remaining = budget, busy = false
  const world = syntheticWorld(() => expires !== undefined && !revoked(), fn => { dispatch = fn },
    { scenario, signal: lifetime.signal })
  const { bot, telemetry, movements } = world
  const halt = enableMovement(bot, SIMULATION_TARGET, () => {}, { telemetry, movements })
  if (!dispatch || !halt.controller) throw new Error('Simulation unavailable')
  for (const event of ['death', 'respawn', 'end']) bot.once(event, () => close('DISCONNECTED'))

  // Startup is bounded by the owner. Negotiation starts a single, nonrenewable
  // authority period. Delaying notifications/initialized cannot extend it.
  function onInitialize(version) {
    if (closed || expires !== undefined) return false
    protocolVersion = version
    expires = performance.now() + ttlMs
    timer = setTimeout(() => close('EXPIRED'), ttlMs)
    return true
  }

  // Revoke synchronously, even while an agent response or action is pending.
  // The operator owns this path independently of the MCP connection.
  function close(reason) {
    if (closed) return stopping
    closed = reason
    clearTimeout(timer)
    stopping = halt.controller.stop().then(result => ({
      state: result.stopped ? 'HALT_ACKNOWLEDGED' : 'FAILED',
      haltState: result.haltState, executionSettled: result.executionSettled,
      movementStopped: false
    })).finally(() => halt.dispose()).catch(() => ({
      state: 'FAILED', haltState: 'failed', executionSettled: false, movementStopped: false
    }))
    lifetime.abort(reason)
    return stopping
  }
  function revoked() {
    if (!closed && expires !== undefined && performance.now() >= expires) close('EXPIRED')
    return closed
  }

  function observe() {
    const target = bot.players.target?.entity
    const state = observeGameplay(bot, target)
    if (!state || state.health <= 0) return null
    // Project only bounded gameplay data. Never spread a bot, packet, player,
    // item metadata, chat text, exception, or controller event onto the wire.
    return {
      health: state.health, inventory: state.inventory,
      nearby: state.nearby.map(({ kind, item }) => ({ kind, item })),
      partial: state.nearbyTruncated,
      commanderDistance: target ? bot.entity.position.distanceTo(target.position) : null,
      facingCommander: facing(bot, target)
    }
  }

  async function invoke(name) {
    if (name === 'stop') return close('STOP')
    if (revoked()) return rejected(closed)
    if (busy) return rejected('BUSY')
    busy = true
    try {
      const before = observe()
      if (revoked()) return rejected(closed)
      if (!before) {
        await close('OBSERVATION_UNAVAILABLE')
        return rejected(closed)
      }
      if (name === 'observe') return { state: 'OBSERVED', observation: before }
      if (name === 'status') return { state: 'OBSERVED', health: before.health, allowedActions: [...allowed], remaining }
      if (!allowed.has(name)) return rejected('OUT_OF_SCOPE')
      if (!remaining) return rejected('BUDGET_EXHAUSTED')
      const verdict = assessNavigation(telemetry.readState(bot.entity.position))
      if (!verdict.safe) {
        await close(verdict.reason)
        return rejected(closed)
      }
      if (revoked()) return rejected(closed)
      // Consume synchronously, before the controller can start an effect.
      remaining--
      const task = dispatch(commands[name])
      if (!task.accepted) {
        await close(task.reason)
        return rejected(closed)
      }
      const result = await task.completion
      if (revoked()) return { state: 'CANCELLED', reason: closed, movementStopped: false }
      if (name === 'collect_nearest_drop' && result.state === 'FAILED' && result.reason === 'NO_DROPPED_ITEM') {
        return { state: 'FAILED', reason: result.reason, recoverable: true }
      }
      if (result.state !== 'COMPLETED') {
        await close(result.reason)
        return { state: result.state, reason: result.reason, movementStopped: false }
      }
      const after = observe()
      if (revoked()) return { state: 'CANCELLED', reason: closed, movementStopped: false }
      if (!after) {
        await close('OBSERVATION_UNAVAILABLE')
        return { state: 'FAILED', reason: closed }
      }
      return { state: 'COMPLETED', observation: after }
    } catch {
      await close('STATE_UNAVAILABLE')
      return { state: 'FAILED', reason: closed }
    } finally {
      busy = false
    }
  }

  return {
    exchange: createMcpServer(invoke, { onInitialize, onCancel: () => close('CANCELLED'),
      includeFollow: allowed.has('follow_commander') }),
    get initialized() { return expires !== undefined },
    get protocolVersion() { return protocolVersion },
    stop: () => close('STOP'), revoke: () => close('REVOKED'),
    disconnect: () => close('DISCONNECTED'),
    inhibit: () => close('INHIBITED'), signal: lifetime.signal,
    // Driver-side test controls. Only exchange crosses the agent boundary.
    world, events: () => halt.controller.events
  }
}
