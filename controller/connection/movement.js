import { normalizeTrustedChat } from '../src/bridge.js'
import { parseCommand } from '../src/commands.js'
import { SaraController } from '../src/controller.js'
import { takeSimulationBinding } from './synthetic-world.js'
import { assessNavigation, NavigationSafetyMonitor } from '../navigation/safety.js'
import pathfinder from 'mineflayer-pathfinder'
import { createTelemetry, isWater } from './telemetry.js'
import { commanderFailure, inventoryCounts, droppedItem, nearestDrop, observeGameplay, statusText, facing } from './gameplay.js'
import { confirmationId, PlanConfirmation } from '../inference/confirmation.js'
import { goalRequest, runGoal } from '../inference/goal.js'
import { isCommandCandidate, observeChatWire } from './chat-admission.js'

const { Movements, goals, pathfinder: plugin } = pathfinder
const movementCommands = new Set(['follow', 'stop', 'comeHere', 'status', 'look', 'collect'])
const normalizeUuid = uuid => typeof uuid === 'string' ? uuid.replaceAll('-', '').toLowerCase() : ''
export { isWater }

export function commandEnvelope(packet, commanderUuid) {
  if (packet?.authenticated !== true || normalizeUuid(packet.sender) !== normalizeUuid(commanderUuid) ||
      !(movementCommands.has(parseCommand(packet.plainMessage)?.kind) || goalRequest(packet.plainMessage) || confirmationId(packet.plainMessage))) return null
  return normalizeTrustedChat({ senderUuid: commanderUuid, text: packet.plainMessage,
    isPlayerChat: true, serverAuthenticated: true, senderIdentityResolved: true })
}

export function commandReply(kind, result) {
  // Promise settlement and cleared controls do not establish in-world cessation.
  if (kind === 'stop') return result.haltState === 'acknowledged' ? 'Halt acknowledged; movement cessation unverified.' : null
  if (!result.accepted) return null
  if (kind === 'follow') return 'Following!'
  if (kind === 'comeHere') return 'Coming!'
  return null
}

