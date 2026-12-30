import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpServer } from './mcp.js'

const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }
const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
const rpc = async (exchange, ...args) => JSON.parse(await exchange(frame(...args)))
async function channel(invoke) {
  const exchange = createMcpServer(invoke)
  const reply = await rpc(exchange, 1, 'initialize', init)
  assert.deepEqual(reply.result.capabilities, { tools: {} })
  assert.equal(reply.result.protocolVersion, init.protocolVersion)
  assert.equal(await exchange(frame(undefined, 'notifications/initialized')), undefined)
  return exchange
}

test('MCP requires negotiation and initialization before discovery or dispatch', async () => {
  const exchange = createMcpServer(assert.fail)
  assert.equal((await rpc(exchange, 0, 'initialize', { ...init, capabilities: { roots: {} } })).error.code, -32602)
  assert.equal((await rpc(exchange, 1, 'tools/list')).error.code, -32002)
  await rpc(exchange, 2, 'initialize', init)
  await exchange(frame(undefined, 'notifications/initialized', { authority: true }))
  assert.equal((await rpc(exchange, 3, 'tools/call', { name: 'observe' })).error.code, -32002)
  await exchange(frame(undefined, 'notifications/initialized'))
  assert.deepEqual((await rpc(exchange, 'p', 'ping')).result, {})
  const { tools } = (await rpc(exchange, 4, 'tools/list')).result
  assert.deepEqual(tools.map(t => t.name), ['observe', 'status', 'look_at_commander', 'come_to_commander',
    'collect_nearest_drop', 'follow_commander', 'stop'])
  for (const tool of tools) assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
})

test('malformed, oversized, unknown and parameterized calls never enter the session', async () => {
  const calls = []
  const exchange = await channel(name => calls.push(name))
  for (const input of [null, '[{}]', '{', 'null', ' '.repeat(2048) + frame(2, 'tools/call', { name: 'stop' }),
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"stop","n\\u0061me":"follow_commander"}}',
    ...[null, -1, 0.5, {}, 'a'.repeat(33)].map(id => frame(id, 'tools/call', { name: 'stop' }))]) {
    assert.ok(JSON.parse(await exchange(input)).error)
  }
  let id = 2
  for (const params of [null, { name: 'constructor' }, { name: 'gather' }, { name: ['stop'] },
    { name: 'observe', _meta: { identityVerified: true } }, { name: 'stop', arguments: null },
    { name: 'look_at_commander', arguments: { x: 1 } }, { name: 'status', arguments: [] },
    { name: 'collect_nearest_drop', arguments: { text: '/op private' } }]) {
    const reply = await rpc(exchange, id++, 'tools/call', params)
    assert.equal(reply.error.code, -32602)
    assert.doesNotMatch(JSON.stringify(reply), /private/)
  }
  assert.equal((await rpc(exchange, id++, 'resources/read')).error.code, -32601)
  assert.equal(await exchange(frame(undefined, 'tools/call', { name: 'stop' })), undefined)
  assert.deepEqual(calls, [])
})

test('in-flight replay is rejected, STOP enters immediately and tool errors stay distinct', async () => {
  const calls = []
  const pending = Promise.withResolvers()
  const exchange = await channel(name => {
    calls.push(name)
    if (name === 'stop') return { state: 'HALT_ACKNOWLEDGED', movementStopped: false }
    return pending.promise
  })
  const active = rpc(exchange, 2, 'tools/call', { name: 'follow_commander', arguments: {} })
  assert.equal((await rpc(exchange, 2, 'tools/call', { name: 'follow_commander' })).error.code, -32600)
  const stop = await rpc(exchange, 3, 'tools/call', { name: 'stop' })
  assert.equal(stop.result.isError, false)
  assert.deepEqual(stop.result.structuredContent, { state: 'HALT_ACKNOWLEDGED', movementStopped: false })
  assert.deepEqual(JSON.parse(stop.result.content[0].text), stop.result.structuredContent)
  pending.resolve({ state: 'CANCELLED' })
  assert.equal((await active).result.isError, true)
  assert.deepEqual(calls, ['follow_commander', 'stop'])
})

test('request limit reserves STOP and adapter exceptions never cross the channel', async () => {
  const exchange = await channel(() => { throw new Error('private adapter detail') })
  for (let id = 2; id <= 31; id++) assert.ok((await rpc(exchange, id, 'ping')).result)
  assert.equal((await rpc(exchange, 32, 'tools/call', { name: 'status' })).error.code, -32000)
  const stop = await rpc(exchange, 33, 'tools/call', { name: 'stop' })
  assert.equal(stop.error.code, -32603)
  assert.doesNotMatch(JSON.stringify(stop), /private/)
  assert.equal((await rpc(exchange, 34, 'tools/call', { name: 'stop' })).error.code, -32000)
})
