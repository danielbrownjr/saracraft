import { describePlan } from './confirmation.js'
import { parsePlan } from './ollama.js'
import { reasonCode } from '../src/controller.js'
import { gameplayInput } from '../src/commands.js'

export function goalRequest(text) {
  return gameplayInput(text)?.request ?? null
}

const point = p => p && [p.x, p.y, p.z].every(Number.isFinite)
function validState(s) {
  return point(s?.position) && Number.isFinite(s.health) && s.health >= 0 && s.health <= 2048 &&
    (s.commander === null || point(s.commander)) && Array.isArray(s.inventory) && Array.isArray(s.nearby)
}

// Report sensor availability without cueing the planner with possible targets.
export function planPrompt(request, state) {
  const inventory = Array.isArray(state?.inventory) ? 'available' : 'unknown'
  const view = !Array.isArray(state?.nearby) ? 'unknown' : state.nearbyTruncated ? 'partial view' : 'local view'
  return `Sara sensors: inventory ${inventory}, ${view}.\nPlayer: ${request}`
}

const messages = Object.freeze({
  player_inventory: "I can't see your inventory.",
  refuse: "I can't do that. It's outside my allowed actions.",
  clarify: 'What would you like me to do? Please specify the action and target.',
  acknowledge: "Understood. I won't start a new action.",
  hello: "Hi! I'm here to help.",
  thanks: "You're welcome!",
  unknown: "I can't verify that from my observations."
})

const registryName = name => typeof name === 'string' && /^[a-z0-9_]{1,64}$/.test(name)
function list(prefix, entries, partial = false) {
  const shown = []
  for (const entry of entries) {
    if ((prefix + [...shown, entry].join(', ')).length > 175) { partial = true; break }
    shown.push(entry)
  }
  return prefix + shown.join(', ') + (partial ? ' (partial list).' : '.')
}

export function formatReply(kind, state) {
  if (Object.hasOwn(messages, kind)) return messages[kind]
  if (kind === 'health' && Number.isFinite(state?.health) && state.health >= 0 && state.health <= 2048) return 'My health is ' + state.health + '.'
  if (kind === 'inventory') {
    const items = state?.inventory
    if (!Array.isArray(items) || !items.every(i => registryName(i?.name) && Number.isSafeInteger(i.count) && i.count > 0))
      return "I can't check my inventory right now."
    if (!items.length) return 'My inventory is empty.'
    return list('My inventory contains ', items.map(i => i.count + ' ' + i.name.replaceAll('_', ' ')))
  }
  if (kind === 'nearby') {
    if (!Array.isArray(state?.nearby)) return "I can't check my surroundings right now."
    const entities = state.nearby.map(e => {
      const name = e?.item?.name ?? e?.kind
      if (!registryName(name) || name === 'unknown') return 'an unidentified entity'
      return (e.item ? 'dropped ' : '') + name.replaceAll('_', ' ')
    })
    if (!entities.length) return 'No entities reported in my local scan. My view is limited.'
    return list('My local scan shows ', entities, state.nearbyTruncated)
  }
  return messages.unknown
}

