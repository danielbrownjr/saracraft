import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmdirSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { startOwner } from './owner.js'
import { MAX_FRAME_BYTES } from './mcp.js'

const look = 'look_at_commander', come = 'come_to_commander', collect = 'collect_nearest_drop'
const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
const tool = (id, name) => frame(id, 'tools/call', { name, arguments: {}, _meta: { progressToken: id } })
const deadline = { timeout: 8000 }

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'sc-'))
  const path = join(root, 'owner')
  t.after(() => { if (existsSync(path)) rmdirSync(path); rmdirSync(root) })
  return path
}

function child(t, file, ...args) {
  const program = fileURLToPath(new URL(file, import.meta.url))
  const proc = spawn(process.execPath, [program, ...args], { env: {}, stdio: 'pipe' })
  const exit = new Promise(resolve => proc.once('close', (code, signal) => resolve({ code, signal })))
  proc.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error })
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) proc.kill()
    await exit
  })
  return { proc, exit }
}

function relay(t, path) {
  const { proc, exit } = child(t, 'relay.mjs', path)
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  const send = data => proc.stdin.write(data)
  async function read() {
    const { value, done } = await lines.next()
    if (done) return null
    const reply = JSON.parse(value)
    assert.equal(reply.jsonrpc, '2.0')
    return reply
  }
  let id = 0
  async function initialize(protocolVersion = '2025-06-18') {
    const hello = frame(id++, 'initialize', { protocolVersion, capabilities: { elicitation: {} },
      clientInfo: { name: 'codex-mcp-client', title: 'Codex', version: '0.180.0' } })
    send(hello.slice(0, 7))
    send(hello.slice(7))
    assert.equal((await read()).result.protocolVersion, protocolVersion)
    send(frame(undefined, 'notifications/initialized') + frame(id++, 'tools/list', { _meta: {} }))
    assert.deepEqual((await read()).result.tools.map(x => x.name), ['observe', 'status', look, come, collect, 'stop'])
  }
  async function call(name) {
    send(tool(id, name))
    const reply = await read()
    assert.equal(reply.id, id++)
    return reply.result.structuredContent
  }
  return { proc, exit, read, send, initialize, call }
}

async function fixture(t, scenario, options) {
  const dir = directory(t)
  const owner = await startOwner({ directory: dir, scenario, ...options })
  t.after(async () => { await owner.session.stop(); await owner.done })
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(owner.path).mode & 0o777, 0o600)
  const client = relay(t, owner.path)
  await client.initialize(scenario === 'absent' ? '2025-11-25' : '2025-06-18')
  return { ...owner, ...client }
}

async function active(f, name = collect) {
  f.send(tool('active', name))
  const bot = f.session.world.bot
  for (let i = 0; i < 100 && !bot.controlState.forward; i++) await wait(5)
  assert.equal(bot.controlState.forward, true)
}

function interrupted(session, reason) {
  const bot = session.world.bot
  assert.equal(session.signal.reason, reason)
  assert.equal(bot.controlState.forward, false)
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(bot.entities[3])
  assert.deepEqual(bot.inventory.items(), [])
  assert.equal(session.events().filter(e => e.state === 'RUNNING').length, 1)
}

for (const scenario of ['present', 'absent']) {
  test('stdio mock client adapts to resource ' + scenario, deadline, async t => {
    const f = await fixture(t, scenario)
    const status = await f.call('status')
    assert.equal(status.remaining, 3)
    assert.deepEqual(status.allowedActions, [look, come, collect])
    const initial = await f.call('observe')
    const pickup = await f.call(collect)
    const next = pickup.recoverable ? look : come
    const choice = await f.call(next)
    const final = await f.call('observe')
    assert.equal(choice.state, 'COMPLETED')
    if (scenario === 'present') {
      assert.equal(pickup.state, 'COMPLETED')
      assert.deepEqual(final.observation.inventory, [{ name: 'oak_log', count: 1 }])
      assert.equal(final.observation.commanderDistance, 1)
    } else {
      assert.deepEqual(pickup, { state: 'FAILED', reason: 'NO_DROPPED_ITEM', recoverable: true })
      assert.deepEqual(final.observation.inventory, [])
      assert.ok(final.observation.facingCommander)
    }
    assert.equal((await f.call('status')).remaining, 1)
    const halt = await f.call('stop')
    assert.equal(halt.state, 'HALT_ACKNOWLEDGED')
    assert.equal(halt.movementStopped, false)
    assert.equal(await f.read(), null)
    assert.equal((await f.exit).code, 0)
    t.diagnostic(JSON.stringify({ scenario, status, initial, pickup, next, choice, final, halt }))
  })
}

test('a separate owner console interrupts active work without relay cooperation', deadline, async t => {
  const dir = directory(t)
  const owner = child(t, 'owner.js', 'interrupt', dir)
  const events = createInterface({ input: owner.proc.stderr })[Symbol.asyncIterator]()
  const event = async () => JSON.parse((await events.next()).value)
  assert.equal((await event()).event, 'READY')
  const f = relay(t, join(dir, 'mcp.sock'))
  await f.initialize()
  assert.equal((await event()).event, 'INITIALIZED')
  f.send(tool('active', come))
  const running = await event()
  assert.deepEqual(running, { event: 'ACTIVE', kind: 'comeHere' })
  owner.proc.stdin.write('STOP\n')
  const result = await event()
  assert.equal(result.reason, 'STOP')
  assert.equal(result.controlsCleared, true)
  assert.deepEqual(result.outcomes, [{ kind: 'comeHere', state: 'CANCELLED', reason: 'STOP' }])
  assert.equal(result.state, 'HALT_ACKNOWLEDGED')
  assert.equal(result.movementStopped, false)
  assert.equal((await f.read()).result.structuredContent.state, 'CANCELLED')
  assert.equal(await f.read(), null)
  assert.equal((await owner.exit).code, 0)
  t.diagnostic(JSON.stringify({ scenario: 'interrupt', running, result }))
})

