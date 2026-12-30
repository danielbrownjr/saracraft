import { SIMULATION_TARGET } from '../src/controller.js'
import { createTelemetry } from '../connection/telemetry.js'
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
export function openSimulation(grant) {
  return openSession(grant)
}

// Private owner wiring only. Attach wire and telemetry before spawn. The
// connection supervisor withholds the socket until identity and spawn checks.
export function openLiveSession(grant, binding) {
  if (!binding?.bot || typeof binding.check !== 'function' ||
      typeof binding.record !== 'function') throw new TypeError('Missing owner binding')
  return openSession(grant, binding)
}

export function validateGrant({ actions, budget, ttlMs, scenario = 'present' } = {}, live = false) {
  if (!Array.isArray(actions) || actions.length > 3 ||
      !Number.isSafeInteger(budget) || budget < 0 || budget > 3 ||
      !['present', 'absent', 'interrupt'].includes(scenario) ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 60_000) {
    throw new RangeError('Invalid session grant')
  }
  const allowed = new Set(actions)
  // Continuous follow is retained only for a separate interruption regression.
  if (allowed.size !== actions.length || (allowed.has('follow_commander') && (live || allowed.size !== 1)) ||
      [...allowed].some(name => typeof name !== 'string' || !Object.hasOwn(commands, name))) {
    throw new RangeError('Invalid session action')
  }

  return { actions: [...allowed], budget, ttlMs, scenario }
}

function openSession(grant, live) {
  const { actions, budget, ttlMs, scenario } = validateGrant(grant, Boolean(live))
  const allowed = new Set(actions)
  const lifetime = new AbortController()
  let dispatch, protocolVersion, expires, timer, closed, stopping
  let remaining = budget, busy = false
  const bind = fn => { dispatch = fn }
  const world = live ?? syntheticWorld(() => expires !== undefined && !revoked(), bind,
    { scenario, signal: lifetime.signal })
  const { bot, movements } = world
  const telemetry = world.telemetry ?? createTelemetry(bot)
  // Only the bounded STOP disposition reaches the private owner sink.
  // Never forward general movement events or chat to MCP or memory.
  function movementReport(event, details) {
    if (event === 'signed_stop_refused') live?.report({ event: 'SIGNED_STOP_REFUSED', reason: details.reason })
  }
  const halt = enableMovement(bot, live ? live.commanderUuid : SIMULATION_TARGET, movementReport, {
    telemetry, movements, ...(live && {
      bindExecutive: bind, ownerStop: () => close('STOP'),
      authority: () => busy && expires !== undefined && !revoked()
    })
  })
  if (!live && (!dispatch || !halt.controller)) throw new Error('Simulation unavailable')
  for (const event of ['death', 'respawn', 'end', 'kicked']) bot.once(event, () => close('DISCONNECTED'))
  // Keep revocation independent of RPC or movement progress, including idle
  // sessions. At dispatch the same predicate runs synchronously again.
  const watchdog = live && setInterval(() => revoked(), 50)

  // Startup is bounded by the owner. Negotiation starts a single, nonrenewable
  // authority period. Delaying notifications/initialized cannot extend it.
  function onInitialize(version) {
    if (revoked() || expires !== undefined || !halt.controller || !dispatch) return false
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
    clearInterval(watchdog)
    // Publish the promise before synchronous halt callbacks can re-enter.
    const pending = Promise.withResolvers()
    stopping = pending.promise
    const stopped = halt.controller ? halt.controller.stop() : Promise.resolve({
      stopped: false, haltState: 'unavailable', executionSettled: false
    })
    stopped.then(result => ({
      state: result.stopped ? 'HALT_ACKNOWLEDGED' : 'FAILED',
      haltState: result.haltState, executionSettled: result.executionSettled,
      movementStopped: false
    })).finally(() => halt.dispose()).catch(() => ({
      state: 'FAILED', haltState: 'failed', executionSettled: false, movementStopped: false
    })).then(pending.resolve)
    lifetime.abort(reason)
    return stopping
  }
  function revoked() {
    if (live && !closed) {
      try {
        const reason = live.check()
        if (reason !== null) close(reason || 'STATE_UNAVAILABLE')
      } catch { close('STATE_UNAVAILABLE') }
    }
    if (!closed && expires !== undefined && performance.now() >= expires) close('EXPIRED')
    return closed
  }

  function observe() {
    const target = live ? live.commander() : bot.players.target?.entity
    const state = observeGameplay(bot, target)
    if (!state || state.health <= 0) return null
    // Project only bounded gameplay data. Never spread a bot, packet, player,
    // item metadata, chat text, exception, or controller event onto the wire.
    const observation = {
      health: state.health, inventory: state.inventory,
      nearby: state.nearby.map(({ kind, item }) => ({ kind, item })),
      partial: state.nearbyTruncated,
      commanderDistance: target ? bot.entity.position.distanceTo(target.position) : null,
      facingCommander: facing(bot, target)
    }
    if (live && !revoked()) live.record({ type: 'observation', observation })
    return observation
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
      live?.record({ type: 'action', tool: name, state: result.state, reason: result.reason })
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
    world: live ? { bot } : world, events: () => halt.controller?.events ?? [],
    get ready() { return Boolean(dispatch && halt.controller && !revoked()) }
  }
}
