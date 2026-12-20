import { signedFixture } from './signed-fixture.mjs'
import { register as registerLifecycleCases } from './lifecycle.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createRequire } from 'node:module'
import { observeChatWire } from './chat-admission.js'
import { Vec3 } from 'vec3'
import { commandEnvelope, commandReply, enableMovement, isWater } from './movement.js'
const uuid = '00000000-0000-4000-8000-000000000001'
const envelope = text => ({ source: 'authenticated_player_chat', senderUuid: uuid, identityVerified: true, text })
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const dry = () => ({ air: 300, inWater: false, nextStepInWater: false, entitiesObserved: true,
  creeperDistance: null, sampledAt: Date.now(), observedAt: Date.now() })
function fixture({ readState = dry, report, limits = {}, preplan, policy, manualRoute = false, inference, now } = {}) {
  const bot = new EventEmitter()
  bot._client = new EventEmitter(); bot._client.cipher = {}
  bot.entity = { id: 1, position: new Vec3(0.5, 1, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false }
  bot.players = { commander: { uuid, entity: { position: new Vec3(5.5, 1, 0.5) } } }
  const acts = []; const reports = []
  bot.controlState = { forward: false, jump: false, sprint: false }
  bot.setControlState = (key, value) => { bot.controlState[key] = value; acts.push([key, value]) }
  // Match Mineflayer physics.js: clearControlStates calls the CURRENT wrapper.
  bot.clearControlStates = () => { for (const key of Object.keys(bot.controlState)) bot.setControlState(key, false) }
  bot.chat = text => acts.push(['chat', text])
  bot.registry = { blocksByName: { water: { id: 1 } } }
  let route
  bot.pathfinder = {
    setMovements() {},
    setGoal(goal, dynamic) { this.goal = goal; this.dynamic = dynamic; bot.emit('goal_updated', goal); bot.emit('path_reset', 'goal_updated'); bot.clearControlStates(); acts.push(['goal', goal]) },
    getPathFromTo: function* () { if (Array.isArray(preplan)) { for (const result of preplan) yield {result}; return } yield { result: preplan ?? { status: 'success', path: [{ x: 1.5, y: 1, z: 0.5, toBreak: [], toPlace: [] }] } } }
  }
  bot.loadPlugin = () => {
    bot.on('physicsTick', () => {
      if (!bot.pathfinder.goal || manualRoute) return
      route ??= [{ x: 1.5, y: 1, z: 0.5, toBreak: [], toPlace: [] }, { x: 2.5, y: 1, z: 0.5, toBreak: [], toPlace: [] }]
      bot.emit('path_update', { status: 'success', path: route })
      bot.setControlState('forward', true)
    })
  }
  const movements = { blocksToAvoid: new Set(), exclusionAreasStep: [] }
  const shutdown = new AbortController()
  const halt = enableMovement(bot, uuid, report ?? ((event, detail) => reports.push({ event, ...detail })), {
    policy, inference, confirmationNow:now, telemetry: { readState, dispose() {} }, movements, signal: shutdown.signal,
    controllerOptions: { limits: { haltMs: 20, stopWaitMs: 20, ...limits } }, readTimeoutMs: 10, haltTimeoutMs: 10
  })
  return { bot, acts, reports, halt, controller: halt.controller, shutdown,
    packet(text, globalIndex = 0, extra = {}) { bot._client.emit('playerChat', { sender: uuid, plainMessage: text, globalIndex, verified: true, ...extra }) },
    ...(inference ? signedFixture(bot, uuid) : {}),
    async close() { shutdown.abort(); await flush(); halt.dispose() },
    get route() { return route } }
}

test('recovered command admission requires authenticated commander and movement command', () => {
  const packet = { sender: uuid, authenticated: true, plainMessage: '!sara come-here' }
  assert.equal(commandEnvelope(packet, uuid)?.senderUuid, uuid)
  for (const extra of [{ authenticated: false }, { sender: '23d762da-e683-4b0c-82a1-d77c201ec6a8' }, { plainMessage: '!sara gather oak_log 2' }]) assert.equal(commandEnvelope({ ...packet, ...extra }, uuid), null)
})
test('water recognizes waterlogged blocks; STOP acknowledgement never claims cessation', () => {
  assert.ok(isWater({ name: 'water' }))
  assert.ok(isWater({ name: 'oak_stairs', getProperties: () => ({ waterlogged: true }) }))
  assert.equal(isWater(null), false)
  assert.equal(commandReply('follow', { accepted: true }), 'Following you.')
  assert.equal(commandReply('comeHere', { accepted: true }), 'Coming over.')
  assert.equal(commandReply('stop', { stopped: true }), null)
  assert.match(commandReply('stop', { haltState: 'acknowledged' }), /unverified/)
})
test('safe dry goal and pathfinder controls pass R2, STOP clears active states', async () => {
  const f = fixture(); const task = await f.controller.handle(envelope('!sara follow')); await flush()
  assert.ok(f.bot.pathfinder.goal)
  f.bot.emit('physicsTick'); await flush()
  assert.equal(f.bot.controlState.forward, true)
  const stopped = await f.controller.stop()
  assert.equal(stopped.haltState, 'acknowledged'); assert.equal(stopped.movementStopped, false)
  assert.equal(f.bot.controlState.forward, false); assert.equal(f.bot.pathfinder.goal, null)
  assert.equal((await task.completion).state, 'CANCELLED'); await f.close()
})
test('come-here snapshots destination while follow remains active near commander', async () => {
  const f = fixture(); const task = await f.controller.handle(envelope('!sara come')); await flush()
  const goal = f.bot.pathfinder.goal
  f.bot.players.commander.entity.position = new Vec3(9, 1, 0.5)
  assert.equal(goal.x, 5)
  f.bot.entity.position = new Vec3(5, 1, 0.5); f.bot.emit('goal_reached'); await flush()
  assert.equal((await task.completion).state, 'COMPLETED')
  const follow = await f.controller.handle(envelope('!sara follow')); await flush()
  f.bot.emit('goal_reached'); await flush(); assert.equal(f.controller.activeTaskId, follow.taskId)
  await f.close()
})
for (const [reason, override] of [
  ['UNKNOWN_STATE', { nextStepInWater: undefined }], ['UNKNOWN_STATE', { entitiesObserved: false }],
  ['UNKNOWN_STATE', { observedAt: 0 }], ['WATER_UNSAFE', { nextStepInWater: true }],
  ['WATER_EXIT_REQUIRED', { inWater: true }], ['CREEPER_NEARBY', { creeperDistance: 6 }]
]) test(`unsafe pregoal ${reason} cancels with no ordinary actuation`, async () => {
  const f = fixture({ readState: () => ({ ...dry(), ...override }) })
  const task = await f.controller.handle(envelope('!sara follow'))
  const final = await task.completion; await flush()
  assert.equal(final.reason, reason); assert.equal(final.state, 'CANCELLED')
  assert.equal(f.acts.some(([key, value]) => key === 'goal' && value !== null), false)
  assert.equal(f.bot.controlState.jump, false)
  if (reason === 'WATER_EXIT_REQUIRED') assert.equal(f.reports.find(r => r.event === 'movement_safety').recovery, 'unavailable_no_verified_escape')
  await f.close()
})
test('state change after a safe check blocks controls synchronously and clears Mineflayer states', async () => {
  let unsafe = false
  const f = fixture({ readState: () => ({ ...dry(), nextStepInWater: unsafe }) })
  const task = await f.controller.handle(envelope('!sara follow')); await flush()
  f.bot.emit('physicsTick'); await flush(); assert.equal(f.bot.controlState.forward, true)
  unsafe = true
  f.bot.setControlState('jump', true)
  assert.equal(f.bot.controlState.forward, false); assert.equal(f.bot.controlState.jump, false)
  assert.equal((await task.completion).reason, 'WATER_UNSAFE')
  f.bot.setControlState('forward', true); assert.equal(f.bot.controlState.forward, false)
  await f.close()
})
test('actual mutable route reference advances to next pathfinder step', async () => {
  const seen = []
  const f = fixture({ readState: step => { seen.push(step?.x); return dry() } })
  await f.controller.handle(envelope('!sara follow')); await flush(); f.bot.emit('physicsTick'); await flush()
  f.route.shift(); f.bot.setControlState('jump', false)
  assert.equal(seen.at(-1), 2.5); await f.close()
})
test('hung telemetry reads terminate before any goal and STOP interrupts pending reads', async () => {
  const f = fixture({ readState: () => new Promise(() => {}) })
  const task = await f.controller.handle(envelope('!sara follow'))
  assert.equal((await task.completion).reason, 'STATE_UNAVAILABLE'); await f.close()
  let resolve
  const g = fixture({ readState: () => new Promise(yes => { resolve = yes }) })
  const pending = await g.controller.handle(envelope('!sara follow')); await flush()
  await g.controller.stop(); resolve(dry()); await flush()
  assert.equal((await pending.completion).reason, 'STOP')
  assert.equal(g.acts.some(([key, goal]) => key === 'goal' && goal), false); await g.close()
})
test('chat verified field, encryption, roster and replay index all gate actuation', async () => {
  const f = fixture()
  f.packet('!sara follow', 0, { verified: undefined }); f.packet('!sara follow', 0, { verified: false }); await flush()
  assert.equal(f.controller.activeTaskId, null)
  f.packet('!sara follow', 1); await flush(); assert.ok(f.controller.activeTaskId)
  f.packet('!sara stop', 1); await flush(); assert.ok(f.controller.activeTaskId)
  f.packet('!sara stop', 2); await flush(); assert.equal(f.controller.activeTaskId, null)
  assert.equal(f.reports.filter(r => r.event === 'movement_ignored').length, 3)
  f.bot._client.cipher = null; f.packet('!sara follow', 3); await flush(); assert.equal(f.controller.activeTaskId, null)
  f.bot._client.cipher = {}
  f.bot.players = {}; f.packet('!sara follow', 4); await flush(); assert.equal(f.controller.activeTaskId, null)
  f.bot.players = { commander: { uuid, entity: { position: new Vec3(5.5, 1, 0.5) } } }
  f.packet('!sara follow', 5, { sender: '11111111-1111-4111-8111-111111111111' })
  f.packet('!sara follow', 6, { globalIndex: undefined }); await flush()
  assert.equal(f.controller.activeTaskId, null)
  await f.close()
})
test('command diagnostics identify each gate without carrying packet fields', async () => {
  const f = fixture()
  try {
    f.packet('ordinary chat', 1)
    assert.equal(f.reports.length, 0)
    f.packet('!sara other', undefined, { globalIndex: undefined, verified: false, sender: 'other',
      raw: 'private', signature: 'private' })
    await flush()
    const checks = f.reports.find(x => x.event === 'movement_ignored')
    assert.deepEqual(checks, { event: 'movement_ignored', signatureVerified: false,
      encryptedTransport: true, commanderMatched: false, commanderInRoster: true, indexPresent: false,
      indexValid: false, indexFresh: false, commandParsed: false })
    f.packet('!sara follow', -1)
    await flush()
    assert.equal(f.reports.at(-1).indexPresent, true)
    assert.equal(f.reports.at(-1).indexValid, false)
    f.bot._client.cipher = null
    f.bot.players = {}
    f.packet('!sara follow', 1)
    await flush()
    assert.equal(f.reports.at(-1).encryptedTransport, false)
    assert.equal(f.reports.at(-1).commanderInRoster, false)
  } finally { await f.close() }
})

test('pinned protocol produces the signed playerChat shape, including first index zero', async () => {
  const require = createRequire(import.meta.url)
  const installChat = require('minecraft-protocol/src/client/chat')
  const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const session = '00000000-0000-4000-8000-000000000002'
  const keyBytes = publicKey.export({ format: 'der', type: 'spki' })
  const f = fixture()
  const client = f.bot._client
  client.version = '1.21.11'
  client.write = () => {}
  installChat(client, {})
  const key = () => client.emit('player_info', { data: [{ uuid, chatSession: {
    uuid: session, publicKey: { keyBytes }
  } }] })
  function wire(plainMessage, globalIndex, index, { future = false, decorated = false } = {}) {
    const timestamp = BigInt(Date.now() + (future ? 5000 : -1000))
    const body = concat('i32', 1, 'UUID', uuid, 'UUID', session, 'i32', index, 'i64', 0n,
      'i64', timestamp / 1000n, 'i32', Buffer.byteLength(plainMessage), 'pstring', plainMessage, 'i32', 0)
    client.emit('player_chat', { senderUuid: uuid, globalIndex, index, plainMessage, timestamp, salt: 0n,
      signature: sign('RSA-SHA256', body, privateKey), previousMessages: [],
      unsignedChatContent: decorated ? { type: 'string', value: plainMessage } : undefined })
  }
  try {
    wire('!sara follow', 0, 0)
    await flush()
    assert.equal(f.reports.at(-1).chatSessionKnown, false)
    assert.equal(f.reports.at(-1).signaturePresent, true)
    key()
    wire('!sara follow', 0, 0)
    await flush()
    assert.ok(f.controller.activeTaskId)
    wire('!sara stop', 0, 1)
    await flush()
    assert.ok(f.controller.activeTaskId)
    assert.equal(f.reports.at(-1).signatureVerified, true)
    assert.equal(f.reports.at(-1).indexFresh, false)
    wire('!sara stop', 1, 2, { future: true })
    await flush()
    assert.equal(f.reports.at(-1).timestampAhead, true)
    assert.equal(f.reports.at(-1).signatureVerified, false)
    wire('!sara stop', 1, 3, { decorated: true })
    await flush()
    assert.equal(f.reports.at(-1).unsignedDecoration, true)
    assert.equal(f.reports.at(-1).signatureVerified, false)
    wire('!sara stop', 1, 4)
    await flush()
    assert.equal(f.controller.activeTaskId, null)
  } finally { await f.close() }
})

test('rapid replacements let only the latest accepted command resume', async () => {
  const f = fixture(); f.packet('!sara follow', 1); await flush()
  f.packet('!sara come', 2); f.packet('!sara follow', 3); await flush()
  const live = f.controller.events.filter(e => e.state === 'RUNNING')
  assert.deepEqual(live.map(e => e.kind), ['follow', 'follow'])
  await f.close()
})
test('disconnect and global shutdown prevent queued callbacks from restarting controls', async () => {
  for (const end of [f => f.bot.emit('end'), f => f.shutdown.abort()]) {
    const f = fixture(); const task = await f.controller.handle(envelope('!sara follow')); await flush()
    f.bot.emit('physicsTick'); end(f); await flush()
    assert.equal((await task.completion).state, 'CANCELLED')
    f.bot.setControlState('forward', true); f.packet('!sara follow', 7); await flush()
    assert.equal(f.bot.controlState.forward, false); assert.equal(f.controller.activeTaskId, null); await f.close()
  }
})
test('incomplete planning rejects goal, and reporting failures cannot strand tasks', async () => {
  const f = fixture({ preplan: { status: 'noPath', path: [] }, report: () => { throw Error('disk unavailable') } })
  const task = await f.controller.handle(envelope('!sara follow'))
  assert.equal((await task.completion).state, 'CANCELLED'); await f.close()
})
test('deadline expiration cancels ordinary movement and leaves one terminal state', async () => {
  const f = fixture({ limits: { followMs: 8 } })
  const task = await f.controller.handle(envelope('!sara follow')); const final = await task.completion
  assert.equal(final.state, 'TIMED_OUT'); assert.equal(final.reason, 'TIME_LIMIT')
  assert.equal(f.bot.pathfinder.goal, null); assert.equal(f.controller.events.filter(e => e.state === 'TIMED_OUT').length, 1)
  await f.close()
})

test('reliable already-submerged state wins over unavailable ordinary planning', async () => {
  const f = fixture({ readState: () => ({ ...dry(), inWater: true, nextStepInWater: true }), preplan: { status: 'noPath', path: [] } })
  const task = await f.controller.handle(envelope('!sara follow'))
  assert.equal((await task.completion).reason, 'WATER_EXIT_REQUIRED')
  await f.close()
})


test('pre-spawn setup failures fail closed without throwing from spawn listener', async () => {
  const bot = new EventEmitter(); bot._client = new EventEmitter()
  bot.clearControlStates = () => {}
  const errors = []; bot.on('error', error => errors.push(error.message))
  const halt = enableMovement(bot, uuid, () => { throw Error('report unavailable') })
  bot.entity = { position: new Vec3(0, 0, 0) }
  bot.registry = {}
  bot.loadPlugin = () => { throw Error('unsupported registry') }
  assert.doesNotThrow(() => bot.emit('spawn'))
  await flush(); assert.deepEqual(errors, ['MOVEMENT_SETUP_FAILED'])
  assert.equal(halt.controller, undefined); halt.dispose()
})

test('disposal permanently gates admission even when halt throws', async () => {
  const f = fixture()
  const task = await f.controller.handle(envelope('!sara follow')); await flush()
  f.bot.on('goal_updated', goal => { if (goal === null) throw Error('transport failed') })
  assert.throws(() => f.halt.dispose(), /HALT_FAILED|transport failed/)
  const final = await task.completion
  assert.equal(final.state, 'CANCELLED')
  f.packet('!sara follow', 50); f.bot.setControlState('forward', true); await flush()
  assert.equal(f.bot.controlState.forward, false)
  assert.equal(f.controller.activeTaskId, null)
  f.bot.removeAllListeners('goal_updated'); await f.close()
})


test('throwing telemetry preserves STATE_UNAVAILABLE in controller and monitor reports', async () => {
  const f = fixture({ readState: () => { throw Error('disconnected getter') } })
  const task = await f.controller.handle(envelope('!sara follow'))
  assert.equal((await task.completion).reason, 'STATE_UNAVAILABLE')
  await flush()
  assert.equal(f.reports.find(r => r.event === 'movement_safety').reason, 'STATE_UNAVAILABLE')
  await f.close()
})

for (const policy of ['strict', 'supervised-dry']) {
  test(`Paper wire cache and signed STOP/replay gating (${policy})`, async () => {
    const require = createRequire(import.meta.url)
    const { createSerializer, createDeserializer, states } = require('minecraft-protocol')
    const installChat = require('minecraft-protocol/src/client/chat')
    const { concat } = require('minecraft-protocol/src/transforms/binaryStream')
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const session = '00000000-0000-4000-8000-000000000002'
    const keyBytes = publicKey.export({ format: 'der', type: 'spki' })
    const version = '1.21.11'
    const writer = createSerializer({ state: states.PLAY, version, isServer: true })
    const reader = createDeserializer({ state: states.PLAY, version })
    const f = fixture({ policy })
    const uncorrected = new EventEmitter()
    for (const client of [f.bot._client, uncorrected]) {
      client.version = version
      client.write = () => {}
      installChat(client, {})
      client.emit('player_info', { data: [{ uuid, chatSession: {
        uuid: session, publicKey: { keyBytes }
      } }] })
    }
    const verification = []
    uncorrected.on('playerChat', event => verification.push(event.verified === true))
    function send(plainMessage, index, refs, acknowledged, { lead = -1000, tamper = false, globalIndex = index, replayAt } = {}) {
      const timestamp = BigInt(Date.now() + lead)
      const body = concat('i32', 1, 'UUID', uuid, 'UUID', session, 'i32', index, 'i64', 0n,
        'i64', timestamp / 1000n, 'i32', Buffer.byteLength(plainMessage), 'pstring', plainMessage,
        'i32', acknowledged.length, 'buffer', Buffer.concat(acknowledged))
      const signature = sign('RSA-SHA256', body, privateKey)
      if (tamper) signature[0] ^= 0xff
      const buffer = writer.createPacketBuffer({ name: 'player_chat', params: {
        globalIndex, senderUuid: uuid, index, signature, plainMessage, timestamp, salt: 0n,
        previousMessages: refs.map(id => ({ id })), filterType: 0,
        type: { chatType: 0 }, networkName: { type: 'string', value: 'fixture' }
      } })
      for (const client of [uncorrected, f.bot._client]) {
        const { name, params } = reader.parsePacketBuffer(buffer).data
        assert.equal(typeof params.timestamp, 'object')
        assert.equal(params.timestamp.valueOf(), timestamp)
        client.emit(name, params)
      }
      if (replayAt !== undefined) {
        const { name, params } = reader.parsePacketBuffer(buffer).data
        f.bot._client.emit(name, { ...params, globalIndex: replayAt })
      }
      return signature
    }
    try {
      const first = send('ordinary fixture message', 0, [], [])
      const second = send('!sara follow', 1, [1], [first])
      await flush()
      assert.deepEqual(verification, [true, false], 'pinned verifier alone misses Paper cache slot zero')
      assert.ok(f.controller.activeTaskId)
      send('!sara stop', 2, [1, 2], [second, first])
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      send('!sara follow', 3, [], [], { lead: 5000 })
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(f.reports.at(-1).timestampPresent, true)
      assert.equal(f.reports.at(-1).timestampAhead, true)
      assert.equal(f.reports.at(-1).signatureValidWithoutTime, true)
      assert.equal(f.reports.at(-1).chainAllowsIndex, true)
      assert.ok(f.reports.at(-1).signedDeltaAfterMs >= 4000)
      assert.ok(f.reports.at(-1).signedDeltaBeforeMs >= f.reports.at(-1).signedDeltaAfterMs)
      send('!sara follow', 4, [], [], { lead: -430000 })
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(f.reports.at(-1).timestampExpired, true)
      assert.equal(f.reports.at(-1).signatureValidWithoutTime, true)
      assert.ok(f.reports.at(-1).signedDeltaBeforeMs <= -420000)
      const bounded = send('!sara follow', 5, [], [], { lead: 180 })
      await flush()
      assert.equal(Boolean(f.controller.activeTaskId), policy === 'supervised-dry')
      assert.equal(verification.at(-1), false)
      send('!sara stop', 6, [1], [bounded], { lead: 180 })
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(verification.at(-1), false)
      send('!sara follow', 7, [], [], { lead: 180, globalIndex: 1 })
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(f.reports.at(-1).indexFresh, false)
      send('!sara stop', 8, [], [], { lead: 180, replayAt: 99 })
      await flush()
      assert.equal(f.reports.filter(r => r.event === 'movement_command' && r.kind === 'stop').length,
        policy === 'supervised-dry' ? 3 : 1)
      assert.equal(f.reports.findLast(r => r.event === 'movement_ignored').indexFresh, true)
      const third = send('ordinary signed message', 9, [], [])
      send('!sara follow', 10, [1], [third], { tamper: true, lead: 180 })
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(f.reports.at(-1).packedSignaturesResolved, true)
      assert.equal(f.reports.at(-1).signatureVerified, false)
      assert.equal(f.reports.at(-1).signatureValidWithoutTime, false)
      send('!sara follow', 11, [128], [])
      await flush()
      assert.equal(f.controller.activeTaskId, null)
      assert.equal(f.reports.at(-1).packedReferences, true)
      assert.equal(f.reports.at(-1).packedSignaturesResolved, false)
    } finally { await f.close() }
  })
}

test('malformed timestamp and missing session never yield independent signature proof', () => {
  const client = new EventEmitter()
  const wire = observeChatWire(client)
  try {
    client.emit('player_chat', {
      senderUuid: uuid, globalIndex: 0, plainMessage: '!sara stop', timestamp: 'invalid', previousMessages: []
    })
    const flags = wire.take({ sender: uuid, globalIndex: 0, plainMessage: '!sara stop' })
    assert.equal(flags.timestampPresent, false)
    assert.equal(flags.signedDeltaBeforeMs, null)
    assert.equal(flags.signedDeltaAfterMs, null)
    assert.equal(flags.signatureValidWithoutTime, false)
    assert.equal(flags.chainAllowsIndex, false)
  } finally { wire.dispose() }
})

for (const policy of ['strict', 'supervised-dry']) {
  test(`follow waits after route exhaustion and resumes only on verified route (${policy})`, async () => {
    const seen = []
    const f = fixture({ policy, manualRoute: true, readState: step => {
      seen.push(step)
      return step ? dry() : { ...dry(), nextStepInWater: undefined }
    } })
    try {
      const task = await f.controller.handle(envelope('!sara follow')); await flush()
      const goal = f.bot.pathfinder.goal
      assert.ok(goal)
      const route = [new Vec3(3.5, 1, 0.5)]
      f.bot.emit('path_update', {status:'success',path:route})
      f.bot.setControlState('forward', true)
      assert.equal(f.bot.controlState.forward,true)
      f.bot.entity.position = route.shift()
      f.bot.emit('physicsTick'); await flush()
      assert.equal(f.controller.activeTaskId,task.taskId)
      assert.equal(f.bot.controlState.forward,false)
      assert.equal(seen.at(-1),f.bot.entity.position)
      f.bot.setControlState('forward',true)
      assert.equal(f.bot.controlState.forward,false)
      f.bot.players.commander.entity.position = new Vec3(6.5,1,0.5)
      assert.equal(goal.hasChanged(),true)
      assert.equal(goal.hasChanged(),false)
      f.bot.emit('path_reset','goal_moved')
      f.bot.emit('physicsTick'); await flush()
      assert.equal(f.controller.activeTaskId,task.taskId)
      f.bot.setControlState('jump',true)
      assert.equal(f.bot.controlState.jump,false)
      const next = new Vec3(4.5,1,0.5)
      f.bot.emit('path_update',{status:'success',path:[next]})
      f.bot.setControlState('forward',true)
      assert.equal(f.bot.controlState.forward,true)
      assert.equal(seen.at(-1),next)
      await f.controller.stop()
      assert.equal((await task.completion).reason,'STOP')
      f.bot.emit('path_update',{status:'success',path:[next]})
      f.bot.setControlState('forward',true)
      assert.equal(f.bot.controlState.forward,false)
    } finally { await f.close() }
  })
}
test('waiting follow still trips on unsafe stationary state', async () => {
  let unsafe=false
  const f=fixture({manualRoute:true,readState:step=>({...dry(),entitiesObserved:!unsafe && !!step})})
  try {
    const task=await f.controller.handle(envelope('!sara follow'));await flush()
    unsafe=true
    f.bot.emit('physicsTick');await flush()
    assert.equal((await task.completion).reason,'UNKNOWN_STATE')
    assert.equal(f.bot.pathfinder.goal,null)
  } finally { await f.close() }
})
test('failed replanning remains fail closed', async () => {
  const f=fixture({manualRoute:true})
  try {
    const task=await f.controller.handle(envelope('!sara follow'));await flush()
    f.bot.emit('path_update',{status:'noPath',path:[]})
    assert.equal((await task.completion).reason,'UNKNOWN_STATE')
    f.bot.setControlState('forward',true)
    assert.equal(f.bot.controlState.forward,false)
  } finally { await f.close() }
})

test('partial preplan completes next slice; partial replan never authorizes controls', async () => {
  const step = new Vec3(1.5,1,0.5)
  const f=fixture({manualRoute:true,preplan:[{status:'partial',path:[step]},{status:'success',path:[step]}]})
  try {
    const task=await f.controller.handle(envelope('!sara follow'))
    await new Promise(resolve=>setImmediate(resolve)); await flush()
    assert.ok(f.bot.pathfinder.goal)
    f.bot.emit('path_update',{status:'partial',path:[step]})
    f.bot.setControlState('forward',true)
    assert.equal(f.bot.controlState.forward,false)
    assert.equal(f.controller.activeTaskId,task.taskId)
    f.bot.emit('path_update',{status:'success',path:[step]})
    f.bot.setControlState('forward',true)
    assert.equal(f.bot.controlState.forward,true)
    await f.controller.stop()
  } finally {await f.close()}
})
test('authenticated gameplay status, look and pickup require observed effects', async () => {
  const f=fixture({manualRoute:true})
  try {
    let items=[{name:'stone',count:2}]
    const drop={id:3,name:'item',position:new Vec3(2.5,1,0.5),getDroppedItem:()=>({name:'stone',count:1})}
    f.bot.entities={1:f.bot.entity,2:f.bot.players.commander.entity,3:drop}
    f.bot.players.commander.entity.id=2
    f.bot.players.commander.entity.name='player'
    f.bot.health=20;f.bot.inventory={items:()=>items}
    f.bot.entity.eyeHeight=1.62
    f.bot.lookAt=async q=>{
      const d=q.minus(f.bot.entity.position.offset(0,1.62,0))
      f.bot.entity.yaw=Math.atan2(-d.x,-d.z);f.bot.entity.pitch=Math.atan2(d.y,Math.hypot(d.x,d.z))
    }
    f.packet('!sara status',1,{verified:false});await flush()
    assert.equal(f.reports.some(r=>r.event==='gameplay_observation'),false)
    f.packet('!sara status',1);await flush()
    assert.deepEqual(f.reports.find(r=>r.event==='gameplay_observation').inventory,[{name:'stone',count:2}])
    f.packet('!sara look',2);await flush()
    assert.equal(f.reports.find(r=>r.event==='movement_result'&&r.kind==='look').state,'COMPLETED')
    f.packet('!sara collect',3);await flush()
    assert.ok(f.bot.pathfinder.goal)
    f.bot.emit('playerCollect',f.bot.players.commander.entity,drop)
    f.bot.emit('physicsTick');await flush()
    assert.ok(f.controller.activeTaskId)
    f.bot.emit('playerCollect',f.bot.entity,drop)
    delete f.bot.entities[3]
    f.bot.emit('physicsTick');await flush()
    assert.ok(f.controller.activeTaskId,'pickup packet alone is insufficient')
    items=[{name:'stone',count:3}]
    f.bot.emit('physicsTick');await flush()
    assert.equal(f.reports.find(r=>r.event==='gameplay_pickup').delta,1)
    assert.equal(f.controller.activeTaskId,null)
  } finally {await f.close()}
})

function confirmPreview(f, index) {
  const preview = f.acts.findLast(([k,v])=>k==='chat' && v.includes('!sara yes'))
  assert.ok(preview)
  f.packet('!sara yes', index)
}

test('authenticated ask uses fresh observations, direct STOP discards late inference', async () => {
  let resolveLate, calls=0
  const prompts=[]
  const f=fixture({inference:{plan:async prompt=>{
    prompts.push(prompt); calls++
    if(calls===1)return {plan:['look']}
    return new Promise(resolve=>{resolveLate=resolve})
  }}})
  try {
    f.bot.entities={1:f.bot.entity};f.bot.health=20
    f.bot.inventory={items:()=>[]}
    f.bot.entity.eyeHeight=1.62
    f.bot.lookAt=async q=>{
      const d=q.minus(f.bot.entity.position.offset(0,1.62,0))
      f.bot.entity.yaw=Math.atan2(-d.x,-d.z);f.bot.entity.pitch=Math.atan2(d.y,Math.hypot(d.x,d.z))
    }
    f.packet('!sara ask face me',1,{verified:false});await flush()
    assert.equal(calls,0)
    f.packet('!sara ask face me',1);await flush()
    assert.equal(calls,1)
    assert.match(prompts[0],/Sara sensors: inventory available, local view/)
    assert.equal(f.controller.activeTaskId,null)
    confirmPreview(f,2);await flush()
    assert.ok(f.acts.some(a=>a[0]==='chat'&&a[1]==='Looking at you.'))
    f.packet('!sara ask walk to me',3);await flush()
    assert.equal(calls,2)
    f.packet('!sara stop',4);await flush()
    resolveLate({plan:['come']});await flush()
    assert.equal(f.bot.pathfinder.goal,null)
    assert.equal(f.controller.activeTaskId,null)
    assert.equal(f.acts.some(([k,v])=>k==='goal'&&v!==null),false)
  } finally {await f.close()}
})

test('model STOP acknowledges and records outcome without another proposal', async () => {
  let calls=0
  const f=fixture({inference:{plan:async()=>{calls++;return {plan:['stop']}}}})
  try {
    f.bot.entities={1:f.bot.entity}; f.bot.health=20; f.bot.inventory={items:()=>[]}
    f.packet('!sara ask Break off the pursuit and stay still.',1); await flush()
    assert.ok(f.reports.some(r=>r.event==='inferred_stop'))
    assert.equal(calls,1)
    assert.ok(f.acts.some(([k,v])=>k==='chat'&&v.startsWith('Halt acknowledged')))
    assert.ok(f.reports.some(r=>r.event==='goal_action'&&r.action==='stop'&&r.state==='COMPLETED'))
    assert.ok(f.reports.some(r=>r.event==='goal_end'))
    assert.equal(f.controller.activeTaskId,null)
  } finally { await f.close() }
})
test('throwing model reply does not disable deterministic gameplay',async()=>{
  const f=fixture({inference:{plan:async()=>({reply:'hello'})}})
  try {
    f.bot.entities={1:f.bot.entity};f.bot.health=20;f.bot.inventory={items:()=>[]}
    f.bot.chat=()=>{throw Error('chat unavailable')}
    f.packet('!sara ask hello',1);await flush()
    f.packet('!sara come',2);await flush()
    assert.ok(f.bot.pathfinder.goal)
  } finally {await f.close()}
})

function gameplayFixture(options) {
  const f = fixture(options)
  f.bot.entities = {1:f.bot.entity}
  f.bot.health = 20
  f.bot.inventory = {items:()=>[]}
  return f
}

test('look admits exactly 32 blocks and rechecks commander, range and orientation after await', async()=>{
  const f = gameplayFixture()
  try {
    const target = f.bot.players.commander.entity
    const look = async () => (await f.controller.handle(envelope('!sara look'))).completion
    target.position.x = 32.5
    f.bot.lookAt = async () => { f.bot.entity.yaw = -Math.PI/2; f.bot.entity.pitch = 0 }
    assert.equal((await look()).state,'COMPLETED')
    target.position.x += 0.01
    assert.equal((await look()).reason,'COMMANDER_OUT_OF_RANGE')
    target.position.x = NaN
    assert.equal((await look()).reason,'OBSERVATION_UNAVAILABLE')
    target.position.x = 32.5
    f.bot.lookAt = async () => { target.position.x++ }
    assert.equal((await look()).reason,'COMMANDER_OUT_OF_RANGE')
    target.position.x = 32.5
    f.bot.lookAt = async () => { f.bot.entity.yaw = 0 }
    assert.equal((await look()).reason,'ORIENTATION_UNVERIFIED')
    f.bot.lookAt = async () => { delete f.bot.players.commander }
    assert.equal((await look()).reason,'TARGET_CHANGED')
    assert.equal((await look()).reason,'COMMANDER_UNSEEN')
  } finally { await f.close() }
})

test('collect preserves all three eight-block bounds and explains missing evidence',async()=>{
  const f = gameplayFixture({manualRoute:true})
  try {
    const collect = () => f.controller.handle(envelope('!sara collect'))
    const drop = {id:3,position:new Vec3(8.51,1,0.5),getDroppedItem:()=>({name:'stone',count:1})}
    f.bot.entities[3] = drop
    assert.equal((await (await collect()).completion).reason,'NO_DROPPED_ITEM')
    drop.position.x = 8.5
    f.bot.players.commander.entity.position.x = 8.51
    assert.equal((await (await collect()).completion).reason,'COMMANDER_OUT_OF_RANGE')
    f.bot.players.commander.entity.position.x = 8.5
    const inventory = f.bot.inventory
    delete f.bot.inventory
    assert.equal((await (await collect()).completion).reason,'INVENTORY_UNAVAILABLE')
    f.bot.inventory = inventory
    const task = await collect()
    await flush()
    assert.ok(f.bot.pathfinder.goal)
    f.bot.entity.position.x = 8.51
    f.bot.emit('physicsTick')
    assert.equal((await task.completion).reason,'MOVEMENT_BOUNDARY')
  } finally { await f.close() }
})

test('goal telemetry preserves adapter reason and prevents subsequent movement',async()=>{
  const f = gameplayFixture({inference:{plan:async()=>({plan:['collect','come']})}})
  try {
    f.packet('!sara ask test')
    await flush()
    confirmPreview(f,1);await flush()
    for(const event of ['goal_action','goal_end']){
      assert.equal(f.reports.find(r=>r.event===event)?.reason,'NO_DROPPED_ITEM')
    }
    assert.equal(f.controller.events.at(-1).reason,'NO_DROPPED_ITEM')
    assert.ok(!f.bot.pathfinder.goal)
  } finally { await f.close() }
})

for (const mode of ['stop','replace','death','end','shutdown']) {
  test('discard pending plan on '+mode,async()=>{
    let resolve
    const f = gameplayFixture({inference:{plan:()=>new Promise(r=>{resolve=r})}})
    try {
      f.packet('!sara ask test',1)
      await flush()
      if(mode==='shutdown') f.shutdown.abort()
      else if(mode==='stop'||mode==='replace') f.packet(mode==='stop'?'!sara stop':'!sara status',2)
      else f.bot.emit(mode)
      resolve({plan:['come','look']})
      await flush()
      assert.equal(f.reports.filter(r=>r.event==='goal_end'&&r.reason==='CANCELLED').length,1)
      assert.ok(!f.bot.pathfinder.goal)
      assert.equal(f.reports.some(r=>r.event==='goal_action'),false)
    } finally { await f.close() }
  })
}

test('authenticated status reply uses bot stock and a conflicting proposal cannot move',async()=>{
  let calls=0
  const f=gameplayFixture({inference:{plan:async()=>++calls===1 ? {reply:'inventory'} : {plan:['come','collect']}}})
  try {
    f.bot.inventory={items:()=>[{name:'carrot',count:4}]}
    f.packet('!sara ask list your items',1);await flush()
    assert.ok(f.acts.some(([kind,text])=>kind==='chat'&&text==='My inventory contains 4 carrot.'))
    f.packet('!sara ask come but never collect',2);await flush()
    assert.equal(calls,2)
    assert.ok(f.reports.some(r=>r.event==='goal_end'&&r.reason==='PLAN_CONFLICT'))
    assert.ok(!f.bot.pathfinder.goal)
    assert.ok(!f.reports.some(r=>r.event==='goal_action'))
  } finally { await f.close() }
})

registerLifecycleCases(fixture)

test('a replacement timeout revokes the previous offer and cannot create new authority',async()=>{
  let calls=0
  const f=gameplayFixture({inference:{plan:async()=>{
    if(++calls===1) return {plan:['come']}
    throw Error('CANCELLED_OR_TIMEOUT')
  }}})
  try {
    f.packet('!sara ask walk to me',1);await flush()
    f.packet('!sara ask face me',2);await flush()
    assert.equal(calls,1)
    assert.ok(f.acts.some(([k,v])=>k==='chat' && v.includes('send the new request again')))
    f.packet('!sara ask face me',3);await flush()
    confirmPreview(f,4);await flush()
    assert.equal(calls,2)
    assert.equal(f.acts.filter(([k,v])=>k==='chat'&&v.includes('!sara yes')).length,1)
    assert.ok(f.reports.some(r=>r.event==='goal_end'&&r.reason==='INFERENCE_REJECTED'))
    assert.ok(f.reports.some(r=>r.event==='confirmation_rejected'))
    assert.equal(f.controller.activeTaskId,null)
    assert.ok(!f.reports.some(r=>r.event==='goal_action'))
  } finally { await f.close() }
})

test('STOP in the same turn as a valid confirmation preempts the first step',async()=>{
  const f=gameplayFixture({inference:{plan:async()=>({plan:['come']})}})
  try {
    f.packet('!sara ask walk to me',1);await flush()
    confirmPreview(f,2)
    f.packet('!sara stop',3);await flush()
    assert.ok(!f.acts.some(([k,v])=>k==='goal'&&v))
    assert.ok(!f.reports.some(r=>r.event==='inference_intent'))
    assert.ok(f.reports.some(r=>r.event==='movement_command'&&r.kind==='stop'))
  } finally { await f.close() }
})

test('exact handheld commands dispatch through the controller without an offer or inference',async()=>{
  for (const [text,kind] of [
    ['follow me','follow'],['follow','follow'],['come here','comeHere'],['come','comeHere'],
    ['come-here','comeHere'],['look at me','look'],['look','look'],['collect','collect'],
    ['pick up that item','collect'],['status','status'],['stop','stop'],['cancel','stop']
  ]) {
    let calls=0
    const f=gameplayFixture({inference:{plan:async()=>{calls++}}})
    try {
      f.packet('!sara '+text,0)
      await flush()
      assert.ok(f.reports.some(r=>r.event==='movement_command' && r.kind===kind && r.accepted),text)
      assert.equal(calls,0)
      assert.equal(f.previews.length,0)
      if (kind==='collect') {
        assert.ok(f.acts.some(([k,v])=>k==='chat' && /nearest eligible drop/.test(v)))
        assert.ok(f.acts.some(([k,v])=>k==='chat' && /No eligible drop/.test(v)))
        assert.ok(!f.acts.some(([k,v])=>k==='chat' && /verified/i.test(v)))
      }
    } finally { await f.close() }
  }
})

test('ambient, unsupported controls and malformed answers never enter inference',async()=>{
  let calls=0
  const f=gameplayFixture({inference:{plan:async()=>{calls++}}})
  try {
    let i=0
    for (const text of ['yes','no','follow me','!sarafollow','!sara','!sara ask','!sara yes!',
      '!sara confirm deadbeef1234','!sara no then follow','!sara cancel now','!sara stop and come',
      '!sara yes123','!sara  yes','!sara ask yes','!sara ask !sara follow','!sara gather oak_log 1',
      '!sara return','!sara follow\nme','!sara '+ 'x'.repeat(155)]) {
      f.packet(text,i++)
      await flush()
    }
    assert.equal(calls,0)
    assert.deepEqual(f.controller.events,[])
  } finally { await f.close() }
})

test('negated, ambiguous and compound requests cannot dispatch a direct action',async()=>{
  for (const text of ["don't follow me",'follow me or come here','come here and pick up that item','ask follow me']) {
    const prompts=[]
    const f=gameplayFixture({inference:{plan:async p=>{
      prompts.push(p)
      return {plan:text.startsWith('come') ? ['come','collect'] : ['follow']}
    }}})
    try {
      f.packet('!sara '+text,0)
      await flush()
      assert.equal(prompts.length,1)
      assert.ok(prompts[0].endsWith('Player: '+text.replace(/^ask /,'')))
      assert.equal(f.previews.length,text.startsWith("don't") ? 0 : 1)
      f.packet('!sara no',1)
      await flush()
      f.packet('!sara yes',2)
      await flush()
      assert.deepEqual(f.controller.events,[])
      if(f.previews.length) assert.ok(f.acts.some(([k,v])=>k==='chat' && v==='Plan cancelled.'))
    } finally { await f.close() }
  }
})

test('yes during inference or signed before preview cannot authorize a later offer',async()=>{
  let release
  const f=gameplayFixture({inference:{plan:()=>new Promise(r=>{release=r})}})
  try {
    f.packet('!sara please come over',0)
    f.packet('!sara yes',1)
    await flush()
    assert.ok(f.acts.some(([k,v])=>k==='chat' && v==='Nothing to confirm.'))
    release({plan:['come']})
    await flush()
    f.packet('!sara yes',2,{refs:[]})
    await flush()
    assert.deepEqual(f.controller.events,[])
    f.packet('!sara yes',3)
    await flush()
    assert.ok(f.bot.pathfinder.goal)
  } finally { await f.close() }
})

test('packed preview signature authorizes once even with duplicate global reindexing',async()=>{
  const f=gameplayFixture({policy:'supervised-dry',inference:{plan:async()=>({plan:['come']})}})
  try {
    f.packet('!sara walk to me',0)
    await flush()
    const raw=f.packet('!sara yes',1,{packed:true,lead:180})
    await flush()
    assert.ok(f.bot.pathfinder.goal)
    f.bot._client.emit('player_chat',{...raw,globalIndex:9})
    await flush()
    assert.equal(f.reports.filter(r=>r.event==='plan_confirmed').length,1)
    assert.equal(f.reports.at(-1).event,'movement_ignored')
    assert.doesNotMatch(JSON.stringify(f.reports),/publicKey|sessionUuid|previousMessages|Buffer|!sara/)
  } finally { await f.close() }
})

test('changed signing session, invalid signature, out-of-order response or missing echo cannot approve',async()=>{
  for (const mode of ['renew','tamper','index','missing','stale','future','failed']) {
    const f=gameplayFixture({inference:{plan:async()=>({plan:['come']})}})
    try {
      if(mode==='missing') f.bot._client.write=()=>{}
      if(mode==='failed') f.bot.chat=()=>false
      f.packet('!sara walk to me',0)
      await flush()
      if(mode==='renew') f.renew()
      f.packet('!sara yes',1,{tamper:mode==='tamper',index:mode==='index'?0:1,
        lead:mode==='stale'?-430000:mode==='future'?5000:-100})
      await flush()
      assert.deepEqual(f.controller.events,[],mode)
      assert.ok(!f.reports.some(r=>r.event==='plan_confirmed'),mode)
    } finally {await f.close()}
  }
})

test('unified two-step request uses one signed approval, one inference and verified completion',async()=>{
  let calls=0
  const f=gameplayFixture({inference:{plan:async()=>{calls++;return {plan:['come','look']}}}})
  try {
    f.bot.lookAt=async()=>{f.bot.entity.yaw=-Math.PI/2;f.bot.entity.pitch=0}
    f.packet('!sara come here and look at me',0)
    await flush()
    assert.ok(f.acts.some(([k,v])=>k==='chat' && v==="I'll come over, then face you. Proceed? !sara yes or !sara no"))
    assert.deepEqual(f.controller.events,[])
    f.packet('!sara yes',1)
    await flush()
    assert.deepEqual(f.reports.filter(r=>r.event==='inference_intent').map(r=>r.action),['come'])
    f.bot.entity.position.x=3.5
    f.bot.emit('goal_reached')
    await flush()
    assert.equal(calls,1)
    assert.equal(f.previews.length,1)
    assert.deepEqual(f.reports.filter(r=>r.event==='goal_action').map(r=>[r.action,r.state]),
      [['come','COMPLETED'],['look','COMPLETED']])
  } finally { await f.close() }
})

test('commander session rotation after approval preempts dispatch and later steps',async()=>{
  for(const beforeFirst of [true,false]) {
    const f=gameplayFixture({inference:{plan:async()=>({plan:['come','look']})}})
    try {
      f.packet('!sara come closer then turn to me',0)
      await flush()
      f.packet('!sara yes',1)
      if(!beforeFirst) await flush()
      f.renew()
      await flush()
      if(!beforeFirst) {
        assert.ok(f.bot.pathfinder.goal)
        f.bot.entity.position.x=3.5
        f.bot.emit('goal_reached')
        await flush()
      }
      assert.deepEqual(f.reports.filter(r=>r.event==='inference_intent').map(r=>r.action),beforeFirst?[]:['come'])
    } finally {await f.close()}
  }
})

test('identical preview after decline has new authority and rejects the first acknowledgement',async()=>{
  const f=gameplayFixture({inference:{plan:async()=>({plan:['come']})}})
  try {
    f.packet('!sara walk over',0)
    await flush()
    f.packet('!sara no',1)
    await flush()
    f.packet('!sara walk over',2)
    await flush()
    assert.equal(f.previews.length,2)
    assert.notDeepEqual(f.previews[0],f.previews[1])
    f.packet('!sara yes',3,{refs:[f.previews[0]]})
    await flush()
    assert.deepEqual(f.controller.events,[])
    f.packet('!sara yes',4,{refs:f.previews})
    await flush()
    assert.ok(f.bot.pathfinder.goal)
  } finally { await f.close() }
})

test('a safety cancellation explains the failed approach without claiming arrival',async()=>{
  const f=gameplayFixture({inference:{plan:async()=>({plan:['come','look']})},
    preplan:{status:'noPath',path:[]}})
  try {
    f.packet('!sara walk over then face me',0)
    await flush()
    f.packet('!sara yes',1)
    await flush()
    assert.ok(f.acts.some(([k,v])=>k==='chat' && /couldn't verify a safe route/.test(v)))
    assert.ok(!f.acts.some(([k,v])=>k==='chat' && /Reached your location/.test(v)))
    assert.deepEqual(f.reports.filter(r=>r.event==='inference_intent').map(r=>r.action),['come'])
  } finally { await f.close() }
})
