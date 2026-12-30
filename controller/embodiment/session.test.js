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
const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params })

function fixture(t, actions, { budget = actions.length, ttlMs = 10_000, scenario } = {}) {
  const owner = openSimulation({ actions, budget, ttlMs, scenario })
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

test('effects, budget, deadline and world must be explicitly bounded by the owner', () => {
  assert.throws(() => openSimulation(), RangeError)
  for (const actions of [undefined, 'look', ['dig'], ['stop'], [follow, look], [look, look], Array(1)]) {
    assert.throws(() => openSimulation({ actions, budget: 1, ttlMs: 100 }), RangeError)
  }
  for (const budget of [undefined, -1, 1.5, '3', NaN, Infinity, 4]) {
    assert.throws(() => openSimulation({ actions: [look], ttlMs: 100, budget }), RangeError)
  }
  for (const ttlMs of [undefined, 0, -1, 0.5, NaN, Infinity, 60_001]) {
    assert.throws(() => openSimulation({ actions: [look], budget: 1, ttlMs }), RangeError)
  }
  assert.throws(() => openSimulation({ actions: [look], budget: 1, ttlMs: 100, scenario: 'other' }), RangeError)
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

test('grants are copied, channel-bound and cannot be renewed or extended by a client', async t => {
  const grant = [look, come]
  const owner = fixture(t, grant)
  grant[0] = follow
  const call = await connect(owner.exchange)
  const status = await call('status')
  assert.equal(status.remaining, 2)
  assert.deepEqual(status.allowedActions, [look, come])
  status.allowedActions.push(follow)
  await assert.rejects(call(follow), /Unknown tool/)
  assert.equal((await call(collect)).reason, 'OUT_OF_SCOPE')
  assert.deepEqual(started(owner), [])
  const approach = await call(come)
  assert.equal(approach.state, 'COMPLETED')
  assert.equal(approach.observation.commanderDistance, 1)
  assert.equal((await call('status')).remaining, 1)
  assert.equal((await call(look)).state, 'COMPLETED')
  await assert.rejects(connect(owner.exchange))
  assert.equal((await call('status')).remaining, 0)
  assert.equal((await call(come)).reason, 'BUDGET_EXHAUSTED')
  assert.deepEqual(started(owner), ['comeHere', 'look'])
  await owner.revoke()
  const fresh = fixture(t, [])
  assert.equal((await call(look)).reason, 'REVOKED')
  assert.equal((await (await connect(fresh.exchange))(look)).reason, 'OUT_OF_SCOPE')
  assert.deepEqual(started(fresh), [])
})

test('the same grant allows different action orders and repeated authorized attempts', async t => {
  for (const order of [[collect, come, look], [look, collect, come], [look, look, look]]) {
    const owner = fixture(t, [look, come, collect])
    const call = await connect(owner.exchange)
    for (const name of order) assert.equal((await call(name)).state, 'COMPLETED')
    assert.equal((await call('status')).remaining, 0)
    assert.equal((await call(look)).reason, 'BUDGET_EXHAUSTED')
    assert.equal((await call('observe')).state, 'OBSERVED')
    assert.equal(started(owner).length, 3)
    assert.equal((await call('stop')).state, 'HALT_ACKNOWLEDGED')
    idle(owner)
  }
})

test('the last attempt is consumed before dispatch, with no queue behind it', async t => {
  const owner = fixture(t, [look, come], { budget: 1 })
  const call = await connect(owner.exchange)
  const pending = call(come)
  assert.equal((await call(look)).reason, 'BUSY')
  assert.equal((await pending).state, 'COMPLETED')
  assert.equal((await call(look)).reason, 'BUDGET_EXHAUSTED')
  assert.deepEqual(started(owner), ['comeHere'])
})

test('an absent drop costs one failed attempt and allows an alternative', async t => {
  const owner = fixture(t, [look, collect, come], { scenario: 'absent', budget: 2 })
  const call = await connect(owner.exchange)
  assert.deepEqual(await call(collect), { state: 'FAILED', reason: 'NO_DROPPED_ITEM', recoverable: true })
  assert.equal((await call('status')).remaining, 1)
  const view = (await call('observe')).observation
  assert.deepEqual(view.inventory, [])
  assert.ok(!view.nearby.some(e => e.item))
  assert.equal((await call(look)).observation.facingCommander, true)
  assert.equal((await call(come)).reason, 'BUDGET_EXHAUSTED')
  assert.deepEqual(started(owner), ['collect', 'look'])
})

test('missing commander identity takes precedence over an absent drop', async t => {
  const owner = fixture(t, [collect, come], { scenario: 'absent' })
  const call = await connect(owner.exchange)
  delete owner.world.bot.players.target
  const failure = await call(collect)
  assert.equal(failure.reason, 'COMMANDER_UNSEEN')
  assert.ok(!failure.recoverable)
  assert.ok(owner.signal.aborted)
  assert.equal((await call(come)).state, 'REJECTED')
  assert.deepEqual(started(owner), ['collect'])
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

for (const event of ['stop', 'tool stop', 'inhibit', 'revoke', 'disconnect', 'death', 'end', 'respawn']) {
  test(event + ' interrupts ongoing follow, clears controls and rejects future calls', async t => {
    const owner = fixture(t, [follow])
    const call = await connect(owner.exchange)
    const pending = call(follow)
    await turn()
    await turn()
    assert.equal(owner.world.bot.controlState.forward, true)
    assert.equal((await call(follow)).reason, 'BUSY')
    if (event === 'tool stop') await call('stop')
    else if (['stop', 'inhibit', 'revoke', 'disconnect'].includes(event)) await owner[event]()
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
  const owner = fixture(t, [follow], { ttlMs: 80 })
  const call = await connect(owner.exchange)
  const result = await call(follow)
  assert.equal(result.state, 'CANCELLED')
  assert.equal(result.reason, 'EXPIRED')
  assert.equal((await call('observe')).reason, 'EXPIRED')
  idle(owner)
})

test('only initial negotiation starts the lifetime and it cannot extend that deadline', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const owner = fixture(t, [look])
  assert.equal(owner.initialized, false)
  now = 12_000
  const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }
  await owner.exchange(frame(1, 'initialize', init))
  assert.ok(owner.initialized)
  now += 9_000
  assert.ok(JSON.parse(await owner.exchange(frame(2, 'initialize', init))).error)
  await owner.exchange(frame(undefined, 'notifications/initialized'))
  now += 1_000
  const response = JSON.parse(await owner.exchange(frame(3, 'tools/call', { name: look })))
  assert.equal(response.result.structuredContent.reason, 'EXPIRED')
  assert.deepEqual(started(owner), [])
})

test('owner STOP before initialization prevents a late handshake', async t => {
  const owner = fixture(t, [look])
  await owner.stop()
  await assert.rejects(connect(owner.exchange))
  assert.equal(owner.initialized, false)
  assert.deepEqual(started(owner), [])
})

test('cancelling a pending MCP pickup revokes before the next frame and clears controls', async t => {
  const owner = fixture(t, [collect, look], { scenario: 'interrupt' })
  const call = await connect(owner.exchange)
  const pending = owner.exchange(frame('grab', 'tools/call', { name: collect }))
  await turn()
  await turn()
  assert.equal(owner.world.bot.controlState.forward, true)
  const cancel = owner.exchange(frame(undefined, 'notifications/cancelled', { requestId: 'grab', reason: 'private' }))
  assert.equal(owner.signal.reason, 'CANCELLED')
  idle(owner)
  assert.equal((await call(look)).reason, 'CANCELLED')
  assert.equal(await cancel, undefined)
  assert.equal(await pending, undefined)
  assert.deepEqual(started(owner), ['collect'])
  assert.deepEqual(owner.world.bot.inventory.items(), [])
  assert.ok(owner.world.bot.entities[3])
})

test('independent STOP interrupts every delayed effect before it changes the world', async t => {
  for (const name of [look, come, collect]) {
    const owner = fixture(t, [look, come, collect], { scenario: 'interrupt' })
    const call = await connect(owner.exchange)
    const pending = call(name)
    await turn()
    await turn()
    assert.equal(owner.events().at(-1).state, 'RUNNING')
    if (name !== look) assert.ok(owner.world.bot.controlState.forward)
    const halt = owner.stop()
    assert.equal(owner.signal.reason, 'STOP')
    assert.equal((await call(look)).reason, 'STOP')
    assert.equal((await halt).state, 'HALT_ACKNOWLEDGED')
    assert.equal((await pending).state, 'CANCELLED')
    assert.equal(owner.world.bot.entity.yaw, undefined)
    assert.equal(owner.world.bot.entity.position.x, 0)
    assert.deepEqual(owner.world.bot.inventory.items(), [])
    assert.deepEqual(started(owner).length, 1)
    idle(owner)
  }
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