// Attach before spawn to observe raw metadata. No goal is admitted until complete
// telemetry is available. Owner sessions supply a synchronous, monotonic
// authority predicate. A failed check permanently closes this installation.
function installMovement(bot, commanderUuid, report, options = {}) {
  const output = report
  report = (...args) => { try { output(...args) } catch {} }
  const policy = options.policy ?? 'strict'
  if (!['strict', 'supervised-dry'].includes(policy)) throw new RangeError('invalid navigation policy')
  const now = options.now ?? Date.now
  const cadenceMs = options.cadenceMs ?? 100
  if (!Number.isFinite(cadenceMs) || cadenceMs <= 0 || cadenceMs > 100) throw new RangeError('invalid movement cadence')
  const telemetry = options.telemetry ?? createTelemetry(bot, { now, policy })
  const previousTicks = new Set(bot.listeners('physicsTick'))
  bot.loadPlugin(plugin)
  const pathfinderTick = bot.listeners('physicsTick').find(listener => !previousTicks.has(listener))
  const movements = options.movements ?? new Movements(bot)
  Object.assign(movements, { canDig: false, canOpenDoors: false, allow1by1towers: false,
    allowParkour: false, allowSprinting: false, allowFreeMotion: false, maxDropDown: 1,
    scafoldingBlocks: [] })
  movements.blocksToAvoid.add(bot.registry.blocksByName.water.id)
  movements.exclusionAreasStep.push(block => isWater(block) ? 101 : 0)
  bot.pathfinder.setMovements(movements)
  Object.assign(bot.pathfinder, { searchRadius: 32, thinkTimeout: options.searchTimeoutMs ?? 100, tickTimeout: options.searchTickTimeoutMs ?? 10,
    enablePathShortcut: false })

  const originalGoal = bot.pathfinder.setGoal.bind(bot.pathfinder)
  const originalControl = bot.setControlState.bind(bot)
  const originalClear = bot.clearControlStates.bind(bot)
  const ownerBound = Object.hasOwn(options, 'authority')
  let pendingLook = null
  let active = null
  let planning = false
  let disconnected = false
  let disposed = false
  let haltingDepth = 0
  function authorized(cancel) {
    if (disposed || disconnected || options.signal?.aborted) return false
    if (!ownerBound) return true
    try {
      const allowed = options.authority()
      // The predicate may synchronously revoke the owner and abort execution.
      if (allowed === true) return !disposed && !disconnected && !options.signal?.aborted
      if (allowed instanceof Promise) void allowed.catch(() => {})
    } catch {}
    disconnected = true
    cancel?.('UNAUTHORIZED')
    try { halt() } catch {}
    return false
  }
  function releaseControls() {
    // Mineflayer 4.39.0 queues jumps separately from the held control bit.
    try { originalClear() } finally { bot.jumpQueued = false }
  }
  function rawHalt() {
    haltingDepth++
    let error
    try { originalGoal(null) } catch (err) { error = err }
    try { releaseControls() } catch (err) { error ??= err }
    haltingDepth--
    if (error) throw error
  }
  function taskHalt(task) {
    if (!task.haltState) {
      task.haltState = 'pending'
      try { rawHalt(); task.haltState = 'acknowledged' } catch { task.haltState = 'failed' }
    }
    if (task.haltState === 'failed') throw new Error('HALT_FAILED')
  }
  function waitingForRoute(task) {
    return task.partial || task.pickedUp || (task.goalInstalled && !task.path?.[0])
  }
  function clearWaitingControls() {
    haltingDepth++
    try { releaseControls() } finally { haltingDepth-- }
  }
  function read(task) {
    if (task.blocked === 'STATE_UNAVAILABLE') throw new Error('STATE_UNAVAILABLE')
    // Static approaches also exhaust/reset their array before the plugin emits
    // goal_reached or a replacement route. Monitor stationary hazards in that
    // gap, but never use the stationary sample to admit a control or turn.
    return task.blocked ? (task.unsafeSnapshot ?? null) : telemetry.readState(
      waitingForRoute(task) ? bot.entity?.position : (task.path?.[0] ?? task.proposedStep))
  }
  function reportTrip(task, verdict) {
    if (task.tripReported) return
    task.tripReported = true
    report('movement_safety', { ...verdict, movementStopped: false,
      recovery: verdict.reason === 'WATER_EXIT_REQUIRED' ? 'unavailable_no_verified_escape' : undefined })
  }
  function rejectMovement(task, snapshot, reason) {
    if (task.blocked) return
    task.blocked = reason
    task.unsafeSnapshot = snapshot
    // Block and clear actuation synchronously. The reviewed monitor independently
    // latches the sampled reason and bounds its halt acknowledgement.
    try { taskHalt(task) } catch {}
    const checked = task.monitor.check()
    task.cancel?.(reason)
    task.finish(false, reason)
    void checked.then(verdict => reportTrip(task, verdict))
  }
  function boundaryFailure(task) {
    const target = commanderEntity()
    if (target !== task.target || target.id !== task.targetId) return 'TARGET_CHANGED'
    const failure = commanderFailure(bot, target, task.radius)
    if (failure) return failure
    const travel = bot.entity.position.distanceTo(task.start)
    if (!Number.isFinite(travel) || travel > task.radius) return 'MOVEMENT_BOUNDARY'
    if (task.collect && !task.pickedUp) {
      if (bot.entities?.[task.item.id] !== task.item || !task.item.position) return 'TARGET_CHANGED'
      const range = task.start.distanceTo(task.item.position)
      if (!Number.isFinite(range) || range > task.radius) return 'MOVEMENT_BOUNDARY'
    }
    return null
  }
  function guard(task) {
    if (!task || task !== active || task.finishing || task.signal.aborted || task.blocked || task.monitor.tripped) return false
    const failure = boundaryFailure(task)
    if (failure) {
      task.blocked = failure; task.cancel?.(failure); task.finish(false, failure); return false
    }
    let snapshot
    try { snapshot = read(task) } catch { snapshot = null }
    let verdict
    try { verdict = assessNavigation(snapshot, { now: now(), maxAgeMs: 1000, policy }) }
    catch { verdict = { safe: false, reason: 'STATE_UNAVAILABLE' }; snapshot = null }
    if (!verdict.safe) { rejectMovement(task, snapshot, verdict.reason); return false }
    if (task !== active || task.finishing) return false
    const changed = boundaryFailure(task)
    if (changed) {
      task.cancel(changed)
      return false
    }
    // Final synchronous R2 boundary: no promise, await or event emission follows
    // this check before invoking Mineflayer's original synchronous API.
    return authorized(task.cancel) && task === active && !task.finishing &&
      !task.signal.aborted && !task.blocked && task.monitor.tripped === null
  }
  function canActuate(task) {
    if (!task || task.finishing || !task.goalInstalled || !authorized(task.cancel)) return false
    const step = task.path?.[0]
    if (!step || waitingForRoute(task)) {
      clearWaitingControls()
      return false
    }
    return bot.pathfinder.goal === task.goal && guard(task) && step === task.path?.[0]
  }
  const guardedControl = (control, value) => {
    if (value === false && (haltingDepth > 0 || !active?.path?.[0])) return originalControl(control, false)
    if (canActuate(active) || value === false) return originalControl(control, value)
  }
  const guardedGoal = (goal, dynamic = false) => {
    if (goal === null) return originalGoal(null)
    const task = active
    if (task?.installing && task.goal === goal && task.follow === dynamic && guard(task)) {
      task.installing = false
      return originalGoal(goal, dynamic)
    }
  }
  bot.setControlState = guardedControl
  bot.pathfinder.setGoal = guardedGoal
  // Both the pathfinder and Mineflayer lookAt ultimately write yaw/pitch in
  // bot.look. Allow the latter only in the synchronous lookAt call stack.
  if (bot.look) {
    const originalLook = bot.look.bind(bot)
    bot.look = (...args) => {
      if (pendingLook?.dispatching ? !pendingLook.check() : canActuate(active)) return originalLook(...args)
      return Promise.resolve()
    }
  }
  // Mineflayer simulates previously held inputs *before* emitting physicsTick.
  // Its PlayerState also copies jumpQueued by value. A delayed timer or tick
  // must not spend one more input after expiry. Preserve passive physics.
  if (ownerBound && bot.physics?.simulatePlayer) {
    const simulate = bot.physics.simulatePlayer.bind(bot.physics)
    bot.physics.simulatePlayer = (state, world) => {
      // The plugin also runs speculative simulations inside its tick. Those
      // private player states are never applied to the bot.
      if (!planning && (state.jumpQueued || Object.values(state.control).some(Boolean)) && !canActuate(active)) {
        state.jumpQueued = false
        state.control = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
      }
      return simulate(state, world)
    }
  }

  function halt(cancelInference = true) {
    if (cancelInference) cancelGoal()
    pendingLook?.cancel('HALT')
    const task = active
    if (task) {
      task.blocked ??= 'HALT'
      task.cancel?.(task.blocked)
      try { taskHalt(task) } finally { task.finish(false, task.blocked) }
    } else rawHalt()
  }
  async function check(task) {
    if (task !== active || task.finishing || !authorized(task.cancel) || task.checking) return
    task.checking = true
    try {
      const verdict = await task.monitor.check({ signal: task.signal })
      if (task !== active || task.finishing || !authorized(task.cancel)) return
      if (!verdict.safe) {
        task.blocked ??= verdict.reason
        task.cancel?.(task.blocked)
        task.finish(false, task.blocked)
        reportTrip(task, verdict)
      }
    } finally { task.checking = false }
  }
  const commanderEntity = () => Object.values(bot.players ?? {}).find(p => normalizeUuid(p.uuid) === normalizeUuid(commanderUuid))?.entity
  function move(uuid, { signal, radiusMax = 32, cancel }, follow, collect = false) {
    const target = commanderEntity()
    const failed = reason => Promise.resolve({verified: false, reason})
    if (signal.aborted || !authorized(cancel)) return failed('CANCELLED')
    if (active) return failed('BUSY')
    const failure = commanderFailure(bot, target, Math.min(radiusMax, 32))
    if (failure) return failed(failure)
    const position = bot.entity.position
    const item = collect ? nearestDrop(bot) : null
    const drop = collect ? droppedItem(item) : null
    const before = collect ? inventoryCounts(bot) : null
    if (collect && !before) return failed('INVENTORY_UNAVAILABLE')
    if (collect && item === undefined) return failed('OBSERVATION_UNAVAILABLE')
    if (collect && !drop) return failed('NO_DROPPED_ITEM')
    const start = position.clone()
    const destination = (collect ? item : target).position.clone()
    const goal = follow ? new goals.GoalFollow(target, 2) : new goals.GoalNear(destination.x, destination.y, destination.z, collect ? 0 : 2)
    if (follow) {
      // Pinned GoalFollow only refreshes its cached center after >2 blocks.
      // Refresh on each changed block so a commander stepping out of range
      // can wake an exhausted route even after a small move.
      goal.hasChanged = () => {
        const p = target.position.floored()
        if (p.x === goal.x && p.y === goal.y && p.z === goal.z) return false
        Object.assign(goal, { x: p.x, y: p.y, z: p.z })
        return true
      }
    }
    return new Promise(resolve => {
      const task = { signal, cancel, start, target, targetId: target.id, destination, follow, goal, radius: Math.min(radiusMax, 32), path: null, proposedStep: null,
        blocked: null, finishing: false, checking: false, haltState: null, goalInstalled: false, collect, item, drop, before, pickedUp: false, partial: false }
      active = task
      const finish = (verified, reason = '') => {
        if (task.finishing) return
        task.finishing = true
        signal.removeEventListener('abort', onAbort)
        clearInterval(task.timer)
        if (collect) bot.removeListener('playerCollect', onCollect)
        if (active === task) {
          try { taskHalt(task) } catch {}
          active = null
        }
        report('movement_end', { verified, reason, haltState: task.haltState, movementStopped: false })
        resolve({ verified, reason, haltState: task.haltState, movementStopped: false })
      }
      const onCollect = (collector, collected) => {
        if (active !== task || signal.aborted || collector !== bot.entity || collected !== item || !authorized(cancel)) return
        task.pickedUp = true
        task.path = null; task.proposedStep = null
        try { rawHalt() } catch { rejectMovement(task, null, 'STATE_UNAVAILABLE') }
      }
      if (collect) bot.on('playerCollect', onCollect)
      task.finish = finish
      const onAbort = () => finish(false, signal.reason?.message ?? 'CANCELLED')
      task.monitor = new NavigationSafetyMonitor({ readState: () => read(task),
        halt: () => taskHalt(task), now, policy,
        readTimeoutMs: options.readTimeoutMs ?? 400, haltTimeoutMs: options.haltTimeoutMs ?? 1000 })
      signal.addEventListener('abort', onAbort, { once: true })
      task.timer = setInterval(() => { void check(task) }, cadenceMs)
      task.timer.unref?.()
      void (async () => {
        try {
          // Current immersion takes priority over an unavailable ordinary route.
          // This stationary volume is used solely to reject submerged navigation;
          // it never authorizes a goal or stands in for a proposed route step.
          const current = telemetry.readState(start)
          if (current?.inWater === true) {
            const verdict = assessNavigation(current, { now: now(), maxAgeMs: 1000, policy })
            if (!verdict.safe) { rejectMovement(task, current, verdict.reason); return }
          }
          // Public generator avoids getPathTo's mutation of pathfinder's active A*.
          const search = bot.pathfinder.getPathFromTo(movements, start, goal,
            { timeout: options.searchTimeoutMs ?? 100, tickTimeout: options.searchTickTimeoutMs ?? 10, searchRadius: 32 })
          let next = search.next().value?.result
          const deadline = performance.now() + (options.searchTimeoutMs ?? 100)
          while (next?.status === 'partial' && performance.now() < deadline && !signal.aborted) {
            if (!Array.isArray(next.path) || next.path.some(p => p.toBreak?.length || p.toPlace?.length)) break
            task.partial = true
            await new Promise(resolve => setImmediate(resolve))
            if (signal.aborted || task !== active || !authorized(cancel)) return
            next = search.next().value?.result
          }
          if (next?.status !== 'success' || !Array.isArray(next.path) ||
              next.path.some(p => p.toBreak?.length || p.toPlace?.length)) {
            rejectMovement(task, null, 'UNKNOWN_STATE'); return
          }
          if (task.pickedUp) return
          task.partial = false
          task.proposedStep = next.path[0] ?? (goal.isEnd(position.floored()) ? position.clone() : null)
          const verdict = await task.monitor.check({ signal })
          if (task !== active || signal.aborted || !authorized(cancel)) return
          if (!verdict.safe) {
            task.blocked ??= verdict.reason; cancel?.(task.blocked); finish(false, task.blocked); reportTrip(task, verdict); return
          }
          if (!guard(task)) return
          // guardedGoal repeats R2 immediately before the actual goal API.
          task.installing = true
          bot.pathfinder.setGoal(goal, follow)
          task.goalInstalled = true
          task.proposedStep = null
        } catch {
          if (!task.finishing) rejectMovement(task, null, 'STATE_UNAVAILABLE')
        }
      })()
    })
  }
  const controller = new SaraController({ commanderUuid, limits: options.controllerOptions?.limits,
    bindExecutive: ownerBound ? options.bindExecutive : undefined,
    bindSimulation: takeSimulationBinding(bot), adapter: {
    follow: (uuid, opts) => move(uuid, opts, true), comeHere: (uuid, opts) => move(uuid, opts, false),
    status: async (uuid, { signal }) => {
      if (ownerBound || signal.aborted || disconnected || disposed) return { verified: false, reason: 'CANCELLED' }
      const state = observeGameplay(bot, commanderEntity())
      if (!state) return { verified: false, reason: 'OBSERVATION_UNAVAILABLE' }
      report('gameplay_observation', state)
      bot.chat(statusText(state))
      return { verified: true }
    },
    look: async (uuid, { signal, cancel }) => {
      const target = commanderEntity()
      const check = () => {
        if (signal.aborted || !authorized(cancel)) return 'CANCELLED'
        if (commanderEntity() !== target) return 'TARGET_CHANGED'
        return commanderFailure(bot, target, 32)
      }
      const failure = check()
      if (failure) return { verified: false, reason: failure }
      const action = { check, cancel, target, dispatching: false }
      pendingLook = action
      const timer = setInterval(() => {
        const reason = check()
        if (reason) cancel(reason)
      }, cadenceMs)
      timer.unref?.()
      const clear = () => {
        clearInterval(timer)
        if (pendingLook === action) pendingLook = null
      }
      signal.addEventListener('abort', clear, { once: true })
      try {
        const point = target.position.offset(0, (target.height ?? 1.6) * 0.9, 0)
        const reason = check()
        if (reason) return { verified: false, reason }
        action.dispatching = true
        const turn = bot.lookAt(point, true)
        action.dispatching = false
        await turn
      } catch { return { verified: false, reason: check() ?? 'ORIENTATION_UNVERIFIED' } }
      finally {
        signal.removeEventListener('abort', clear)
        clear()
      }
      const reason = check()
      if (reason) return { verified: false, reason }
      return facing(bot, target) ? { verified: true } : { verified: false, reason: 'ORIENTATION_UNVERIFIED' }
    },
    collect: (uuid, opts) => move(uuid, { ...opts, radiusMax: 8 }, false, true),
    gather: async () => ({ verified: false }), returnHome: async () => ({ verified: false }), halt: () => halt(false)
  } })
  function pathUpdate(result) {
    const task = active
    if (!task?.goalInstalled || task.finishing || task.pickedUp ||
        bot.pathfinder.goal !== task.goal || !authorized(task.cancel)) {
      // 2.4.5 assigns this array after the event, even on a synchronous halt.
      if (result) result.path = []
      return
    }
    // 2.4.5 keeps and shifts this exact array after emitting path_update. Retaining
    // its reference makes path[0] the actual next step at each control call.
    task.path = result?.path
    task.proposedStep = null
    if (result?.status === 'partial' && Array.isArray(task.path) && !task.path.some(p => !p || p.toBreak?.length || p.toPlace?.length)) {
      result.path = []
      task.partial = true; task.path = null; clearWaitingControls(); void check(task); return
    }
    task.partial = false
    if (!Array.isArray(task.path) || result.status !== 'success' ||
        task.path.some(p => !p || p.toBreak?.length || p.toPlace?.length)) {
      if (result) result.path = []
      rejectMovement(task, null, 'UNKNOWN_STATE')
    } else {
      if (waitingForRoute(task)) clearWaitingControls()
      void check(task)
    }
  }
  function pathReset(reason) {
    const task = active
    if (!task || task.finishing || task.haltState || !authorized(task.cancel)) return
    task.path = null
    task.partial = false
    task.proposedStep = null
    clearWaitingControls()
    if (reason === 'stuck') rejectMovement(task, null, 'UNKNOWN_STATE')
  }
  function tick() {
    if (pendingLook) {
      const action = pendingLook
      const reason = action.check()
      if (reason) action.cancel(reason)
    }
    const task = active
    if (!task || task.finishing || !authorized(task.cancel)) return
    const failure = boundaryFailure(task)
    if (failure) {
      task.cancel?.(failure); task.finish(false, failure); return
    }
    const p = bot.entity.position
    if (waitingForRoute(task)) clearWaitingControls()
    if (task.collect && task.pickedUp) {
      const after = inventoryCounts(bot)
      if (!after) { task.cancel?.('INVENTORY_UNAVAILABLE'); task.finish(false, 'INVENTORY_UNAVAILABLE'); return }
      const delta = (after.get(task.drop.name) ?? 0) - (task.before.get(task.drop.name) ?? 0)
      if (delta > 0 && delta <= task.drop.count && guard(task)) {
        report('gameplay_pickup', { item: task.drop.name, delta })
        task.finish(true); return
      }
    }
    if (guard(task) && task.goalInstalled && !task.partial && !task.follow && !task.collect && p.distanceTo(task.destination) <= 2.5) task.finish(true)
    void check(task)
  }
  function advancePathfinder() {
    const task = active
    if (planning || !task?.goalInstalled || task.finishing || task.pickedUp || !authorized(task.cancel)) return
    planning = true
    try { pathfinderTick.call(bot) } catch {
      // 2.4.5 can dereference the old first node after a synchronous halt
      // inside look/control clears the path. Never restart a cancelled task.
      // Any fault while the task is still active is a safety failure.
      if (active === task) rejectMovement(task, null, 'STATE_UNAVAILABLE')
    } finally { planning = false }
  }
  // goal_reached is emitted for static come-here goals; follow stays active.
  function goalReached(goal) {
    const task = active
    if (!task?.goalInstalled || (goal !== undefined && goal !== task.goal) || !authorized(task.cancel)) return
    if (!task.partial && !task.follow && !task.collect && bot.entity?.position?.distanceTo(task.destination) <= 2.5 && guard(task)) task.finish(true)
  }
  const confirmation = new PlanConfirmation(options.confirmationNow)
  let lastChatIndex = -1
  let commandSequence = 0
  let goalAbort = null
  function cancelGoal() {
    const pending = goalAbort
    goalAbort = null
    if (pending) {
      pending.abort()
      report('goal_end', { reason: 'CANCELLED' })
    }
  }
  const refuseStop = reason => report('signed_stop_refused', { reason })
  async function playerChat(packet) {
    const { allowSupervisedClockSkew, ...wire } = options.chatWire.take(packet)
    if (!isCommandCandidate(packet?.plainMessage)) return
    // Recognition for diagnostics is deliberately broader than admission.
    // Never forward the packet, text, signer or signature to the owner sink.
    if (ownerBound && packet.plainMessage !== '!sara stop') {
      if (/^\s*!sara\s+(?:stop|cancel)/i.test(packet.plainMessage)) refuseStop('STOP_TEXT')
      return
    }
    const command = parseCommand(packet.plainMessage)
    const request = options.inference ? goalRequest(packet.plainMessage) : null
    const id = options.inference ? confirmationId(packet.plainMessage) : null
    const index = packet.globalIndex
    const indexValid = Number.isSafeInteger(index) && index >= 0
    const checks = {
      encryptedTransport: Boolean(bot._client.cipher),
      commanderMatched: normalizeUuid(packet.sender) === normalizeUuid(commanderUuid),
      commanderInRoster: Object.values(bot.players ?? {}).some(p => normalizeUuid(p.uuid) === normalizeUuid(commanderUuid)),
      indexPresent: index !== undefined && index !== null,
      indexValid,
      indexFresh: indexValid && index > lastChatIndex,
      commandParsed: movementCommands.has(command?.kind) || request !== null || id !== null
    }
    const signatureVerified = packet.verified === true
    // Only the exact STOP above reaches this point for an executive owner.
    // The pin marks *any* future lead unverified. The wire proof requires
    // a valid signature, intact advancing session and the existing 250 ms bound.
    const signatureAccepted = signatureVerified ||
      ((ownerBound || policy === 'supervised-dry') && allowSupervisedClockSkew === true)
    if (ownerBound) {
      if (disconnected || disposed) return refuseStop('CLOSED')
      if (!checks.encryptedTransport) return refuseStop('TRANSPORT')
      if (!checks.commanderMatched || !checks.commanderInRoster) return refuseStop('COMMANDER')
      if (!checks.indexFresh) return refuseStop('INDEX')
      if (wire.signedAdvance !== true) return refuseStop('SIGNATURE')
      if (!signatureAccepted) return refuseStop('CLOCK')
    }
    const envelope = commandEnvelope({ sender: packet.sender, plainMessage: packet.plainMessage,
      authenticated: signatureAccepted && Object.values(checks).every(Boolean) && wire.packedSignaturesResolved !== false }, commanderUuid)
    if (!envelope) {
      if (ownerBound) return refuseStop('SIGNATURE')
      report('movement_ignored', { signatureVerified, ...checks, ...wire })
      return
    }
    lastChatIndex = index
    if (ownerBound) {
      try { return options.ownerStop() } finally { shutdown() }
    }
    // A mismatched or duplicate token must not supersede an in-flight goal.
    if (id !== null) {
      if (disconnected || disposed) return
      if (!confirmation.confirm(id)) {
        report('confirmation_rejected', {})
        try { bot.chat('No matching pending plan.') } catch {}
      }
      return
    }
    const kind = request ? 'ask' : command.kind
    const sequence = ++commandSequence
    cancelGoal()
    if (kind !== 'stop' && controller.activeTaskId !== null) {
      const previous = await controller.stop()
      if (sequence !== commandSequence || !previous.stopped) return
    }
    if (sequence !== commandSequence || disconnected || disposed) return
    if (request) {
      const ac = new AbortController()
      goalAbort = ac
      const current = () => sequence === commandSequence && !disconnected && !disposed && goalAbort === ac
      report('goal_admitted', {})
      try {
        await runGoal({ request, confirmation, provider: options.inference, signal: ac.signal, current,
          observe: () => {
            const counts = inventoryCounts(bot)
            return counts ? observeGameplay(bot, commanderEntity(), counts) : { reason: 'INVENTORY_UNAVAILABLE' }
          },
          report, reply: text => {
            if (!current() || ac.signal.aborted) return false
            try { bot.chat(text); return true } catch { return false }
          },
          execute: async (text, action) => {
            if (!current() || ac.signal.aborted) return {state:'CANCELLED'}
            const result = await controller.handle({...envelope,text})
            if (!current() || ac.signal.aborted) return {state:'CANCELLED'}
            if (!result.accepted) return {state:'REJECTED', reason:result.reason}
            if (action === 'stop') return result.stopped ? {state:'COMPLETED'} : {state:'FAILED', reason:'HALT_UNCONFIRMED'}
            return await result.completion
          }
        })
      } finally { if (goalAbort === ac) goalAbort = null }
      return
    }
    const result = await controller.handle(envelope)
    report('movement_command', { kind, accepted: result.accepted, stopped: result.stopped,
      reason: result.reason, haltState: result.haltState, movementStopped: false })
    const reply = commandReply(kind, result)
    if (reply) { try { bot.chat(reply) } catch {} }
    if (result.completion) {
      const final = await result.completion
      report('movement_result', { kind, state: final.state, reason: final.reason, haltState: final.haltState, movementStopped: false })
      if (['look','collect'].includes(kind) && sequence === commandSequence && !disconnected && !disposed) {
        try { bot.chat(final.state === 'COMPLETED' ? (kind === 'look' ? 'Looking at you.' : 'Pickup verified.') : 'Action not verified.') } catch {}
      }
    }
  }
  function stateChanged() {
    const task = active
    if (!task || task.finishing) return
    const failure = boundaryFailure(task)
    if (failure) { task.cancel(failure); return }
    void check(task)
  }
  function entityGone(entity) {
    // Mineflayer emits this before invalidating the entity and clearing the
    // roster. Do not allow another tick on the still-visible old reference.
    const task = active
    if (entity && (task?.target === entity || (task?.item === entity && !task.pickedUp))) task.cancel('TARGET_CHANGED')
    if (entity && pendingLook?.target === entity) pendingLook.cancel('TARGET_CHANGED')
    stateChanged()
  }
  const stateEvents = ['blockUpdate', 'entityMoved', 'entitySpawn', 'playerLeft', 'entityUpdate', 'chunkColumnUnload', 'chunkColumnLoad']
  function end() {
    cancelGoal()
    disconnected = true
    if (active) { active.cancel?.('DISCONNECTED'); active?.finish(false, 'DISCONNECTED') }
    try { halt() } catch {}
    dispose()
  }
  function shutdown() {
    cancelGoal()
    disconnected = true
    commandSequence++
    if (active) { active.cancel?.('SHUTDOWN'); active?.finish(false, 'SHUTDOWN') }
    try { halt() } catch {}
  }
  function dispose() {
    cancelGoal()
    if (disposed) return
    disposed = true
    bot._client.removeListener('playerChat', onPlayerChat)
    options.chatWire.dispose()
    for (const name of stateEvents) bot.removeListener(name, stateChanged)
    bot.removeListener('entityGone', entityGone)
    bot.removeListener('path_update', pathUpdate); bot.removeListener('path_reset', pathReset)
    bot.removeListener('physicsTick', tick); bot.removeListener('goal_reached', goalReached)
    bot.removeListener('physicsTick', advancePathfinder)
    options.signal?.removeEventListener('abort', shutdown)
    bot.removeListener('death', shutdown)
    bot.removeListener('respawn', shutdown)
    telemetry.dispose()
    // Keep the synchronous guard installed: callbacks already queued by a plugin
    // must not regain access to ordinary controls after disconnect/disposal.
  }
  bot.on('path_update', pathUpdate); bot.on('path_reset', pathReset)
  if (pathfinderTick) {
    bot.removeListener('physicsTick', pathfinderTick)
    bot.on('physicsTick', advancePathfinder)
  }
  bot.prependListener('physicsTick', tick); bot.on('goal_reached', goalReached)
  for (const name of stateEvents) bot.on(name, stateChanged)
  bot.on('entityGone', entityGone)
  const onPlayerChat = packet => { void playerChat(packet).catch(() => shutdown()) }
  bot._client.on('playerChat', onPlayerChat)
  bot.once('end', end)
  bot.once('death', shutdown)
  bot.once('respawn', shutdown)
  options.signal?.addEventListener('abort', shutdown, { once: true })
  if (options.signal?.aborted) shutdown()
  halt.controller = controller
  halt.dispose = dispose
  return halt
}

