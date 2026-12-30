import { chmodSync, mkdirSync, rmdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as turn } from 'node:timers/promises'
import { MAX_FRAME_BYTES } from './mcp.js'
import { openSimulation } from './session.js'

const effects = ['look_at_commander', 'come_to_commander', 'collect_nearest_drop']

// Frame before decoding. Never accumulate an unbounded line, enqueue an effect
// behind a pending call, or wait for that call before processing cancellation.
function receive(socket, frame, lost) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const line = Buffer.alloc(MAX_FRAME_BYTES)
  let used = 0, count = 0
  socket.on('data', chunk => {
    for (const byte of chunk) {
      if (byte !== 10 && used < line.length) { line[used++] = byte; continue }
      // Bound invalid requests and notification traffic as well as valid IDs.
      if (byte !== 10 || ++count > 64) return lost()
      let text
      try { text = decoder.decode(line.subarray(0, used)) } catch { return lost() }
      used = 0
      if (!frame(text)) return
    }
  })
  socket.once('end', lost)
  socket.once('error', lost)
  socket.once('close', lost)
}

// Each explicit owner launch creates exactly one session. Only the owner
// console receives progress and owns the STOP handle.
export async function startOwner({ directory, scenario, startupMs = 30_000, ttlMs = 60_000, report = () => {} }) {
  if (!directory || !['present', 'absent', 'interrupt', 'inventory'].includes(scenario) ||
      !Number.isSafeInteger(startupMs) || startupMs < 1 || startupMs > 30_000 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 60_000) {
    throw new RangeError('Invalid owner parameters')
  }
  const session = scenario === 'inventory'
    ? openSimulation({ actions: [], budget: 0, ttlMs })
    : openSimulation({ actions: effects, budget: 3, ttlMs, scenario })
  return serveSession({ session, directory, startupMs, report })
}

// The same bounded transport serves the connection supervisor. No launch
// mode, grant or owner control is selected through the relay.
export async function serveSession({ session, directory, startupMs = 30_000, report = () => {} }) {
  try {
    return await listen({ session, directory, startupMs, report })
  } catch (error) {
    await session.revoke()
    throw error
  }
}

async function listen({ session, directory, startupMs, report }) {
  if (!session.ready || !Number.isSafeInteger(startupMs) || startupMs < 1 || startupMs > 30_000) {
    throw new Error('Session unavailable')
  }
  const deadline = performance.now() + startupMs
  const dir = resolve(directory)
  const path = join(dir, 'mcp.sock')
  if (Buffer.byteLength(path) > 103) throw new RangeError('Socket path too long')
  // Refuse existing directories, symlinks and stale session paths.
  mkdirSync(dir, { mode: 0o700 })
  const server = createServer()
  const done = Promise.withResolvers()
  let client, startup
  function disconnect() {
    client?.destroy()
    void session.disconnect()
  }
  function expireStartup() {
    if (!session.initialized) void session.revoke()
  }

  session.signal.addEventListener('abort', async () => {
    clearTimeout(startup)
    if (server.listening) server.close()
    client?.pause()
    const receipt = await session.stop()
    // Allow pending RPC handlers to flush terminal results, but never depend
    // on a cooperative reader to close the connection or stop the controller.
    await turn()
    if (client && !client.destroyed) {
      client.end()
      const force = setTimeout(() => client.destroy(), 250)
      client.once('close', () => clearTimeout(force))
    }
    const { bot } = session.world
    let controlsCleared = false
    try {
      // Mineflayer defines non-enumerable control accessors. Object.values
      // would silently report success even if every input were still held.
      const keys = Object.getOwnPropertyNames(bot.controlState)
      controlsCleared = bot.pathfinder.goal === null && !bot.jumpQueued &&
        keys.length > 0 && keys.every(key => bot.controlState[key] === false)
    } catch {}
    const outcomes = session.events().filter(e => !['AUTHORIZED', 'RUNNING'].includes(e.state))
      .map(({ kind, state, reason }) => ({ kind, state, reason }))
    const result = { reason: session.signal.reason, ...receipt, controlsCleared, outcomes }
    try { report({ event: 'CLOSED', ...result }) } catch {}
    done.resolve(result)
  }, { once: true })

  server.on('connection', socket => {
    if (client || session.signal.aborted) { socket.destroy(); return }
    client = socket
    server.close()
    receive(socket, text => {
      if (!session.initialized && performance.now() >= deadline) expireStartup()
      if (session.signal.aborted) return false
      const initialized = session.initialized
      const previous = session.events().length
      const pending = session.exchange(text)
      if (!initialized && session.initialized) {
        clearTimeout(startup)
        report({ event: 'INITIALIZED', protocolVersion: session.protocolVersion })
      }
      const active = session.events().slice(previous).find(e => e.state === 'RUNNING')
      if (active) report({ event: 'ACTIVE', kind: active.kind })
      pending.then(response => {
        if (response !== undefined && socket.writable) socket.write(response + '\n')
      }).catch(disconnect)
      return !session.signal.aborted
    }, disconnect)
  })

  try {
    await new Promise((ready, reject) => {
      server.once('error', reject)
      server.listen(path, () => {
        server.off('error', reject)
        server.on('error', disconnect)
        ready()
      })
    })
    if (!session.ready || performance.now() >= deadline) throw new Error('Session closed')
    chmodSync(path, 0o600)
  } catch {
    if (server.listening) server.close()
    await session.revoke()
    try { rmdirSync(dir) } catch {}
    throw new Error('Owner socket unavailable')
  }
  startup = setTimeout(expireStartup, Math.ceil(deadline - performance.now()))
  report({ event: 'READY' })
  return { path, session, done: done.promise }
}

async function main() {
  if (process.argv.length !== 4) throw new Error('Expected scenario and private directory')
  const [, , scenario, directory] = process.argv
  const report = event => process.stderr.write(JSON.stringify(event) + '\n')
  const { session, done } = await startOwner({ directory, scenario, report })
  const stop = () => { void session.stop() }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.stdin.once('end', stop)
  process.stdin.once('error', stop)
  // The owner console is stop-only. Any input (including STOP) revokes.
  process.stdin.once('data', stop)
  const result = await done
  process.stdin.destroy()
  if (result.state !== 'HALT_ACKNOWLEDGED' || !result.controlsCleared) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { process.stderr.write('Owner startup failed\n'); process.exitCode = 1 })
}
