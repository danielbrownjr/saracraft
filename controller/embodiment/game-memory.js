// Private Linux owner storage. No MCP methods, grants or controller callbacks.
// Capture the timestamp at observation time and flush only after revocation.
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { reasonCode } from '../src/controller.js'

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants
const recordLimit = 8192, fileLimit = 128 * 1024, countLimit = 64
const sources = Object.freeze({
  objective: 'owner', observation: 'observed', action: 'controller',
  location: 'observed', summary: 'model', assumption: 'assumed'
})
const effects = ['look_at_commander', 'come_to_commander', 'collect_nearest_drop']
const states = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REJECTED']
const sessionReasons = ['STOP', 'REVOKED', 'EXPIRED', 'INHIBITED', 'OUT_OF_SCOPE', 'BUDGET_EXHAUSTED',
  'DEATH', 'RESPAWN', 'NOT_VERIFIED']
const id = v => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v)
const registry = v => typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v)
const time = v => Number.isSafeInteger(v) && v >= 0
const bytes = v => Buffer.byteLength(JSON.stringify(v))
const shape = (v, ...keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype && Reflect.ownKeys(v).length === keys.length &&
  keys.every(k => Object.hasOwn(v, k))
const list = (v, max) => Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype &&
  v.length <= max && Reflect.ownKeys(v).length === v.length + 1
const item = (v, max) => shape(v, 'name', 'count') && registry(v.name) &&
  Number.isSafeInteger(v.count) && v.count > 0 && v.count <= max

function observation(v) {
  return shape(v, 'health', 'inventory', 'nearby', 'partial', 'commanderDistance', 'facingCommander') &&
    Number.isFinite(v.health) && v.health > 0 && v.health <= 2048 &&
    typeof v.partial === 'boolean' && typeof v.facingCommander === 'boolean' &&
    (v.commanderDistance === null ? !v.facingCommander : Number.isFinite(v.commanderDistance) && v.commanderDistance >= 0) &&
    list(v.inventory, 46) && v.inventory.every(i => item(i, 46 * 127)) &&
    v.inventory.reduce((slots, i) => slots + Math.ceil(i.count / 127), 0) <= 46 &&
    new Set(v.inventory.map(i => i.name)).size === v.inventory.length &&
    list(v.nearby, 16) && v.nearby.every(e =>
      shape(e, 'kind', 'item') && registry(e.kind) && (e.item === null || item(e.item, 127)))
}

function valid(record) {
  switch (record?.type) {
    case 'objective':
    case 'summary':
    case 'assumption':
      return shape(record, 'type', 'text') && typeof record.text === 'string' &&
        /^[A-Za-z0-9 _,.!?()'\n-]{1,768}$/.test(record.text) && record.text.trim().length > 0 &&
        !/\b(?:password|bearer|token|credential|api_key|session_id)\b/i.test(record.text)
    case 'observation':
      return shape(record, 'type', 'observation') && observation(record.observation)
    case 'location':
      return shape(record, 'type', 'dimension', 'x', 'y', 'z', 'resource') &&
        ['overworld', 'the_nether', 'the_end'].includes(record.dimension) &&
        [record.x, record.y, record.z].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 30_000_000) &&
        (record.resource === null || registry(record.resource))
    case 'action':
      return shape(record, 'type', 'tool', 'state', 'reason') && effects.includes(record.tool) &&
        states.includes(record.state) && (record.state === 'COMPLETED' ? record.reason === '' :
          sessionReasons.includes(record.reason) || reasonCode(record.reason, null) !== null)
    default:
      return false
  }
}

function check(value) {
  if (!value) throw new Error('Invalid game memory')
}

function load(path, worldId) {
  let fd
  try {
    fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
      (stat.mode & 0o7777) === 0o600 && stat.size > 0 && stat.size <= fileLimit)
    const data = Buffer.alloc(stat.size + 1)
    check(readSync(fd, data) === stat.size)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, stat.size))
    const file = JSON.parse(raw)
    // The store writes one compact JSON value and a newline. Reject duplicate
    // keys, alternate encodings, unknown versions and partial records.
    check(shape(file, 'version', 'worldId', 'entries') && file.version === 1 && file.worldId === worldId &&
      Array.isArray(file.entries) && file.entries.length <= countLimit && file.entries.every(e =>
        shape(e, 'sessionId', 'at', 'record') && id(e.sessionId) && time(e.at) &&
        valid(e.record) && bytes(e.record) <= recordLimit))
    check(raw === JSON.stringify(file) + '\n')
    return file.entries
  } catch {
    throw new Error('Unsafe or malformed game memory')
  } finally {
    closeSync(fd)
  }
}

