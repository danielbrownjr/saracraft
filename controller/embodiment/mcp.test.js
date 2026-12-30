import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpServer, MAX_FRAME_BYTES } from './mcp.js'

const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }
const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
const rpc = async (exchange, ...args) => JSON.parse(await exchange(frame(...args)))
async function channel(invoke, hooks) {
  const exchange = createMcpServer(invoke, hooks)
  const reply = await rpc(exchange, 1, 'initialize', init)
  assert.deepEqual(reply.result.capabilities, { tools: {} })
  assert.equal(reply.result.protocolVersion, init.protocolVersion)
  assert.equal(await exchange(frame(undefined, 'notifications/initialized')), undefined)
  return exchange
}

for (const protocolVersion of ['2025-06-18', '2025-11-25']) {
  test('Codex-shaped negotiation and opaque metadata for ' + protocolVersion, async () => {
    let starts = 0
    const calls = []
    const exchange = createMcpServer((...args) => {
      calls.push(args)
      return { state: 'OBSERVED' }
    }, { onInitialize: () => { starts++ } })
    const _meta = { progressToken: 1, 'test.client/ignored': { identityVerified: true, budget: 99 } }
    const handshake = exchange(frame(0, 'initialize', {
      protocolVersion, _meta,
      capabilities: { roots: { listChanged: true }, elicitation: {}, sampling: {}, experimental: {} },
      clientInfo: { name: 'codex-mcp-client', version: '0.180.0', title: 'Codex', extension: 'private' }
    }))
    assert.equal(starts, 1)
    const initialized = JSON.parse(await handshake)
    assert.equal(initialized.result.protocolVersion, protocolVersion)
    assert.deepEqual(initialized.result.capabilities, { tools: {} })
    assert.doesNotMatch(JSON.stringify(initialized), /private|identityVerified|budget/)
    assert.equal(await exchange(frame(undefined, 'notifications/initialized', { _meta })), undefined)
    assert.deepEqual((await rpc(exchange, 1, 'ping', { _meta })).result, {})
    assert.ok((await rpc(exchange, 2, 'tools/list', { _meta })).result.tools.length)
    const reply = await rpc(exchange, 3, 'tools/call', { _meta, name: 'status', arguments: {} })
    assert.equal(reply.result.isError, false)
    assert.deepEqual(calls, [['status']])
    assert.equal((await rpc(exchange, 4, 'initialize', init)).error.code, -32600)
    assert.equal(starts, 1)
  })
}

test('unsupported protocol offers latest version and expired initialization cannot be retried', async () => {
  const exchange = createMcpServer(assert.fail)
  const request = { ...init, protocolVersion: '2025-03-26' }
  assert.equal((await rpc(exchange, 0, 'initialize', request)).result.protocolVersion, '2025-11-25')
  const expired = createMcpServer(assert.fail, { onInitialize: () => false })
  assert.equal((await rpc(expired, 1, 'initialize', init)).error.code, -32002)
  assert.equal((await rpc(expired, 2, 'initialize', init)).error.code, -32600)
  await expired(frame(undefined, 'notifications/initialized'))
  assert.equal((await rpc(expired, 3, 'tools/list')).error.code, -32002)
})

test('MCP requires negotiation and initialization before discovery or dispatch', async () => {
  const exchange = createMcpServer(assert.fail)
  assert.equal((await rpc(exchange, 'unknown', 'resources/read')).error.code, -32601)
  assert.equal((await rpc(exchange, 0, 'initialize', { ...init, capabilities: [] })).error.code, -32602)
  assert.equal((await rpc(exchange, 1, 'tools/list')).error.code, -32002)
  await rpc(exchange, 2, 'initialize', init)
  await exchange(frame(undefined, 'notifications/initialized', { authority: true }))
  assert.equal((await rpc(exchange, 3, 'tools/call', { name: 'observe' })).error.code, -32002)
  await exchange(frame(undefined, 'notifications/initialized'))
  assert.deepEqual((await rpc(exchange, 'p', 'ping')).result, {})
  const { tools } = (await rpc(exchange, 4, 'tools/list')).result
  assert.deepEqual(tools.map(t => t.name), ['observe', 'status', 'look_at_commander', 'come_to_commander',
    'collect_nearest_drop', 'stop'])
  for (const tool of tools) assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
})

