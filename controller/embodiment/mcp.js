// Private, in-memory MCP subset. A channel carries one session. Neither client
// metadata nor JSON-RPC request IDs grant permission to act.
const version = '2025-11-25'
const tools = [
  ['observe', 'Read a bounded snapshot of the synthetic world.'],
  ['status', 'Check current companion status.'],
  ['look_at_commander', 'Look at the commander within 32 blocks.'],
  ['come_to_commander', 'Approach the commander within 32 blocks.'],
  ['collect_nearest_drop', 'Collect the nearest eligible drop within 8 blocks.'],
  ['follow_commander', 'Follow the commander until interrupted or timed out.'],
  ['stop', 'Interrupt the session and request a halt.']
].map(([name, description]) => ({
  name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}))

const shape = (value, ...keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
// JSON.parse silently overwrites duplicate members. A duplicate (even an
// escaped key) loses at least one string token when the value is serialized.
const stringCount = json => json.match(/"(?:[^"\\]|\\.)*"/g)?.length ?? 0
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(value)
const validId = id => (Number.isSafeInteger(id) && id >= 0 && id <= 0x7fffffff) || token(id)
const error = (id, code, message) => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })

export function createMcpServer(invoke) {
  const seen = new Set()
  let phase = 'new'
  return async function exchange(frame) {
    const invalid = () => error(null, -32600, 'Invalid request')
    if (typeof frame !== 'string' || frame.length > 2048 || Buffer.byteLength(frame) > 2048) return invalid()
    let request
    try { request = JSON.parse(frame) } catch { return error(null, -32700, 'Parse error') }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return invalid()
    if (stringCount(frame) !== stringCount(JSON.stringify(request))) return invalid()
    const { id, method, params = {}, ...header } = request
    if (!shape(header, 'jsonrpc')) return invalid()
    if (id === undefined) {
      if (phase === 'negotiated' && method === 'notifications/initialized' && shape(params)) phase = 'ready'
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

    if (method === 'initialize' && phase === 'new') {
      if (!shape(params, 'protocolVersion', 'capabilities', 'clientInfo') ||
          params.protocolVersion !== version || !shape(params.capabilities) ||
          !shape(params.clientInfo, 'name', 'version') ||
          !token(params.clientInfo.name) || !token(params.clientInfo.version)) return badParams()
      phase = 'negotiated'
      return success({ protocolVersion: version, capabilities: { tools: {} },
        serverInfo: { name: 'saracraft-offline', version: '1.0.0' } })
    }
    if (method === 'ping') return shape(params) ? success({}) : badParams()
    if (phase !== 'ready') return error(id, -32002, 'Not initialized')
    if (method === 'tools/list') return shape(params) ? success({ tools }) : badParams()
    if (method !== 'tools/call') return error(id, -32601, 'Method not found')
    if (!call || !tools.some(tool => tool.name === params.name)) return badParams()

    // No queue: STOP can enter the session while a previous action is pending.
    try {
      const result = await invoke(params.name)
      return success({ structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: !['OBSERVED', 'COMPLETED', 'HALT_ACKNOWLEDGED'].includes(result.state) })
    } catch { return error(id, -32603, 'Internal error') }
  }
}