// A pending file is both an exclusive writer claim and the unpublished copy.
// Leave any pre-existing claim alone, including after an interrupted write.
function commit(directoryFd, path, worldId, entry) {
  const pending = path + '.pending'
  const fd = openSync(pending, O_WRONLY | O_NOFOLLOW | O_CREAT | O_EXCL, 0o600)
  let published = false
  try {
    check((fstatSync(fd).mode & 0o7777) === 0o600)
    const entries = [entry, ...load(path, worldId)].slice(0, countLimit)
    const file = { version: 1, worldId, entries }
    while (bytes(file) + 1 > fileLimit) entries.pop()
    writeFileSync(fd, JSON.stringify(file) + '\n')
    fsyncSync(fd)
    renameSync(pending, path)
    published = true
    fsyncSync(directoryFd)
  } finally {
    closeSync(fd)
    if (!published) unlinkSync(pending)
  }
}

export function openGameMemory({ directory, worldId, sessionId, now = Date.now } = {}) {
  check(id(worldId) && id(sessionId) && typeof now === 'function' &&
    typeof directory === 'string' && directory === resolve(directory) &&
    realpathSync(dirname(directory)) === dirname(directory))
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const fd = openSync(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
  // Pin the verified directory across renames. Never follow a user-controlled
  // path component inside it or derive the storage name from gameplay text.
  const path = join('/proc/self/fd', String(fd), 'world-' + worldId + '.json')
  let closed = false
  try {
    const stat = fstatSync(fd)
    check(stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700)
    // Reject every existing claim, including dangling links. Keep O_EXCL
    // at commit for claims that arrive after this startup check.
    if (lstatSync(path + '.pending', { throwIfNoEntry: false })) {
      throw new Error('Pending game memory claim requires recovery')
    }
    load(path, worldId)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  return Object.freeze({
    append(record, at = now()) {
      check(!closed && time(at) && valid(record))
      const raw = JSON.stringify(record)
      check(Buffer.byteLength(raw) <= recordLimit)
      const copy = JSON.parse(raw)
      check(valid(copy))
      commit(fd, path, worldId, { sessionId, at, record: copy })
    },
    context({ maxBytes = 4096, currentSessionOnly = false } = {}) {
      const result = { untrusted: true, records: [] }
      const current = now()
      check(!closed && time(current) && typeof currentSessionOnly === 'boolean' &&
        Number.isSafeInteger(maxBytes) && maxBytes >= bytes(result) && maxBytes <= 4096)
      let seenObservation = false
      for (const e of load(path, worldId)) {
        if (currentSessionOnly && e.sessionId !== sessionId) continue
        const { type } = e.record
        const stale = e.sessionId !== sessionId || current < e.at || current - e.at >= 30_000 ||
          (type === 'observation' && seenObservation)
        if (type === 'observation') seenObservation = true
        result.records.push({ sessionId: e.sessionId, at: e.at, source: sources[type], stale, ...e.record })
        if (bytes(result) > maxBytes) result.records.pop()
      }
      return result
    },
    close() {
      if (closed) return
      closed = true
      closeSync(fd)
    }
  })
}