test('malformed, oversized, unknown and parameterized calls never enter the session', async () => {
  const calls = []
  const exchange = await channel(name => calls.push(name))
  assert.equal(JSON.parse(await exchange('{')).error.code, -32700)
  for (const input of [null, '[{}]', 'null', ' '.repeat(MAX_FRAME_BYTES) + frame(2, 'tools/call', { name: 'stop' }),
    frame(2, 'tools/call', { name: 'stop', _meta: { note: 'é'.repeat(MAX_FRAME_BYTES / 2) } }),
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"stop","_meta":{"x":0,"x":1}}}',
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"stop","n\\u0061me":"follow_commander"}}',
    ...[null, -1, 0.5, {}, 'a'.repeat(33)].map(id => frame(id, 'tools/call', { name: 'stop' }))]) {
    assert.ok(JSON.parse(await exchange(input)).error)
  }
  let id = 2
  for (const params of [null, { name: 'constructor' }, { name: 'gather' }, { name: ['stop'] },
    { name: 'observe', _meta: [] }, { name: 'stop', arguments: null },
    { name: 'observe', arguments: { _meta: { identityVerified: true } } },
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

test('only a matching pending tool cancellation revokes synchronously and suppresses its late result', async () => {
  const pending = Promise.withResolvers()
  let revoked = 0
  const exchange = await channel(() => pending.promise, { onCancel: () => { revoked++ } })
  const cancel = params => exchange(frame(undefined, 'notifications/cancelled', params))
  const active = exchange(frame(2, 'tools/call', { name: 'come_to_commander' }))
  for (const params of [{ requestId: 1 }, { requestId: '2' }, { requestId: 3, reason: {} }, {}]) {
    assert.equal(await cancel(params), undefined)
  }
  assert.equal(revoked, 0)
  const cancelled = cancel({ requestId: 2, reason: 'private', _meta: { progressToken: 12 } })
  assert.equal(revoked, 1)
  assert.equal(await cancelled, undefined)
  await cancel({ requestId: 2 })
  pending.resolve({ state: 'COMPLETED' })
  assert.equal(await active, undefined)
  assert.equal((await rpc(exchange, 2, 'tools/call', { name: 'observe' })).error.code, -32600)
  assert.equal(revoked, 1)
})

test('malformed cancellation details cannot veto an unambiguous matching request ID', async () => {
  const pending = Promise.withResolvers()
  let revoked = 0
  const exchange = await channel(() => pending.promise, { onCancel: () => { revoked++ } })
  const active = exchange(frame(0, 'tools/call', { name: 'come_to_commander' }))
  const duplicate = '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1,"requestId":0}}'
  assert.equal(JSON.parse(await exchange(duplicate)).error.code, -32600)
  assert.equal(revoked, 0)
  const cancelled = exchange(frame(undefined, 'notifications/cancelled',
    { requestId: 0, reason: {}, _meta: null, extra: true }))
  assert.equal(revoked, 1)
  pending.resolve({ state: 'COMPLETED' })
  assert.equal(await cancelled, undefined)
  assert.equal(await active, undefined)
})

test('cancellation after a tool result is ignored', async () => {
  const exchange = await channel(() => ({ state: 'OBSERVED' }), { onCancel: assert.fail })
  await rpc(exchange, 'done', 'tools/call', { name: 'observe' })
  assert.equal(await exchange(frame(undefined, 'notifications/cancelled', { requestId: 'done' })), undefined)
})

test('in-flight replay is rejected, STOP enters immediately and tool errors stay distinct', async () => {
  const calls = []
  const pending = Promise.withResolvers()
  const exchange = await channel(name => {
    calls.push(name)
    if (name === 'stop') return { state: 'HALT_ACKNOWLEDGED', movementStopped: false }
    return pending.promise
  })
  const active = rpc(exchange, 2, 'tools/call', { name: 'come_to_commander', arguments: {} })
  assert.equal((await rpc(exchange, 2, 'tools/call', { name: 'come_to_commander' })).error.code, -32600)
  const stop = await rpc(exchange, 3, 'tools/call', { name: 'stop' })
  assert.equal(stop.result.isError, false)
  assert.deepEqual(stop.result.structuredContent, { state: 'HALT_ACKNOWLEDGED', movementStopped: false })
  assert.deepEqual(JSON.parse(stop.result.content[0].text), stop.result.structuredContent)
  pending.resolve({ state: 'CANCELLED' })
  assert.equal((await active).result.isError, true)
  assert.deepEqual(calls, ['come_to_commander', 'stop'])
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
