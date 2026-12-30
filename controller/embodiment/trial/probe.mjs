// Only run inside the disposable namespace created by preflight.mjs.
// Never return a completion, execute a model tool, or record a request body.
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, readlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { inspect } from './inventory.mjs'
import { catalogHash, checkCatalog, checkRequest, mockConfig, model, sha256 } from './surface.mjs'

const read = path => readFileSync(path, 'utf8')
const cli = '/usr/bin/codex'
const env = { HOME: '/home/game', CODEX_HOME: '/home/game/.codex', PATH: '/usr/bin' }
const options = { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 6000, maxBuffer: 4194304 }
const run = (...args) => execFileSync(cli, args, options)
const marker = 'offline-inventory-ended'
// Pin the full wire definitions too, including model-visible descriptions.
const toolsHash = 'ee1c715088cb4278ffc606abb0d0f2bb440944ac49af5853eed1cb26774e2541'

async function firstRequest(instructions) {
  let requests = 0, result, invalid = false
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    try {
      if (++requests !== 1 || req.method !== 'POST' || req.url !== '/v1/responses' ||
          req.headers.host !== '127.0.0.1:8448' || req.headers['content-encoding'] ||
          Object.keys(req.headers).some(k => /authorization|cookie|api-key|token/i.test(k))) {
        throw new Error('Unexpected HTTP request')
      }
      let bytes = 0
      const chunks = []
      for await (const chunk of req) {
        if ((bytes += chunk.length) > 262144) throw new Error('Request too large')
        chunks.push(chunk)
      }
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      result = checkRequest(raw, instructions)
    } catch { invalid = true }
    res.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify({ error: { message: marker } }))
  })
  server.on('clientError', (_, socket) => { invalid = true; socket.destroy() })
  server.listen(8448, '127.0.0.1')
  await once(server, 'listening')
  try {
    const turn = promisify(execFile)(cli, ['exec', '--strict-config', '--model', model, '--cd', '/work',
      '--skip-git-repo-check', '--sandbox', 'read-only', '--web-search', 'disabled', '--no-subagents',
      '--no-read-memories', '--ephemeral', '--json', '-'], { ...options, timeout: 12000 })
    turn.child.stdin.on('error', () => { invalid = true })
    turn.child.stdin.end(read('/opt/game/objective.txt'))
    const failure = await turn.then(() => null, error => error)
    // An arbitrary nonzero exit or a tool listing from a failed startup is insufficient.
    if (failure?.code !== 1 || failure.killed || !failure.stdout.trim().split('\n').some(line => {
      const event = JSON.parse(line)
      return event.type === 'turn.failed' && event.error?.message?.includes(marker)
    })) throw new Error('No deliberate mock refusal')
  } finally {
    server.close()
    server.closeAllConnections()
  }
  if (invalid || requests !== 1 || result?.toolsSha256 !== toolsHash) throw new Error('First request rejected')
  return { requests, httpStatus: 400, cliExit: 1, authHeaders: false, ...result }
}

function verifyFeatures() {
  const flags = new Map(run('features', 'list').trim().split('\n').map(line => {
    const fields = line.trim().split(/\s+/)
    return [fields[0], fields.at(-1)]
  }))
  const forbidden = ['apps', 'browser_use', 'code_mode', 'code_mode_only', 'code_mode_host',
    'computer_use', 'daemon_auto_start', 'hooks', 'image_generation', 'memories', 'multi_agent',
    'multi_agent_v2', 'plugins', 'shell_tool', 'tool_suggest', 'view_image']
  if (forbidden.some(key => flags.get(key) !== 'false') || flags.get('skip_host_skill_discovery') !== 'true') {
    throw new Error('Unexpected effective features')
  }
  // These flags can stay on despite the template. Check the actual request
  // and enforce filesystem and network isolation outside the CLI.
  return { unified_exec: flags.get('unified_exec'), daemon_updates: flags.get('daemon_updates') }
}

async function probe() {
  const [, , phase, outerNetwork] = process.argv
  if (!['inventory', 'mock'].includes(phase) || process.cwd() !== '/work' ||
      !/^net:\[\d+\]$/.test(outerNetwork) || readlinkSync('/proc/self/ns/net') === outerNetwork ||
      Object.keys(networkInterfaces()).join() !== 'lo') throw new Error('Missing isolation')
  const trial = read('/opt/game/config.toml')
  const mock = mockConfig(trial)
  const catalog = read('/opt/game/catalog.json')
  if (sha256(catalog) !== catalogHash || read(env.CODEX_HOME + '/config.toml') !== (phase === 'mock' ? mock : trial) ||
      run('--version').trim() !== 'codex-cli 0.180.0') throw new Error('Unexpected build or files')
  run('app-server', '--strict-config', '--print-startup-config')
  const servers = JSON.parse(run('mcp', 'list', '--json'))
  const transport = servers[0]?.transport
  if (servers.length !== 1 || servers[0].name !== 'saracraft' || !servers[0].enabled ||
      transport?.type !== 'stdio' || transport.command !== '/usr/bin/node' || transport.cwd !== '/work' ||
      transport.env != null || transport.env_vars?.length !== 0 ||
      JSON.stringify(transport.args) !== '["/opt/game/relay.mjs","/run/game/mcp.sock"]') {
    throw new Error('Unexpected MCP configuration')
  }
  const entry = checkCatalog(JSON.parse(catalog))
  const effective = checkCatalog(JSON.parse(run('debug', 'models')))
  if (effective.model_messages?.instructions_template !== entry.model_messages.instructions_template) {
    throw new Error('Catalog was not applied')
  }
  const summary = { phase, model, featureListing: verifyFeatures(),
    tool_mode: effective.tool_mode, multi_agent_version: effective.multi_agent_version,
    shell_type: effective.shell_type, apply_patch_tool_type: effective.apply_patch_tool_type, network: 'loopback-only' }
  if (phase === 'inventory') {
    await inspect()
    return { ...summary, servers: 1, resources: 0, templates: 0 }
  }
  return { ...summary, ...await firstRequest(entry.model_messages.instructions_template) }
}

probe().then(result => console.log(JSON.stringify(result))).catch(() => {
  console.error('Offline probe failed. Do not proceed.')
  process.exitCode = 1
})
