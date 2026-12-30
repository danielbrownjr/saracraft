import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { catalogHash, checkCatalog, checkRequest, mockConfig, sha256 } from './surface.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const catalog = read('catalog.json')
const instructions = 'Synthetic instructions'
const gameplay = ['collect_nearest_drop', 'come_to_commander', 'look_at_commander', 'observe', 'status', 'stop']

function tool(name, fields = [], required = false) {
  const parameters = { type: 'object', additionalProperties: false, properties: {} }
  for (const field of fields) parameters.properties[field] = { type: 'string', description: field }
  if (required) parameters.required = fields
  return { name, type: 'function', description: name, strict: false, parameters }
}

const sample = {
  model: 'gpt-6.2-sol', stream: true, store: false, tool_choice: 'auto', parallel_tool_calls: true,
  reasoning: {}, include: [], prompt_cache_key: 'fixture', client_metadata: {},
  input: [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] }],
  tools: [
    tool('list_mcp_resources', ['cursor', 'server']),
    tool('list_mcp_resource_templates', ['cursor', 'server']),
    tool('read_mcp_resource', ['server', 'uri'], true),
    { type: 'namespace', name: 'mcp__saracraft', description: 'Tools in the mcp__saracraft namespace.',
      tools: gameplay.map(name => tool(name)) }
  ]
}

function rejectChange(change) {
  const request = structuredClone(sample)
  change(request, request.tools, request.tools[3].tools)
  assert.throws(() => checkRequest(JSON.stringify(request), instructions))
}

test('the trial has no provider override and only the offline copy selects loopback', () => {
  const trial = read('config.toml')
  assert.doesNotMatch(trial, /model_provider|base_url|env_key|127\.0\.0\.1/)
  assert.match(trial, /^model = "gpt-6\.2-sol"$/m)
  assert.match(trial, /^forced_login_method = "chatgpt"$/m)
  assert.match(trial, /\[agents\]\nenabled = false/)
  assert.match(trial, /model_catalog_json = "\/opt\/game\/catalog.json"/)
  const mock = mockConfig(trial)
  assert.ok(mock.startsWith('model_provider = "offline"\n' + trial))
  assert.match(mock, /base_url = "http:\/\/127\.0\.0\.1:8448\/v1"/)
  assert.match(mock, /requires_openai_auth = false/)
  assert.throws(() => mockConfig(mock))
  assert.throws(() => mockConfig(trial.replace('shell_tool = false', 'shell_tool = true')))
})

test('require one restricted model and reject fallback, missing or permissive metadata', () => {
  assert.equal(sha256(catalog), catalogHash)
  const entry = checkCatalog(JSON.parse(catalog))
  assert.equal(entry.slug, 'gpt-6.2-sol')
  assert.throws(() => checkCatalog({ models: [entry, entry] }))
  for (const patch of [{ slug: 'other' }, { tool_mode: 'code_mode_only' }, { tool_mode: undefined },
    { multi_agent_version: 'v2' }, { multi_agent_version: null }, { apply_patch_tool_type: 'freeform' },
    { supports_search_tool: true }, { node_repl_disabled: false }, { experimental_supported_tools: ['clock'] },
    { shell_type: 'unified_exec' }]) {
    assert.throws(() => checkCatalog({ models: [{ ...entry, ...patch }] }))
  }
})

test('accept exactly the resource helpers and the six direct gameplay functions', () => {
  const result = checkRequest(JSON.stringify(sample), instructions)
  assert.deepEqual(result.gameplay, gameplay)
  assert.deepEqual(result.native, ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
  assert.match(result.toolsSha256, /^[a-f0-9]{64}$/)
})

test('refuse a different model, missing static instructions, duplicate members or extra surfaces', () => {
  rejectChange(r => { r.model = 'gpt-5.5' })
  rejectChange(r => { r.model = 'other' })
  rejectChange(r => { r.input = [] })
  rejectChange(r => { r.store = true })
  rejectChange(r => { r.deferred_tools = [] })
  rejectChange(r => { r.tool_choice = 'none' })
  const duplicate = JSON.stringify(sample).replace('{', '{"tools":[],')
  assert.throws(() => checkRequest(duplicate, instructions))
  assert.throws(() => checkRequest('{', instructions))
})

test('reject forbidden native tools, hidden tools, duplicate names and schema drift at either level', () => {
  for (const name of ['exec', 'wait', 'exec_command', 'apply_patch', 'web_search', 'spawn_agent',
    'request_user_input', 'update_plan', 'tool_search', 'follow_commander']) {
    rejectChange((_, tools) => { tools[0] = tool(name) })
    rejectChange((_, tools, nested) => { nested[0] = tool(name) })
  }
  rejectChange((_, tools) => { tools.push(tool('unexpected')) })
  rejectChange((_, tools) => { tools[2].parameters.required = [] })
  rejectChange((_, tools) => { tools[3].name = 'mcp__other' })
  rejectChange((_, tools) => { tools[3].defer_loading = true })
  rejectChange((_, tools) => { tools[0] = tools[1] })
  rejectChange((_, tools, nested) => { nested.pop() })
  rejectChange((_, tools, nested) => { nested[1] = nested[0] })
  rejectChange((_, tools, nested) => { nested[0].parameters.additionalProperties = true })
  rejectChange((_, tools, nested) => { nested[0].parameters.properties.target = { type: 'string' } })
  rejectChange((_, tools, nested) => { nested[0].type = 'custom' })
})