// Mineflayer createBot returns before plugins/registry/entity finish loading.
// Observe protocol metadata immediately, initialize pathfinder only after spawn.
export function enableMovement(bot, commanderUuid, report, options = {}) {
  const telemetry = options.telemetry ?? createTelemetry(bot, { now: options.now ?? Date.now, policy: options.policy ?? 'strict' })
  const chatWire = observeChatWire(bot._client)
  let installed
  let closing = false
  const initialize = () => {
    if (closing || options.signal?.aborted) return
    try { installed = installMovement(bot, commanderUuid, report, { ...options, telemetry, chatWire }) }
    catch {
      closing = true
      telemetry.dispose()
      chatWire.dispose()
      try { bot.clearControlStates?.() } catch {}
      try { report('movement_unavailable', { reason: 'MOVEMENT_SETUP_FAILED' }) } catch {}
      // verifyConnection installs its error handler once createBot returns.
      queueMicrotask(() => {
        if (bot.listenerCount('error') > 0) bot.emit('error', new Error('MOVEMENT_SETUP_FAILED'))
      })
    }
  }
  if (bot.entity && bot.registry) initialize()
  else bot.once('spawn', initialize)
  const halt = () => {
    if (installed) return installed()
    bot.clearControlStates?.()
  }
  const shutdown = () => {
    closing = true
    bot.removeListener('spawn', initialize)
    try { halt() } catch {
      // Remain closed even when the transport cannot acknowledge a halt.
      installed?.dispose()
      telemetry.dispose()
    }
  }
  options.signal?.addEventListener('abort', shutdown, { once: true })
  bot.once('end', () => { try { shutdown() } finally { telemetry.dispose(); chatWire.dispose() } })
  halt.dispose = () => {
    closing = true
    bot.removeListener('spawn', initialize)
    try { halt() }
    finally {
      installed?.dispose(); telemetry.dispose(); chatWire.dispose()
      options.signal?.removeEventListener('abort', shutdown)
    }
  }
  Object.defineProperty(halt, 'controller', { get: () => installed?.controller })
  if (options.signal?.aborted) shutdown()
  return halt
}
