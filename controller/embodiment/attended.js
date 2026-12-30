// Owner library only. No login, launcher, service, provider or process creation.
// The trusted caller supplies a fresh signed bot factory and two independent
// lifetime signals. A relay never receives this module or any of its handles.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { identity, target, verifyConnection } from '../connection/connection.js'
import { runtimeOptions } from '../connection/runtime-config.js'
import { openGameMemory } from './game-memory.js'
import { serveSession } from './owner.js'
import { openLiveSession, validateGrant } from './session.js'

const uuid = value => typeof value === 'string' ? value.replaceAll('-', '').toLowerCase() : ''
const objective = readFileSync(new URL('trial/objective.txt', import.meta.url), 'utf8')
  .replace('small\nsynthetic world', 'immediate area').trim()

function authenticated(bot) {
  const c = bot._client
  return c.state === 'play' && bot.physicsEnabled === true &&
    typeof bot.physics?.simulatePlayer === 'function' && typeof bot.look === 'function' &&
    bot.version === target.version && bot.username === identity.name &&
    uuid(c.uuid) === uuid(identity.uuid) && uuid(c.session?.selectedProfile?.id) === uuid(identity.uuid) &&
    c.socket?.remoteAddress === target.host && c.socket.remotePort === target.port &&
    c.socket.destroyed === false && c.cipher && c._session?.uuid &&
    c.profileKeys?.expiresOn?.getTime() > Date.now()
}

function findCommander(bot, id) {
  const matches = Object.values(bot.players ?? {}).filter(p => uuid(p.uuid) === uuid(id))
  // Only absence is retriable. An ambiguous or inconsistent identity is terminal.
  if (!matches.length || (matches.length === 1 && matches[0].entity == null)) return null
  const entity = matches.length === 1 && matches[0].entity
  if (entity && uuid(entity.uuid) === uuid(id) && entity.isValid !== false &&
      entity !== bot.entity && Number.isSafeInteger(entity.id) && bot.entities?.[entity.id] === entity &&
      !Object.values(bot.entities).some(other => other !== entity && uuid(other?.uuid) === uuid(id))) return entity
  return false
}

// One connection, one owner-created grant, one private socket. No automatic
// reconnect. Storage is consulted before connection and flushed after halt.
export async function runAttended({ createBot, commanderUuid, directory, grant, ownerSignal,
  executiveSignal, isInhibited, memoryDirectory, worldEpoch, ready, report = () => {} }) {
  const commander = runtimeOptions(['--walk'], { SARACRAFT_COMMANDER_UUID: commanderUuid }).commanderUuid
  const { actions, budget, ttlMs } = validateGrant(grant, true)
  if (typeof createBot !== 'function' || typeof ready !== 'function' ||
      !(ownerSignal instanceof AbortSignal) || !(executiveSignal instanceof AbortSignal) ||
      ownerSignal === executiveSignal || ownerSignal.aborted || executiveSignal.aborted ||
      typeof worldEpoch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(worldEpoch) ||
      typeof isInhibited !== 'function' || isInhibited() !== false) throw new Error('Owner unavailable')

  const memory = openGameMemory({ directory: memoryDirectory, worldId: 'dedicated-' + worldEpoch,
    sessionId: randomUUID() })
  const records = []
  const record = value => records.push({ value, at: Date.now() })
  const connection = new AbortController()
  const startupDeadline = performance.now() + 30_000
  let transportClosed = false
  let healthInitialized = false
  let bot, session, serving, player, self, signingSession, signingId, result
  const stop = () => { void session?.stop(); connection.abort() }
  const lost = () => { void session?.disconnect(); connection.abort() }
  const notify = event => {
    try { report(event) } catch { stop() }
  }
  function check() {
    if (ownerSignal.aborted) return 'STOP'
    if (executiveSignal.aborted || connection.signal.aborted) return 'DISCONNECTED'
    if (isInhibited() !== false) return 'INHIBITED'
    if (!session?.initialized && performance.now() >= startupDeadline) return 'EXPIRED'
    // Mineflayer can emit spawn inside the first update_health handler,
    // before assigning health. Only the initial absence is retriable.
    if (bot && (healthInitialized || bot.health !== undefined)) {
      if (!Number.isFinite(bot.health) || bot.health <= 0) return 'DISCONNECTED'
      healthInitialized = true
    }
    if (self) {
      if (!authenticated(bot) || bot._client._session !== signingSession || signingSession.uuid !== signingId ||
          bot.entity !== self || self.isValid === false || bot.entities?.[self.id] !== self) return 'DISCONNECTED'
      const current = findCommander(bot, commander)
      if (current === false || (player && current !== player)) return 'TARGET_CHANGED'
    }
    return null
  }

  try {
    const context = memory.context()
    ownerSignal.addEventListener('abort', stop, { once: true })
    executiveSignal.addEventListener('abort', lost, { once: true })
    await verifyConnection({
      config: target, signal: connection.signal, maxAttempts: 1, stay: true, sessionMs: 90_000,
      createBot() {
        if (check()) throw new Error('Owner unavailable')
        bot = createBot(target)
        try {
          session = openLiveSession({ actions, budget, ttlMs },
            { bot, commanderUuid: commander, commander: () => player, check, record, report: notify })
          session.signal.addEventListener('abort', () => connection.abort(), { once: true })
        } catch (error) {
          bot.quit()
          throw error
        }
        return bot
      },
      admitMovement() {
        if (!self) {
          self = bot.entity
          signingSession = bot._client._session
          signingId = signingSession?.uuid
        }
        if (!self || !session.ready) return false
        player = findCommander(bot, commander)
        return player === null || !healthInitialized ? 'waiting' : Boolean(player)
      },
      onClosing() { void session?.disconnect() },
      report(event) {
        if (event === 'disconnected') transportClosed = true
        if (event !== 'movement_ready') return
        try {
          const startupMs = Math.ceil(startupDeadline - performance.now())
          if (startupMs <= 0 || !player || !session.ready) return lost()
          record({ type: 'objective', text: objective })
          serving = serveSession({ session, directory, startupMs, report: notify })
            .then(owner => {
              if (session.ready) {
                // The trusted supervisor stages only the objective and bounded
                // untrusted data. Neither is evaluated here or used as policy.
                try { Promise.resolve(ready({ path: owner.path, objective, context })).catch(stop) }
                catch { stop() }
              }
              return owner.done
            }).catch(() => { lost() })
        } catch { lost() }
      }
    })
    const receipt = await serving
    if (!session) throw new Error('Connection unavailable')
    const halt = await session.disconnect()
    result = { ...receipt, ...halt, reason: session.signal.reason, memoryRecords: 0,
      storage: records.length ? 'SAVED' : 'EMPTY', transportClosed }
    // Storage is independent of the completed halt. Count only confirmed commits.
    try {
      for (const { value, at } of records) {
        memory.append(value, at)
        result.memoryRecords++
      }
    } catch { result.storage = 'FAILED' }
    return result
  } finally {
    ownerSignal.removeEventListener('abort', stop)
    executiveSignal.removeEventListener('abort', lost)
    try { await session?.revoke() } finally {
      try { memory.close() } catch (error) {
        if (!result) throw error
        result.storage = 'FAILED'
      }
    }
  }
}
