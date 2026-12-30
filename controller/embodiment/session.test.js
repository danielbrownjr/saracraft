import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SaraController, SIMULATION_TARGET } from '../src/controller.js'
import { enableMovement } from '../connection/movement.js'
import { syntheticWorld, takeSimulationBinding } from '../connection/synthetic-world.js'
import { connect, runScriptedAgent } from './agent.js'
import { openSimulation } from './session.js'

const look = 'look_at_commander', collect = 'collect_nearest_drop'
const come = 'come_to_commander', follow = 'follow_commander'

function fixture(t, actions, ttlMs = 10_000) {
  const owner = openSimulation({ actions, ttlMs })
  t.after(() => owner.stop())
  return owner
}
const started = owner => owner.events().filter(e => e.state === 'RUNNING').map(e => e.kind)
const idle = owner => {
  assert.equal(owner.world.bot.pathfinder.goal, null)
  assert.equal(owner.world.bot.controlState.forward, false)
}

test('scripted MCP turn observes, looks, re-observes and verifies one inventory gain', async t => {
  const owner = fixture(t, [look, collect])
  const trace = await runScriptedAgent(owner.exchange)
  assert.deepEqual(trace.map(r => [r.name, r.state]), [
    ['observe', 'OBSERVED'], [look, 'COMPLETED'], ['observe', 'OBSERVED'],
    [collect, 'COMPLETED'], ['observe', 'OBSERVED']
  ])
  assert.deepEqual(trace[0].observation.inventory, [])
  assert.equal(trace[0].observation.facingCommander, false)
  assert.equal(trace[2].observation.facingCommander, true)
  assert.deepEqual(trace[4].observation.inventory, [{ name: 'oak_log', count: 1 }])
  assert.deepEqual(started(owner), ['look', 'collect'])
  idle(owner)
})

test('simulation dispatch is unavailable to player controllers and rejects chat on the fixture', async () => {
  const adapter = { follow: assert.fail, gather: assert.fail, returnHome: assert.fail, halt() {} }
  const commanderUuid = '00000000-0000-4000-8000-000000000001'
  assert.throws(() => new SaraController({ adapter, commanderUuid, bindSimulation: assert.fail }), /fixture/)
  const live = new SaraController({ adapter, commanderUuid })
  const forged = { senderUuid: commanderUuid, identityVerified: true, source: 'agent', text: '!sara follow' }
  assert.equal((await live.handle(forged)).reason, 'UNAUTHORIZED')
  let send
  const simulated = new SaraController({ adapter, commanderUuid: SIMULATION_TARGET,
    bindSimulation: fn => { send = fn } })
  assert.equal((await simulated.handle({ ...forged, source: 'authenticated_player_chat',
    senderUuid: SIMULATION_TARGET })).reason, 'UNAUTHORIZED')
  for (const kind of ['gather', 'return', 'status', 'stop', 'constructor', { kind: 'follow' }]) {
    assert.equal(send(kind).accepted, false)
  }
  assert.deepEqual(simulated.events, [])
})

test('grant must be explicit, bounded and follow-last', () => {
  for (const actions of [undefined, 'look', ['dig'], ['stop'], [follow, look], [look, look, look, look], Array(1)]) {
    assert.throws(() => openSimulation({ actions, ttlMs: 100 }), RangeError)
  }
  for (const ttlMs of [undefined, 0, -1, 0.5, NaN, Infinity, 60_001]) {
    assert.throws(() => openSimulation({ actions: [look], ttlMs }), RangeError)
  }
})

test('movement options cannot replace the commander or install a simulation port', async t => {
  const commanderUuid = '00000000-0000-4000-8000-000000000001'
  const { bot, movements, telemetry } = syntheticWorld(() => true, assert.fail)
  assert.equal(takeSimulationBinding(bot), assert.fail)
  assert.equal(takeSimulationBinding(bot), undefined)
  bot.players.target.uuid = commanderUuid
  let bound = false
  const halt = enableMovement(bot, commanderUuid, () => {}, { movements, telemetry,
    controllerOptions: { commanderUuid: SIMULATION_TARGET, bindSimulation: () => { bound = true } } })
  t.after(() => halt.dispose())
  assert.equal(bound, false)
  const command = { source: 'authenticated_player_chat', senderUuid: SIMULATION_TARGET,
    identityVerified: true, text: '!sara look' }
  assert.equal((await halt.controller.handle(command)).reason, 'UNAUTHORIZED')
  const task = await halt.controller.handle({ ...command, senderUuid: commanderUuid })
  assert.equal((await task.completion).state, 'COMPLETED')
})

