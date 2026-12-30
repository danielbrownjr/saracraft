import assert from 'node:assert/strict'
import test from 'node:test'
import { checkInventory } from './inventory.mjs'

test('trial preflight accepts only one complete MCP catalog with six expected tools', () => {
  const names = ['observe', 'status', 'stop', 'look_at_commander', 'come_to_commander', 'collect_nearest_drop']
  const inputSchema = { type: 'object', properties: {}, additionalProperties: false }
  const tools = Object.fromEntries(names.map(name => [name, { name, inputSchema }]))
  const server = { name: 'saracraft', tools, toolsError: null, pluginId: null, httpOrigin: null,
    resources: [], resourceTemplates: [], serverCapabilities: { tools: {} } }
  const result = { data: [server], nextCursor: null }
  checkInventory(result)
  assert.throws(() => checkInventory({ ...result, nextCursor: 'more' }))
  assert.throws(() => checkInventory({ ...result, data: [server, server] }))
  for (const override of [{ pluginId: 'other' }, { toolsError: 'error' }, { tools: {} },
    { tools: { ...tools, follow_commander: {} } }, { tools: { ...tools, observe: { name: 'observe' } } },
    { resources: [{}] }, { serverCapabilities: null }]) {
    assert.throws(() => checkInventory({ ...result, data: [{ ...server, ...override }] }))
  }
})