// Veto only. Never replace one action with another or authorize a subset of a bad plan.
export function planConflict(request, plan) {
  if (plan.length === 1 && plan[0] === 'stop') return null
  const text = request.trim().toLowerCase().replaceAll('’', "'")
  if (/(?:^|\s)\/[a-z]|^(?:please\s+)?(?:mine|dig|break|destroy)\b/.test(text)) return 'refuse'
  // A single negative imperative cannot justify any substitute. For coordinated
  // requests check only explicitly prohibited verbs, leaving other clauses intact.
  const forbidden = { follow:'follow', come:'come', approach:'come', look:'look',
    face:'look', turn:'look', collect:'collect', grab:'collect', pick:'collect', stop:'stop' }
  const coordinated = /[,;.!?]\s*\w|\b(?:then|and|but|instead|just)\b/.test(text)
  for (const match of text.matchAll(/\b(?:don't|do not|never)\s+([a-z]+)\b/g)) {
    const verb = match[1]
    const single = !coordinated && /^(?:please\s+)?$/.test(text.slice(0, match.index))
    if (verb === 'move' && single) return 'acknowledge'
    if (!Object.hasOwn(forbidden, verb)) continue
    if (single) return 'acknowledge'
    if (plan.includes(forbidden[verb])) return 'clarify'
  }
  return null
}

const commands = Object.freeze({ follow:'!sara follow', come:'!sara come', look:'!sara look', collect:'!sara collect', stop:'!sara stop' })
export function actionFailure(action, reason) {
  if (reason === 'NO_DROPPED_ITEM') return 'No eligible drop nearby.'
  if (reason === 'COMMANDER_UNSEEN') return "I can't see you."
  if (reason === 'COMMANDER_OUT_OF_RANGE') return "You're too far away."
  if (reason === 'UNKNOWN_STATE' || reason === 'STATE_UNAVAILABLE') return "I couldn't verify a safe route."
  if (reason === 'TIME_LIMIT') return 'Time limit reached.'
  if (reason === 'ORIENTATION_UNVERIFIED') return "I couldn't verify which way I'm facing."
  if (reason === 'TARGET_CHANGED') return 'The target changed.'
  if (reason === 'INVENTORY_UNAVAILABLE') return "I can't check my inventory."
  if (action === 'collect') return "I couldn't verify the pickup."
  if (action === 'come' || action === 'comeHere') return "I couldn't verify arrival."
  return 'Could not verify ' + action + '.'
}

const acknowledgements = {
  come: 'Reached your location.', look: 'Looking at you.', collect: 'Pickup verified.',
  stop: 'Halt acknowledged. Physical stop unverified.'
}

export async function runGoal({request, provider, confirmation, preview, observe, execute, reply, report, signal, current}) {
  const allowed = () => !signal.aborted && current()
  const end = (reason, step) => report('goal_end', {reason, step})
  function snapshot(step) {
    let state
    try { state = observe() } catch {}
    if (validState(state)) return state
    if (allowed()) {
      const reason = reasonCode(state?.reason, 'OBSERVATION_UNAVAILABLE')
      reply(reason === 'INVENTORY_UNAVAILABLE' ? formatReply('inventory', null) : messages.unknown)
      end(reason, step)
    }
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
    // Read the current snapshot after inference. An unavailable sensor cannot
    // establish emptiness, and a chat reply cannot certify a completed action.
    let state
    try { state = observe() } catch {}
    if (!allowed()) return
    reply(formatReply(proposal.reply, state))
    end('CHAT', 1)
    return
  }
  const conflict = planConflict(request, proposal.plan)
  if (conflict) {
    reply('Declined plan: ' + describePlan(proposal.plan) + '. ' + formatReply(conflict))
    end('PLAN_CONFLICT', 1)
    return
  }
  const stop = proposal.plan[0] === 'stop'
  if (stop) {
    // Log every inferred halt, including potential false positives, separately
    // from direct commands. Neither a stale view nor a heuristic may veto STOP.
    report('inferred_stop', {step:1})
  } else {
    report('plan_pending', {steps:proposal.plan.length})
    const result = await confirmation?.offer(proposal.plan, signal, preview)
    if (!allowed()) return
    if (result !== 'CONFIRMED') {
      if (result === 'CANCELLED') reply('Plan cancelled.')
      else if (result === 'PREVIEW_FAILED') reply("I couldn't send the plan.")
      else if (result === 'PLAN_EXPIRED') reply('Plan expired. Please ask again.')
      end(['PLAN_EXPIRED','CANCELLED'].includes(result) ? result : 'PREVIEW_FAILED', 1)
      return
    }
    report('plan_confirmed', {steps:proposal.plan.length})
  }
  for (const [index, action] of proposal.plan.entries()) {
    const step = index + 1
    if (!allowed() || (!stop && !snapshot(step)) || !allowed()) return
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
      reply(actionFailure(action, reason))
      end(reason, step)
      return
    }
    if (acknowledgements[action]) reply(acknowledgements[action])
    if (step === proposal.plan.length) end('COMPLETED', step)
  }
}