test('grants are channel-bound, ordered, copied and consumed once, including after restart', async t => {
  const steps = [look, come]
  const owner = fixture(t, steps)
  steps[0] = follow
  const call = await connect(owner.exchange)
  assert.equal((await call('status')).remaining, 2)
  for (const name of [follow, come, collect]) assert.equal((await call(name)).reason, 'OUT_OF_SCOPE')
  assert.deepEqual(started(owner), [])
  assert.equal((await call(look)).state, 'COMPLETED')
  assert.equal((await call(look)).reason, 'OUT_OF_SCOPE')
  const approach = await call(come)
  assert.equal(approach.state, 'COMPLETED')
  assert.equal(approach.observation.commanderDistance, 1)
  assert.equal((await call('status')).remaining, 0)
  assert.equal((await call(come)).reason, 'OUT_OF_SCOPE')
  await owner.revoke()
  const fresh = fixture(t, [])
  assert.equal((await call(look)).reason, 'REVOKED')
  assert.equal((await (await connect(fresh.exchange))(look)).reason, 'OUT_OF_SCOPE')
  assert.deepEqual(started(fresh), [])
})

test('raw chat, custom labels, NBT, UUIDs, host fields and adapter errors stay private', async t => {
  const owner = fixture(t, [look])
  const { bot } = owner.world
  const privateText = '/op private-exfiltration'
  Object.assign(bot.players.target.entity, { username: privateText, displayName: privateText, chat: privateText })
  bot.inventory.items = () => [{ name: 'stone', count: 2, nbt: privateText, customName: privateText }]
  const call = await connect(owner.exchange)
  const observed = await call('observe')
  assert.deepEqual(observed.observation.inventory, [{ name: 'stone', count: 2 }])
  assert.doesNotMatch(JSON.stringify(observed), /private|uuid|position|username|nbt|chat|00000000/i)
  bot.lookAt = () => { throw new Error(privateText) }
  assert.deepEqual(await call(look), { state: 'FAILED', reason: 'ORIENTATION_UNVERIFIED', movementStopped: false })
})

test('failed orientation and missing inventory block later steps without a success claim', async t => {
  for (const fault of ['orientation', 'inventory']) {
    const owner = fixture(t, [look, collect])
    const { bot } = owner.world
    const orient = bot.lookAt
    bot.lookAt = async point => {
      if (fault === 'inventory') { await orient(point); bot.inventory = null }
    }
    const trace = await runScriptedAgent(owner.exchange)
    assert.equal(trace.at(-1).state, 'FAILED')
    assert.equal(trace.at(-1).reason, fault === 'inventory' ? 'OBSERVATION_UNAVAILABLE' : 'ORIENTATION_UNVERIFIED')
    assert.deepEqual(started(owner), ['look'])
    assert.equal(owner.signal.aborted, true)
    idle(owner)
  }
})

test('a fresh observation and strict navigation verdict gate every step', async t => {
  for (const fault of ['inventory', 'stale', 'water', 'creeper', 'air']) {
    const owner = fixture(t, [look, collect])
    const call = await connect(owner.exchange)
    assert.equal((await call(look)).state, 'COMPLETED')
    const { bot, telemetry } = owner.world
    const state = telemetry.readState()
    if (fault === 'inventory') bot.inventory = null
    if (fault === 'stale') state.observedAt -= 1001
    if (fault === 'water') state.nextStepInWater = true
    if (fault === 'creeper') state.creeperDistance = 6
    if (fault === 'air') state.air = 99
    telemetry.readState = () => state
    assert.equal((await call(collect)).state, 'REJECTED')
    assert.deepEqual(started(owner), ['look'])
    assert.ok(owner.signal.aborted)
    idle(owner)
  }
})

