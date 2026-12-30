// Closed contract for CLI 0.180.0. Never include request or configuration
// contents in errors. These checks concern registration, not tool execution.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { expected } from './inventory.mjs'

export const model = 'gpt-6.2-sol'
export const sha256 = data => createHash('sha256').update(data).digest('hex')
export const configHash = 'dbe105f68331991ac34d81e425d862286583472eced66808e7ed31b3ce388873'
export const catalogHash = '3e0cfbe934ac0c4df5a05a5f930dc9349e9ea7c1d8d63fecbbe40b95e720168c'

// Never install the offline provider in a trial home. Restrict the only
// difference between the two configurations to this non-retrying provider.
export function mockConfig(trial) {
  if (sha256(trial) !== configHash) throw new Error('Unreviewed trial config')
  return 'model_provider = "offline"\n' + trial + `
[model_providers.offline]
name = "Local preflight only"
base_url = "http://127.0.0.1:8448/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
`
}

export function checkCatalog(catalog) {
  const entry = catalog.models?.[0]
  if (!Array.isArray(catalog.models) || catalog.models.length !== 1 || entry.slug !== model ||
      entry.tool_mode !== 'direct' || entry.multi_agent_version !== 'disabled' ||
      entry.shell_type !== 'disabled' || entry.apply_patch_tool_type !== null ||
      entry.supports_search_tool !== false || entry.node_repl_disabled !== true ||
      !equal(entry.experimental_supported_tools, [])) throw new Error('Unsafe model metadata')
  return entry
}

const native = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']

function checkFunction(tool, name, fields = [], required = false) {
  const schema = { type: 'object', properties: {}, additionalProperties: false }
  for (const field of fields) {
    const description = tool.parameters?.properties?.[field]?.description
    if (typeof description !== 'string') throw new Error('Missing field description')
    schema.properties[field] = { type: 'string', description }
  }
  if (required) schema.required = fields
  if (typeof tool.description !== 'string' ||
      !equal(tool, { type: 'function', name, description: tool.description, strict: false, parameters: schema })) {
    throw new Error('Unexpected function or schema')
  }
}

// Inspect the entire first request in memory. Accept the pinned serializer's
// compact JSON only. Duplicate members cannot survive the round trip.
export function checkRequest(raw, instructions) {
  const request = JSON.parse(raw)
  if (JSON.stringify(request) !== raw || request.model !== model || request.store !== false ||
      !equal(Object.keys(request).sort(), ['client_metadata', 'include', 'input', 'model', 'parallel_tool_calls',
        'prompt_cache_key', 'reasoning', 'store', 'stream', 'tool_choice', 'tools']) ||
      request.tool_choice !== 'auto' || !Array.isArray(request.tools) || request.tools.length !== 4 ||
      !Array.isArray(request.input) || request.input[0]?.role !== 'developer' ||
      !equal(request.input[0].content, [{ type: 'input_text', text: instructions }])) {
    throw new Error('Unrecognized first request')
  }
  const [list, templates, read, namespace] = request.tools
  checkFunction(list, native[0], ['cursor', 'server'])
  checkFunction(templates, native[1], ['cursor', 'server'])
  checkFunction(read, native[2], ['server', 'uri'], true)
  const { tools, ...header } = namespace
  if (!equal(header, { type: 'namespace', name: 'mcp__saracraft', description: 'Tools in the mcp__saracraft namespace.' }) ||
      !Array.isArray(tools) || tools.length !== expected.length) throw new Error('Unexpected namespace')
  for (const [i, name] of expected.entries()) checkFunction(tools[i], name)
  return { native, gameplay: expected, toolsSha256: sha256(JSON.stringify(request.tools)) }
}
