import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const look = 'look_at_commander', come = 'come_to_commander', collect = 'collect_nearest_drop'
const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
const tool = (id, name) => frame(id, 'tools/call', { name, arguments: {}, _meta: { progressToken: id } })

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

export { child, relay, frame, tool, look, come, collect }
