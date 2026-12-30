import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as turn } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Vec3 } from 'vec3'
import { enableMovement } from './movement.js'

const commander = '00000000-0000-4000-8000-000000000001'
const step = () => new Vec3(1, 64, 0)
const safe = () => ({ air: 300, inWater: false, nextStepInWater: false,
  entitiesObserved: true, creeperDistance: null, observedAt: Date.now() })

// Instrument the actual movement adapter and controller. No Minecraft client.
function fixture(t, options = {}) {
  const effects = [], reports = []
  const signal = new AbortController()
  const target = { id: 2, position: new Vec3(5, 64, 0) }
  const bot = new EventEmitter()
  const state = { valid: true, time: 0, read: p => p ? safe() : null }
  bot.entity = { id: 1, position: new Vec3(0, 64, 0), eyeHeight: 1.62 }
  bot.players = { commander: { uuid: commander, entity: target } }
  bot._client = new EventEmitter()
  bot._client.cipher = {}
  bot.registry = { blocksByName: { water: { id: 1 } } }
  bot.loadPlugin = () => {}
  bot.pathfinder = {
    goal: null,
    setMovements() {},
    *getPathFromTo() { yield { result: { status: 'success', path: [step()] } } },
    setGoal(goal) {
      this.goal = goal
      if (goal) effects.push('goal')
      bot.emit('path_reset', 'goal_updated')
    }
  }
  bot.controlState = { forward: false, jump: false }
  bot.setControlState = (key, value) => {
    if (value) effects.push(key)
    if (key === 'jump' && value) bot.jumpQueued = true
    bot.controlState[key] = value
  }
  bot.clearControlStates = () => {
    for (const key of Object.keys(bot.controlState)) bot.setControlState(key, false)
  }
  bot.physics = { simulatePlayer(s) {
    if (s.jumpQueued || Object.values(s.control).some(Boolean)) effects.push('physics')
    return s
  } }
  bot.chat = () => effects.push('chat')
  bot.look = async () => { effects.push('look'); bot.entity.yaw = -Math.PI / 2; bot.entity.pitch = 0 }
  bot.lookAt = async () => bot.look()
  let dispatch
  const halt = enableMovement(bot, commander, (event, data) => reports.push({ event, ...data }), {
    signal: signal.signal, bindExecutive: fn => { dispatch = fn },
    authority: () => state.valid && state.time < 60_000,
    movements: { blocksToAvoid: new Set(), exclusionAreasStep: [] },
    telemetry: { readState: p => state.read(p), dispose() {} },
    ...options
  })
  t.after(() => halt.dispose())
  const command = (kind = 'comeHere') => dispatch(kind)
  const route = (path = [step()], status = 'success') => bot.emit('path_update', { status, path })
  const start = async () => {
    const task = await command()
    await turn()
    assert.ok(bot.pathfinder.goal)
    route()
    bot.setControlState('forward', true)
    bot.setControlState('jump', true)
    assert.ok(bot.controlState.forward && bot.jumpQueued)
    return task
  }
  const idle = () => {
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(bot.jumpQueued, false)
    assert.ok(Object.values(bot.controlState).every(value => value === false))
  }
  return { bot, command, start, signal, state, effects, idle, halt, route, target, reports }
}

test('approach waits through route reset, checks a new step and verifies arrival after path.shift()', async t => {
  const f = fixture(t)
  const task = await f.start()
  const goal = f.bot.pathfinder.goal
  f.bot.emit('path_reset', 'block_updated')
  f.bot.emit('physicsTick')
  await turn()
  assert.equal(f.halt.controller.activeTaskId, task.taskId)
  const before = [...f.effects]
  f.bot.setControlState('forward', true)
  f.route([step()], 'partial')
  f.bot.setControlState('forward', true)
  assert.deepEqual(f.effects, before)
  const route = [step()]
  f.route(route)
  f.bot.setControlState('forward', true)
  assert.equal(f.bot.controlState.forward, true)
  route.shift()
  f.bot.entity.position = f.target.position.clone()
  f.bot.emit('goal_reached', {})
  assert.equal(f.halt.controller.activeTaskId, task.taskId)
  f.bot.emit('goal_reached', goal)
  assert.equal((await task.completion).state, 'COMPLETED')
  f.idle()
})