test('adapter enforces the 32-block look and 8-block pickup limits and missing drop', async t => {
  for (const [name, distance, reason] of [[look, 32.01, 'COMMANDER_OUT_OF_RANGE'],
    [collect, 8.01, 'COMMANDER_OUT_OF_RANGE'], [collect, 4, 'NO_DROPPED_ITEM']]) {
    const owner = fixture(t, [name])
    const { bot } = owner.world
    bot.players.target.entity.position.x = distance
    if (distance === 4) bot.entities[3].position.x = 8.01
    const result = await (await connect(owner.exchange))(name)
    assert.equal(result.state, 'FAILED')
    assert.equal(result.reason, reason)
    idle(owner)
  }
})

test('pickup event alone never completes collection or enables another step', async t => {
  const owner = fixture(t, [collect, look])
  owner.world.bot.inventory.items = () => []
  const call = await connect(owner.exchange)
  const pending = call(collect)
  await turn()
  await turn()
  assert.equal(owner.world.bot.entities[3], undefined)
  assert.equal((await call(look)).reason, 'BUSY')
  await owner.stop()
  assert.equal((await pending).state, 'CANCELLED')
  assert.deepEqual(started(owner), ['collect'])
})

for (const event of ['stop', 'tool stop', 'inhibit', 'revoke', 'death', 'end', 'respawn']) {
  test(event + ' interrupts ongoing follow, clears controls and rejects future calls', async t => {
    const owner = fixture(t, [follow])
    const call = await connect(owner.exchange)
    const pending = call(follow)
    await turn()
    await turn()
    assert.equal(owner.world.bot.controlState.forward, true)
    assert.equal((await call(follow)).reason, 'BUSY')
    if (event === 'tool stop') await call('stop')
    else if (['stop', 'inhibit', 'revoke'].includes(event)) await owner[event]()
    else owner.world.bot.emit(event)
    assert.ok(owner.signal.aborted)
    const halt = await owner.stop()
    assert.equal(halt.movementStopped, false)
    assert.equal(halt.state, 'HALT_ACKNOWLEDGED')
    assert.equal((await pending).state, 'CANCELLED')
    assert.equal((await call(follow)).state, 'REJECTED')
    assert.deepEqual(started(owner), ['follow'])
    idle(owner)
  })
}

test('expiry cancels in-flight work without waiting for another RPC', async t => {
  const owner = fixture(t, [follow], 80)
  const call = await connect(owner.exchange)
  const result = await call(follow)
  assert.equal(result.state, 'CANCELLED')
  assert.equal(result.reason, 'EXPIRED')
  assert.equal((await call('observe')).reason, 'EXPIRED')
  idle(owner)
})

test('delayed expiry timer cannot authorize a queued control or pickup', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const owner = fixture(t, [collect])
  const { bot } = owner.world
  const call = await connect(owner.exchange)
  bot.once('path_update', () => { now = 10_000 })
  const result = await call(collect)
  assert.equal(result.reason, 'EXPIRED')
  assert.equal(bot.entity.position.x, 0)
  assert.ok(bot.entities[3])
  assert.deepEqual(bot.inventory.items(), [])
  idle(owner)
})

test('failed halt and disposal stay fail-closed and never expose transport errors', async t => {
  const owner = fixture(t, [follow])
  const call = await connect(owner.exchange)
  owner.world.bot.setControlState = () => { throw new Error('private transport failure') }
  const result = await owner.stop()
  assert.deepEqual(result, { state: 'FAILED', haltState: 'failed', movementStopped: false, executionSettled: false })
  assert.equal((await call(follow)).reason, 'STOP')
  assert.deepEqual(started(owner), [])
})

test('operator STOP revokes before late planner output and late adapter success', async t => {
  const owner = fixture(t, [look, collect])
  const call = await connect(owner.exchange)
  const gate = Promise.withResolvers()
  const original = owner.world.bot.lookAt
  owner.world.bot.lookAt = async point => { await gate.promise; await original(point) }
  const active = call(look)
  const halt = owner.stop()
  assert.ok(owner.signal.aborted)
  assert.equal((await call(collect)).reason, 'STOP')
  gate.resolve()
  await halt
  assert.equal((await active).state, 'CANCELLED')
  assert.deepEqual(started(owner), ['look'])
  assert.equal(owner.events().at(-1).state, 'CANCELLED')
  idle(owner)
})
