// One private channel per session. Metadata never reaches the gameplay handler.
export const MAX_FRAME_BYTES = 8192
const versions = ['2025-11-25', '2025-06-18']
const catalogue = [
  ['observe', 'Read a bounded snapshot of the synthetic world.'],
  ['status', 'Read current health, allowed effects and remaining effect budget.'],
  ['look_at_commander', 'Look at the commander within 32 blocks.'],
  ['come_to_commander', 'Approach the commander within 32 blocks.'],
  ['collect_nearest_drop', 'Collect the nearest eligible drop within 8 blocks.'],
  ['follow_commander', 'Follow the commander until interrupted or timed out.'],
  ['stop', 'Interrupt the session and request a halt.']
].map(([name, description]) => ({
  name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}))

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const shape = (value, ...keys) => record(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
// JSON.parse silently overwrites duplicate members. A duplicate (even an
// escaped key) loses at least one string token when the value is serialized.
const stringCount = json => json.match(/"(?:[^"\\]|\\.)*"/g)?.length ?? 0
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(value)
const validId = id => (Number.isSafeInteger(id) && id >= 0 && id <= 0x7fffffff) || token(id)
const error = (id, code, message) => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })

// Accept opaque client metadata only at the protocol layer. Tool arguments
// below still have to match the exact empty object schema.
function parameters(value = {}) {
  if (!record(value)) return null
  const { _meta, ...params } = value
  return _meta === undefined || record(_meta) ? params : null
}

function validInit(params) {
  return shape(params, 'protocolVersion', 'capabilities', 'clientInfo') &&
    typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0 &&
    record(params.capabilities) && record(params.clientInfo) &&
    ['name', 'version'].every(key => typeof params.clientInfo[key] === 'string' && params.clientInfo[key].length > 0)
}

export function createMcpServer(invoke, { onInitialize, onCancel, includeFollow = false } = {}) {
  const tools = catalogue.filter(tool => includeFollow || tool.name !== 'follow_commander')
  const seen = new Set()
  const pending = new Set()
  let phase = 'new'
  return async function exchange(frame) {
    const invalid = () => error(null, -32600, 'Invalid request')
    if (typeof frame !== 'string' || frame.length > MAX_FRAME_BYTES || Buffer.byteLength(frame) > MAX_FRAME_BYTES) return invalid()
    let request
    try { request = JSON.parse(frame) } catch { return error(null, -32700, 'Parse error') }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return invalid()
    if (stringCount(frame) !== stringCount(JSON.stringify(request))) return invalid()
    const { id, method, params: raw, ...header } = request
    if (!shape(header, 'jsonrpc')) return invalid()
    const params = parameters(raw)
    if (id === undefined) {
      if (phase === 'negotiated' && method === 'notifications/initialized' && shape(params)) phase = 'ready'
      // Only the exact pending ID matters for revocation. A malformed reason
      // or metadata must never keep a matching action alive.
      if (method === 'notifications/cancelled' && record(raw) && Object.hasOwn(raw, 'requestId') &&
          pending.delete(raw.requestId)) {
        // Revoke before another frame can enter. Do not return a late response
        // to a cancelled call or forward an untrusted reason to the controller.
        await onCancel?.()
      }
      return
    }
    if (!validId(id)) return invalid()
    if (seen.has(id)) return error(id, -32600, 'Repeated request ID')
    const badParams = () => error(id, -32602, 'Invalid params')
    const success = result => JSON.stringify({ jsonrpc: '2.0', id, result })
    // Reserve one request for a valid stop. Owner STOP needs no RPC at all.
    const call = method === 'tools/call' && (shape(params, 'name') ||
      (shape(params, 'name', 'arguments') && shape(params.arguments)))
    if (seen.size >= (call && params.name === 'stop' ? 32 : 31)) return error(id, -32000, 'Request limit')
    seen.add(id)

    if (method === 'initialize') {
      if (phase !== 'new') return error(id, -32600, 'Initialization already attempted')
      if (!validInit(params)) return badParams()
      phase = 'declined'
      const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0]
      if (onInitialize?.(protocolVersion) === false) return error(id, -32002, 'Session unavailable')
      phase = 'negotiated'
      return success({ protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'saracraft-offline', version: '1.0.0' } })
    }
    if (method === 'ping') return shape(params) ? success({}) : badParams()
    if (method !== 'tools/list' && method !== 'tools/call') return error(id, -32601, 'Method not found')
    if (phase !== 'ready') return error(id, -32002, 'Not initialized')
    if (method === 'tools/list') return shape(params) ? success({ tools }) : badParams()
    if (!call || !tools.some(tool => tool.name === params.name)) return badParams()

    // No queue: STOP and cancellation can enter while a tool call is pending.
    pending.add(id)
    try {
      const result = await invoke(params.name)
      if (!pending.has(id)) return
      return success({ structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: !['OBSERVED', 'COMPLETED', 'HALT_ACKNOWLEDGED'].includes(result.state) })
    } catch {
      if (pending.has(id)) return error(id, -32603, 'Internal error')
    } finally { pending.delete(id) }
  }
}