for (const failure of ['stuck', 'noPath', 'hazard']) {
  test('approach still trips on ' + failure, async t => {
    const f = fixture(t)
    const task = await f.start()
    if (failure === 'noPath') f.route([], 'noPath')
    else {
      f.bot.emit('path_reset', failure === 'stuck' ? 'stuck' : 'block_updated')
      if (failure === 'hazard') {
        f.state.read = () => ({ ...safe(), creeperDistance: 3 })
        f.bot.emit('physicsTick')
      }
    }
    const result = await task.completion
    assert.equal(result.state, 'CANCELLED')
    assert.equal(result.reason, failure === 'hazard' ? 'CREEPER_NEARBY' : 'UNKNOWN_STATE')
    f.idle()
  })
}

test('approach controller timeout remains distinct from cancellation', async t => {
  const f = fixture(t, { controllerOptions: { limits: { comeHereMs: 10 } } })
  const task = await f.command()
  const result = await task.completion
  assert.equal(result.state, 'TIMED_OUT')
  assert.equal(result.reason, 'TIME_LIMIT')
  f.idle()
})

for (const event of ['stop', 'inhibit', 'expiry', 'death', 'respawn', 'end', 'gone', 'replaced']) {
  test('active approach rejects late goals, turns, controls and success after ' + event, async t => {
    const f = fixture(t)
    const task = await f.start()
    const goal = f.bot.pathfinder.goal
    const before = [...f.effects]
    if (event === 'stop') void f.halt.controller.stop()
    else if (event === 'inhibit') f.signal.abort()
    else if (event === 'expiry') {
      f.state.time = 60_000 // Timer has not fired. Mineflayer consumes held controls before physicsTick.
      f.bot.physics.simulatePlayer({ jumpQueued: f.bot.jumpQueued, control: { ...f.bot.controlState } })
    } else if (event === 'gone' || event === 'replaced') {
      if (event === 'gone') f.bot.emit('entityGone', f.target)
      else {
        f.bot.players.commander.entity = { ...f.target }
        f.bot.emit('entitySpawn', f.bot.players.commander.entity)
      }
    } else f.bot.emit(event)
    f.idle()
    f.bot.entity.position = f.target.position.clone()
    f.bot.pathfinder.setGoal(goal)
    f.route()
    f.bot.emit('goal_reached', goal)
    f.bot.emit('physicsTick')
    f.bot.setControlState('forward', true)
    await f.bot.look()
    const result = await task.completion
    assert.equal(result.state, 'CANCELLED')
    assert.equal(result.movementStopped, false)
    if (event === 'stop') assert.equal(result.reason, 'STOP')
    if (event === 'gone' || event === 'replaced') assert.equal(result.reason, 'TARGET_CHANGED')
    assert.deepEqual(f.effects, before)
    f.idle()
  })
}

test('expiry between asynchronous preplan and goal installation never admits a goal', async t => {
  const f = fixture(t)
  const pause = Promise.withResolvers()
  f.state.read = p => p.x === 0 ? safe() : pause.promise
  const task = await f.command()
  await turn()
  f.state.time = 60_000
  pause.resolve(safe())
  assert.equal((await task.completion).state, 'CANCELLED')
  assert.deepEqual(f.effects, [])
  f.idle()
})

for (const action of ['control', 'pathfinder turn']) {
  test('inhibit asserted by final route read blocks ' + action, async t => {
    const f = fixture(t)
    const task = await f.start()
    const before = [...f.effects]
    f.state.read = () => { f.state.valid = false; return safe() }
    if (action === 'control') f.bot.setControlState('jump', true)
    else await f.bot.look()
    f.idle()
    assert.equal((await task.completion).reason, 'UNAUTHORIZED')
    f.state.valid = true
    assert.notEqual((await (await f.command('look')).completion).state, 'COMPLETED')
    assert.deepEqual(f.effects, before)
  })
}

test('lookAt cannot forward a stale orientation to Mineflayer look', async t => {
  const f = fixture(t)
  f.bot.lookAt = async () => { f.state.valid = false; await f.bot.look() }
  const task = await f.command('look')
  assert.equal((await task.completion).state, 'CANCELLED')
  assert.deepEqual(f.effects, [])
  f.idle()
})

test('delayed orientation after independent STOP cannot restart an effect', async t => {
  const f = fixture(t)
  const pause = Promise.withResolvers()
  f.bot.lookAt = async () => { await pause.promise; await f.bot.look() }
  const task = await f.command('look')
  const stop = f.halt.controller.stop()
  pause.resolve()
  assert.equal((await stop).haltState, 'acknowledged')
  assert.equal((await task.completion).state, 'CANCELLED')
  assert.deepEqual(f.effects, [])
  f.idle()
})

test('only literal synchronous true admits owner authority', async t => {
  for (const authority of [null, undefined, () => 1, async () => true, () => { throw Error() }]) {
    const f = fixture(t, { authority })
    const task = await f.command('look')
    assert.equal((await task.completion).state, 'CANCELLED')
    assert.deepEqual(f.effects, [])
    f.idle()
  }
})

