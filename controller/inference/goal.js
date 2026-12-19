import { parsePlan } from './ollama.js'
import { reasonCode } from '../src/controller.js'

// Explicit authenticated !sara ask requests only. No ambient chat or autonomous loop.
export function goalRequest(text) {
  if (typeof text !== 'string' || text.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(text)) return null
  const match = /^!sara ask (.{1,150})$/i.exec(text.trim())
  return match?.[1].trim() || null
}

const point = p => p && [p.x, p.y, p.z].every(Number.isFinite)
function validState(s) {
  return point(s?.position) && Number.isFinite(s.health) && s.health >= 0 && s.health <= 2048 &&
    (s.commander === null || point(s.commander)) && Array.isArray(s.inventory) && Array.isArray(s.nearby)
}

export function planPrompt(request, state) {
  const { position: p, commander: c, nearby, inventory } = state
  const distance = c && Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z)
  const facts = [!c ? 'player unseen' : distance <= 8 ? 'player near' : distance <= 32 ? 'player far' : 'player out of range']
  const drop = nearby.find(e => e.item)?.item
  if (drop) facts.push(drop.name + ' on ground')
  facts.push(...nearby.filter(e => !e.item && e.kind !== 'player').slice(0, 3).map(e => e.kind))
  if (state.nearbyTruncated || nearby.length > 3) facts.push('partial view')
  facts.push('health ' + state.health)
  if (inventory.length) facts.push('carrying ' + inventory.slice(0, 4).map(i => i.count + ' ' + i.name).join(', ') +
    (inventory.length > 4 ? ' and more' : ''))
  return 'Seen: ' + facts.join(', ') + '\nPlayer: ' + request
}

const commands = Object.freeze({ follow:'!sara follow', come:'!sara come', look:'!sara look', collect:'!sara collect', stop:'!sara stop' })
const acknowledgements = {
  come: 'Reached your location.', look: 'Looking at you.', collect: 'Pickup verified.',
  stop: 'Halt acknowledged. Physical stop unverified.'
}

export async function runGoal({request, provider, observe, execute, reply, report, signal, current}) {
  const allowed = () => !signal.aborted && current()
  const end = (reason, step) => report('goal_end', {reason, step})
  function snapshot(step) {
    let state
    try { state = observe() } catch {}
    if (validState(state)) return state
    if (allowed()) end(reasonCode(state?.reason, 'OBSERVATION_UNAVAILABLE'), step)
    return null
  }
  if (!allowed()) return
  const initial = snapshot(1)
  if (!initial || !allowed()) return
  let proposal
  try {
    report('inference_start', {step: 1})
    const output = await provider.plan(planPrompt(request, initial), signal, metrics => {
      if (allowed()) report('inference_metrics', metrics)
    })
    if (!allowed()) return
    proposal = parsePlan(JSON.stringify(output))
  } catch {
    if (allowed()) {
      reply("I couldn't verify a plan.")
      end('INFERENCE_REJECTED', 1)
    }
    return
  }
  if (!allowed()) return
  if (proposal.reply !== undefined) {
    reply(proposal.reply)
    end('CHAT', 1)
    return
  }
  for (const [index, action] of proposal.plan.entries()) {
    const step = index + 1
    if (!allowed() || !snapshot(step) || !allowed()) return
    report('inference_intent', {step, action})
    if (!allowed()) return
    let result
    try { result = await execute(commands[action], action) } catch {}
    if (!allowed()) return
    const state = ['COMPLETED','FAILED','REJECTED','CANCELLED','TIMED_OUT'].includes(result?.state) ? result.state : 'FAILED'
    const reason = state === 'COMPLETED' ? '' : reasonCode(result?.reason, state === 'CANCELLED' ? state : 'NOT_VERIFIED')
    report('goal_action', {step, action, state, reason})
    if (!allowed()) return
    if (state !== 'COMPLETED') {
      if (state !== 'CANCELLED') reply('Could not verify ' + action + '.')
      end(reason, step)
      return
    }
    if (acknowledgements[action]) reply(acknowledgements[action])
    if (step === proposal.plan.length) end('COMPLETED', step)
  }
}
