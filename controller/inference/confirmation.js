import { randomBytes } from 'node:crypto'

const lifetimeMs = 60_000
const steps = Object.freeze({
  come: 'approach your position once',
  look: 'face you once',
  follow: 'follow you continuously',
  collect: 'pick up nearest eligible drop'
})

export function confirmationId(text) {
  if (typeof text !== 'string' || text.length > 160) return null
  return /^!sara confirm ([a-f0-9]{12})$/i.exec(text.trim())?.[1] ?? null
}

export function describePlan(plan) {
  return plan.map(action => steps[action]).join(' then ')
}

// One instance per authenticated commander connection. The ID selects a plan.
// Authentication and chat replay checks must pass before confirm is called.
export class PlanConfirmation {
  #pending = null
  #now
  constructor(now = () => performance.now()) { this.#now = now }

  offer(plan, signal, send) {
    if (signal.aborted || this.#pending) return Promise.resolve('CANCELLED')
    const id = randomBytes(6).toString('hex')
    const preview = describePlan(plan)
    const limit = plan.includes('collect') ? "I can't target specific items. " : ''
    const expires = this.#now() + lifetimeMs
    return new Promise(resolve => {
      const finish = result => {
        if (this.#pending?.finish !== finish) return
        this.#pending = null
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        resolve(result)
      }
      const abort = () => finish('CANCELLED')
      const timer = setTimeout(() => finish('PLAN_EXPIRED'), lifetimeMs)
      timer.unref()
      signal.addEventListener('abort', abort, {once:true})
      this.#pending = { id, expires, finish }
      try {
        if (send(limit + 'Plan: ' + preview + '. Approve within 60s? !sara confirm ' + id + ' or !sara cancel') === false)
          finish('PREVIEW_FAILED')
      } catch { finish('PREVIEW_FAILED') }
    })
  }

  confirm(id) {
    const pending = this.#pending
    if (!pending || pending.id !== id) return false
    // A delayed timer cannot extend authority. Consume before resuming the goal.
    const valid = this.#now() < pending.expires
    pending.finish(valid ? 'CONFIRMED' : 'PLAN_EXPIRED')
    return valid
  }
}
