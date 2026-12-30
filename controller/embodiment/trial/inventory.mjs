// Future operator preflight only. App Server discovery on an observation-only
// disposable socket. No thread, turn, model prompt or gameplay tool call.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const expected = Object.freeze(['collect_nearest_drop', 'come_to_commander', 'look_at_commander', 'observe', 'status', 'stop'])

function emptyInput(schema) {
  return schema?.type === 'object' && schema.additionalProperties === false &&
    Object.keys(schema).length === 3 && schema.properties && typeof schema.properties === 'object' &&
    !Array.isArray(schema.properties) && Object.keys(schema.properties).length === 0
}

export function checkInventory(result) {
  const server = result?.data?.[0]
  if (result?.nextCursor !== null || !Array.isArray(result.data) ||
      result.data.length !== 1 || server.name !== 'saracraft' ||
      server.toolsError !== null || server.pluginId !== null || server.httpOrigin !== null ||
      server.httpUrl != null || !server.serverCapabilities?.tools ||
      !Array.isArray(server.resources) || server.resources.length ||
      !Array.isArray(server.resourceTemplates) || server.resourceTemplates.length ||
      JSON.stringify(Object.keys(server.tools).sort()) !== JSON.stringify(expected) ||
      !expected.every(name => server.tools[name].name === name && emptyInput(server.tools[name].inputSchema))) {
    throw new Error('Unexpected MCP inventory')
  }
}

export async function inspect() {
  const child = spawn('/usr/bin/codex', ['app-server', '--strict-config', '--stdio'], {
    cwd: '/work', stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: '/home/game', CODEX_HOME: '/home/game/.codex', PATH: '/usr/bin' }
  })
  const closed = once(child, 'close').catch(() => [null])
  const output = createInterface({ input: child.stdout })
  child.on('error', () => output.close())
  child.stdin.on('error', () => output.close())
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'game_inventory', title: 'Inventory', version: '1' } } })
    let initialized = false
    for await (const line of output) {
      const message = JSON.parse(line)
      if (message.id === undefined) continue
      if (message.error || !message.result) break
      if (!initialized && message.id === 1) {
        initialized = true
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'mcpServerStatus/list', params: { detail: 'full' } })
      } else if (initialized && message.id === 2) {
        checkInventory(message.result)
        return
      } else break
    }
    throw new Error('Incomplete inventory')
  } finally {
    child.stdin.end()
    output.close()
    child.stdout.resume()
    // EOF asks App Server to release its own stdio relay. The supervisor
    // bounds the whole process group even if shutdown stalls.
    const [code] = await closed
    if (code !== 0) throw new Error('Inventory client failed')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--inventory-only') throw new Error('Requires --inventory-only')
  inspect().then(() => console.log('MCP inventory verified:', ...expected)).catch(() => {
    console.error('Inventory unavailable or unexpected. Stop.')
    process.exitCode = 1
  })
}