test('owner-bound movement ignores ordinary chat and invokes only signed commander STOP', async t => {
  let stopped = 0
  const f = fixture(t, { ownerStop: () => { stopped++ } })
  const task = await f.start()
  const before = [...f.effects]
  const packet = (text, index, extra = {}) => f.bot._client.emit('playerChat', {
    sender: commander, plainMessage: '!sara ' + text, verified: true, globalIndex: index, ...extra
  })
  packet('follow', 0)
  packet('look', 1)
  packet('ask come over', 2)
  packet('stop', 3, { verified: false })
  packet('stop', 4, { sender: '00000000-0000-4000-8000-000000000002' })
  await turn()
  assert.equal(stopped, 0)
  assert.equal(f.halt.controller.activeTaskId, task.taskId)
  packet('stop', 5) // high-level event alone has no wire proof
  assert.equal(stopped, 0)
  const require = createRequire(import.meta.url)
  const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const client = f.bot._client
  client.version = '1.21.11'
  const session = '00000000-0000-4000-8000-000000000002'
  require('minecraft-protocol/src/client/chat')(client, {})
  const keyBytes = publicKey.export({ format: 'der', type: 'spki' })
  client.emit('player_info', { data: [{ uuid: commander, chatSession: { uuid: session, publicKey: { keyBytes } } }] })
  const timestamp = BigInt(Date.now() - 10), text = '!sara stop'
  const body = concat('i32', 1, 'UUID', commander, 'UUID', session, 'i32', 0, 'i64', 0n,
    'i64', timestamp / 1000n, 'i32', Buffer.byteLength(text), 'pstring', text, 'i32', 0)
  client.emit('player_chat', { senderUuid: commander, globalIndex: 6, index: 0, plainMessage: text, timestamp,
    salt: 0n, signature: sign('RSA-SHA256', body, privateKey), previousMessages: [] })
  assert.equal(stopped, 1)
  f.idle()
  assert.equal((await task.completion).state, 'CANCELLED')
  assert.deepEqual(f.effects, before)
})

// Fixed wall clock for the real wire proof and the pinned handler's Date.now().
// The movement fixture and the monotonic session limits need no clock changes.
const require = createRequire(import.meta.url)
const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
const installChat = require('minecraft-protocol/src/client/chat')
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const session = '00000000-0000-4000-8000-000000000002'
const other = '00000000-0000-4000-8000-000000000003'
const wall = 1800000000000

async function signedApproach(t) {
  t.mock.method(Date, 'now', () => wall)
  let stops = 0
  const f = fixture(t, { ownerStop() {
    stops++
    f.state.valid = false
    return f.halt.controller.stop()
  } })
  t.after(() => f.halt.controller.stop())
  const client = f.bot._client
  client.version = '1.21.11'
  installChat(client, {})
  const keyBytes = publicKey.export({ format: 'der', type: 'spki' })
  client.emit('player_info', { data: [commander, other].map(uuid => ({ uuid,
    chatSession: { uuid: session, publicKey: { keyBytes } } })) })
  const verified = []
  client.on('playerChat', packet => verified.push(packet.verified))
  function send({ lead = 185, sender = commander, signingSession = session, text = '!sara stop',
    signedText = text, index = 0, globalIndex = index, corrupt, unsigned, decorated } = {}) {
    const timestamp = BigInt(wall + lead)
    const body = concat('i32', 1, 'UUID', sender, 'UUID', signingSession, 'i32', index, 'i64', 0n,
      'i64', timestamp / 1000n, 'i32', Buffer.byteLength(signedText), 'pstring', signedText, 'i32', 0)
    const signature = unsigned ? undefined : sign('RSA-SHA256', body, privateKey)
    if (corrupt) signature[0] ^= 1
    client.emit('player_chat', { senderUuid: sender, globalIndex, index, plainMessage: text,
      timestamp, salt: 0n, signature, previousMessages: [],
      unsignedChatContent: decorated ? { type: 'string', value: text } : undefined })
  }
  const task = await f.start()
  const before = [...f.effects]
  const refusals = () => f.reports.filter(r => r.event === 'signed_stop_refused')
  function stillMoving() {
    assert.equal(stops, 0)
    assert.equal(f.state.valid, true)
    assert.equal(f.halt.controller.activeTaskId, task.taskId)
    assert.ok(f.bot.controlState.forward && f.bot.jumpQueued)
    assert.deepEqual(f.effects, before)
  }
  return { ...f, send, task, before, verified, refusals, stillMoving, stops: () => stops }
}

