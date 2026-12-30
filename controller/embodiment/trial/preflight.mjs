// Linux x86-64, trusted checkout. Both owner instances grant zero effects.
// Give the client only the reviewed files and one fresh socket, never this launcher.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { startOwner } from '../owner.js'
import { catalogHash, configHash, mockConfig } from './surface.mjs'

const here = import.meta.dirname
const cliHash = '046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b'

async function check(phase, dir, cli, config) {
  const events = []
  const owner = await startOwner({ scenario: 'inventory', directory: join(dir, phase), report: e => events.push(e) })
  try {
    const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
      '--setenv', 'HOME', '/home/game', '--setenv', 'CODEX_HOME', '/home/game/.codex', '--setenv', 'PATH', '/usr/bin',
      '--tmpfs', '/tmp', '--tmpfs', '/home/game', '--dir', '/home/game/.codex',
      '--dir', '/work', '--chdir', '/work', '--proc', '/proc', '--dev', '/dev']
    const bind = (from, to = from) => args.push('--ro-bind', from, to)
    bind('/lib64/ld-linux-x86-64.so.2')
    for (const lib of ['libdl.so.2', 'libstdc++.so.6', 'libm.so.6', 'libgcc_s.so.1', 'libpthread.so.0', 'libc.so.6']) {
      bind('/lib/x86_64-linux-gnu/' + lib)
    }
    bind(process.execPath, '/usr/bin/node')
    bind(cli, '/usr/bin/codex')
    for (const file of ['config.toml', 'catalog.json', 'inventory.mjs', 'surface.mjs', 'probe.mjs', 'objective.txt']) {
      bind(join(here, file), '/opt/game/' + file)
    }
    bind(join(here, '../relay.mjs'), '/opt/game/relay.mjs')
    bind(config, '/home/game/.codex/config.toml')
    bind(owner.path, '/run/game/mcp.sock')
    args.push('--remount-ro', '/', '--', '/usr/bin/node', '/opt/game/probe.mjs', phase, readlinkSync('/proc/self/ns/net'))
    const { stdout } = await promisify(execFile)('/usr/bin/bwrap', args, {
      env: {}, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 16384
    })
    const result = JSON.parse(stdout)
    const receipt = await owner.done
    if (result.phase !== phase || events.map(e => e.event).join() !== 'READY,INITIALIZED,CLOSED' ||
        events[1].protocolVersion !== '2025-06-18' || receipt.reason !== 'DISCONNECTED' ||
        receipt.state !== 'HALT_ACKNOWLEDGED' || !receipt.controlsCleared || !receipt.executionSettled ||
        receipt.outcomes.length !== 0) throw new Error('Unexpected owner activity')
    return { ...result, protocolVersion: events[1].protocolVersion, owner: receipt }
  } finally {
    await owner.session.stop()
  }
}

let stage = 'runtime and configuration'
async function main() {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2]) || process.version !== 'v22.23.5') {
    throw new Error('Expected Node 22.23.5 and an absolute CLI path')
  }
  const cli = realpathSync(process.argv[2])
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(cli)) hash.update(chunk)
  if (hash.digest('hex') !== cliHash) throw new Error('Unexpected Codex binary')
  const trial = join(here, 'config.toml')
  const dir = mkdtempSync(join(tmpdir(), 'sc-'))
  try {
    const mock = join(dir, 'mock.toml')
    writeFileSync(mock, mockConfig(readFileSync(trial, 'utf8')), { flag: 'wx', mode: 0o600 })
    stage = 'isolated MCP inventory'
    const inventory = await check('inventory', dir, cli, trial)
    stage = 'isolated mock request'
    const request = await check('mock', dir, cli, mock)
    console.log(JSON.stringify({ cli: '0.180.0', cliHash, configHash, catalogHash, inventory, request }, null, 2))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch(() => {
  console.error('Offline preflight failed during ' + stage + '. Do not proceed.')
  process.exitCode = 1
})
