// In-memory input to enableMovement. No client, server, chat, credentials or
// real path search. Only the trusted simulation driver can change this world.
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Vec3 } from 'vec3'
import { SIMULATION_TARGET } from '../src/controller.js'

const bindings = new WeakMap()
export function takeSimulationBinding(bot) {
  const bind = bindings.get(bot)
  bindings.delete(bot)
  return bind
}

export function syntheticWorld(current, bind, { scenario, signal } = {}) {
  const bot = new EventEmitter()
  bindings.set(bot, bind)
  bot._client = new EventEmitter()
  bot.entity = { id: 1, position: new Vec3(0, 64, 0), eyeHeight: 1.62 }
  const commander = { id: 2, name: 'player', position: new Vec3(5, 64, 0) }
  const drop = { id: 3, name: 'item', position: new Vec3(2, 64, 0),
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }) }
  bot.players = { target: { uuid: SIMULATION_TARGET, entity: commander } }
  bot.entities = { 1: bot.entity, 2: commander }
  if (scenario !== 'absent') bot.entities[3] = drop
  bot.health = 20
  const items = []
  bot.inventory = { items: () => items }
  // A fixed interruption window for the owner. Revocation releases the timer
  // immediately and every queued effect still checks the monotonic deadline.
  const interrupt = scenario === 'interrupt'
  const pause = () => delay(3000, true, { signal }).catch(() => false)
  bot.lookAt = async point => {
    if (interrupt && !await pause()) return
    const delta = point.minus(bot.entity.position.offset(0, bot.entity.eyeHeight, 0))
    if (!current()) return
    bot.entity.yaw = Math.atan2(-delta.x, -delta.z)
    bot.entity.pitch = Math.atan2(delta.y, Math.hypot(delta.x, delta.z))
  }

  // One deterministic dry step. The real adapter still decides whether a
  // goal or control can be set and whether any resulting effect is verified.
  bot.registry = { blocksByName: { water: { id: 1 } } }
  bot.loadPlugin = () => {}
  bot.controlState = { forward: false }
  bot.setControlState = (key, value) => {
    if (!value || current()) bot.controlState[key] = value
  }
  bot.clearControlStates = () => bot.setControlState('forward', false)
  const route = goal => ({ status: 'success', path: [new Vec3(goal.x, goal.y, goal.z)] })
  bot.pathfinder = {
    goal: null,
    setMovements() {},
    *getPathFromTo(movements, start, goal) { yield { result: route(goal) } },
    setGoal(goal, dynamic) {
      if (goal && !current()) return
      this.goal = goal
      if (!goal) return
      setImmediate(async () => {
        if (this.goal !== goal || !current()) return
        bot.emit('path_update', route(goal))
        bot.setControlState('forward', true)
        if (this.goal !== goal || !bot.controlState.forward || dynamic || !current()) return
        if (interrupt) {
          if (!await pause() || this.goal !== goal || !current()) return
          // Pass through the movement guard again after the delay.
          bot.setControlState('forward', true)
          if (this.goal !== goal || !bot.controlState.forward || !current()) return
        }
        const destination = new Vec3(goal.x, goal.y, goal.z)
        if (goal.rangeSq === 0) {
          bot.entity.position = destination
          bot.emit('playerCollect', bot.entity, drop)
          if (!current()) return
          delete bot.entities[drop.id]
          items.push(drop.getDroppedItem())
          bot.emit('physicsTick')
        } else {
          bot.entity.position = destination.offset(-1, 0, 0)
          bot.emit('goal_reached')
        }
      })
    }
  }
  const telemetry = {
    readState: () => ({ air: 300, inWater: false, nextStepInWater: false,
      entitiesObserved: true, creeperDistance: null, observedAt: Date.now() }),
    dispose() {}
  }
  return { bot, telemetry, movements: { blocksToAvoid: new Set(), exclusionAreasStep: [] } }
}