for (const [lead, text] of [
  [-10, '!sara stop'], [5, '!sara stop'], [20, '!sara stop'], [185, '!sara stop'], [250, '!sara stop'],
  [-10, '!Sara stop'], [20, '!sara STOP'], [185, '!sara stop '],
  [-10, '!sara cancel'], [250, ' !SaRa CaNcEl ']
]) {
  test('owner signed ' + JSON.stringify(text) + ' revokes active authority synchronously at ' + lead + ' ms', async t => {
    const f = await signedApproach(t)
    f.send({ lead, text })
    assert.deepEqual(f.verified, [lead < 0])
    assert.equal(f.stops(), 1)
    assert.equal(f.state.valid, false)
    f.idle()
    const final = await f.task.completion
    assert.equal(final.state, 'CANCELLED')
    assert.equal(final.reason, 'STOP')
    assert.equal(final.movementStopped, false)
    f.bot.setControlState('forward', true)
    await f.bot.look()
    assert.deepEqual(f.effects, f.before)
    assert.deepEqual(f.refusals(), [])
    f.idle()
  })
}

for (const [name, packet, reason] of [
  ['lead 251 ms', { lead: 251 }, 'CLOCK'],
  ['expired', { lead: -430000 }, 'CLOCK'],
  ['bad signature', { corrupt: true }, 'SIGNATURE'],
  ['unsigned', { unsigned: true }, 'SIGNATURE'],
  ['different sender with valid signature', { sender: other }, 'COMMANDER'],
  ['wrong signing session', { signingSession: other }, 'SIGNATURE'],
  ['unsigned decoration', { decorated: true }, 'SIGNATURE'],
  ['altered signed body', { signedText: '!sara look' }, 'SIGNATURE'],
  ['invalid index', { globalIndex: -1 }, 'INDEX'],
  ['extra arguments', { text: '!sara stop private-data' }, 'STOP_TEXT'],
  ['ambiguous alias', { text: '!sara cancel stop' }, 'STOP_TEXT'],
  ['unrecognized suffix', { text: '!sara stopping' }, 'STOP_TEXT'],
  ['extra internal whitespace', { text: ' !sara  stop ' }, 'STOP_TEXT'],
  ['alias past ceiling', { text: '!sara CANCEL ', lead: 251 }, 'CLOCK'],
  ['alias from another player', { text: '!sara cancel', sender: other }, 'COMMANDER'],
  ['alias from another session', { text: '!sara cancel', signingSession: other }, 'SIGNATURE'],
  ['altered case after signing', { text: '!Sara stop', signedText: '!sara stop' }, 'SIGNATURE'],
  ['added space after signing', { text: '!sara stop ', signedText: '!sara stop' }, 'SIGNATURE']
]) {
  test('owner refuses STOP with ' + name + ' and reports only a fixed code', async t => {
    const f = await signedApproach(t)
    f.send(packet)
    f.stillMoving()
    assert.deepEqual(f.refusals(), [{ event: 'signed_stop_refused', reason }])
  })
}

test('a signed STOP cannot authenticate a different projection of the same command', async t => {
  const f = await signedApproach(t)
  f.bot._client.prependOnceListener('playerChat', packet => { packet.plainMessage = '!sara stop' })
  f.send({ lead: -10, text: '!Sara stop ' })
  assert.deepEqual(f.verified, [true])
  f.stillMoving()
  assert.deepEqual(f.refusals(), [{ event: 'signed_stop_refused', reason: 'SIGNATURE' }])
})

for (const text of ['!sara stop', '!Sara CANCEL']) {
  test('replaying signed ' + text + ' at a fresh global index cannot stop a session', async t => {
    const f = await signedApproach(t)
    f.bot._client.cipher = null
    f.send({ lead: -10, text })
    f.bot._client.cipher = {}
    f.send({ lead: -10, text, globalIndex: 1 })
    assert.deepEqual(f.verified, [true, true])
    f.stillMoving()
    assert.deepEqual(f.refusals().map(r => r.reason), ['TRANSPORT', 'SIGNATURE'])
  })
}

test('future-dated ordinary signed commands cannot cross the owner boundary', async t => {
  const f = await signedApproach(t)
  for (const [index, text] of ['!sara follow', '!sara look', '!sara come', '!sara collect'].entries()) {
    f.send({ text, index, lead: 20 })
    f.stillMoving()
  }
  assert.deepEqual(f.verified, [false, false, false, false])
  assert.deepEqual(f.refusals(), [])
})