test('inventory connection has no effects, and no restart can reuse a socket or its directory', deadline, async t => {
  const f = await fixture(t, 'inventory')
  assert.deepEqual((await f.call('status')).allowedActions, [])
  const second = relay(t, f.path)
  assert.notEqual((await second.exit).code, 0)
  assert.equal(await second.read(), null)
  assert.equal((await f.call(look)).reason, 'OUT_OF_SCOPE')
  assert.equal((await f.call('status')).remaining, 0)
  f.proc.stdin.end()
  assert.equal((await f.done).reason, 'DISCONNECTED')
  const restart = relay(t, f.path)
  assert.notEqual((await restart.exit).code, 0)
  assert.equal(await restart.read(), null)
  await assert.rejects(startOwner({ directory: join(f.path, '..'), scenario: 'present' }), { code: 'EEXIST' })
  assert.deepEqual(f.session.events(), [])
})

test('a matching cancellation with null reason stops an active approach before the next frame', deadline, async t => {
  const f = await fixture(t, 'interrupt')
  const bot = f.session.world.bot
  const start = bot.entity.position.clone()
  await active(f, come)
  f.send(frame(undefined, 'notifications/cancelled', { requestId: 'active', reason: null }) + tool('late', look))
  assert.equal(await f.read(), null)
  const receipt = await f.done
  assert.equal(receipt.controlsCleared, true)
  assert.equal(receipt.reason, 'CANCELLED')
  assert.deepEqual(receipt.outcomes, [{ kind: 'comeHere', state: 'CANCELLED', reason: 'STOP' }])
  interrupted(f.session, 'CANCELLED')
  assert.deepEqual(bot.entity.position, start)
})

for (const cause of ['cancel', 'terminate', 'EOF', 'expiry', 'owner STOP']) {
  test(cause + ' revokes active collection with no queued effects', deadline, async t => {
    const f = await fixture(t, 'interrupt', { ttlMs: cause === 'expiry' ? 500 : 6000 })
    await active(f)
    let reason = 'DISCONNECTED'
    if (cause === 'cancel') {
      reason = 'CANCELLED'
      f.send(frame(undefined, 'notifications/cancelled', { requestId: 'active' }) + tool('late', look))
      assert.equal(await f.read(), null)
    } else if (cause === 'terminate') f.proc.kill('SIGTERM')
    else if (cause === 'EOF') f.proc.stdin.end()
    else if (cause === 'expiry') reason = 'EXPIRED'
    else {
      reason = 'STOP'
      void f.session.stop()
      interrupted(f.session, reason)
      f.send(tool('late', look))
    }
    const receipt = await f.done
    assert.equal(receipt.reason, reason)
    assert.equal(receipt.controlsCleared, true)
    assert.equal(receipt.movementStopped, false)
    interrupted(f.session, reason)
    await f.exit
    assert.equal(f.session.events().at(-1).state, 'CANCELLED')
  })
}

test('startup is finite even with an attached client that never initializes', deadline, async t => {
  const dir = directory(t)
  const f = await startOwner({ directory: dir, scenario: 'present', startupMs: 100 })
  const socket = createConnection(f.path)
  t.after(() => socket.destroy())
  socket.write(frame(0, 'ping'))
  assert.equal((await f.done).reason, 'REVOKED')
  assert.equal(f.session.initialized, false)
  assert.deepEqual(f.session.events(), [])
  assert.equal(existsSync(f.path), false)
})

test('STOP before a connection unlinks the listener and rejects a late relay', deadline, async t => {
  const owner = await startOwner({ directory: directory(t), scenario: 'present' })
  await owner.session.stop()
  assert.equal((await owner.done).reason, 'STOP')
  assert.equal(existsSync(owner.path), false)
  const late = relay(t, owner.path)
  assert.notEqual((await late.exit).code, 0)
  assert.deepEqual(owner.session.events(), [])
})

test('owner shutdown is bounded even when a synthetic adapter never acknowledges cancellation', deadline, async t => {
  const f = await fixture(t, 'present')
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  f.session.world.bot.lookAt = () => { started.resolve(); return late.promise }
  f.send(tool('active', look))
  await started.promise
  void f.session.stop()
  assert.equal(f.session.signal.reason, 'STOP')
  const receipt = await f.done
  assert.equal(receipt.state, 'FAILED')
  assert.equal(receipt.executionSettled, false)
  assert.equal(receipt.movementStopped, false)
  assert.equal(receipt.controlsCleared, true)
  late.resolve()
  assert.equal((await f.read()).result.structuredContent.state, 'CANCELLED')
  assert.equal(await f.read(), null)
  assert.equal(f.session.events().at(-1).state, 'CANCELLED')
})

test('the frame limit includes notifications and cannot be spent to renew a grant', deadline, async t => {
  const f = await fixture(t, 'present')
  f.send(frame(undefined, 'notifications/initialized').repeat(65) + tool(111, look))
  assert.equal((await f.done).reason, 'DISCONNECTED')
  assert.deepEqual(f.session.events(), [])
})

test('malformed JSON returns a protocol error, oversized unterminated input closes the session', deadline, async t => {
  const f = await fixture(t, 'present')
  f.send('{\n')
  assert.equal((await f.read()).error.code, -32700)
  f.send('x'.repeat(MAX_FRAME_BYTES + 1))
  assert.equal((await f.done).reason, 'DISCONNECTED')
  assert.deepEqual(f.session.events(), [])
  assert.equal(await f.read(), null)
})
