const lifetimeMs = 60_000
const steps = Object.freeze({
  come: 'come over',
  look: 'face you',
  follow: 'follow you continuously',
  collect: 'pick up the nearest eligible drop'
})

export function describePlan(plan) {
  return plan.map(action => steps[action]).join(', then ')
}

// One per connection. Each offer object is its own private generation.
// submit returns a verifier bound to the signed request and this exact preview.
export class PlanConfirmation {
  #pending = null
  #now
  constructor(now = () => performance.now()) { this.#now = now }
  get pending() { return this.#pending !== null }

  offer(plan, signal, submit) {
    if (signal.aborted || this.pending) return Promise.resolve('CANCELLED')
    const limit = plan.includes('collect') ? "I can't target specific items. " : ''
    const text = limit + "I'll " + describePlan(plan) + '. Proceed? !sara yes or !sara no'
    return new Promise(resolve => {
      const finish = result => {
        if (this.#pending !== offer) return
        this.#pending = null
        clearTimeout(offer.timer)
        signal.removeEventListener('abort', abort)
        resolve(result)
      }
      const abort = () => finish('CANCELLED')
      const offer = { finish }
      this.#pending = offer
      signal.addEventListener('abort', abort, {once:true})
      let accepts
      try { accepts = submit(text) } catch {}
      if (this.#pending !== offer) return
      if (typeof accepts !== 'function') return finish('PREVIEW_FAILED')
      offer.expires = this.#now() + lifetimeMs
      offer.timer = setTimeout(() => finish('PLAN_EXPIRED'), lifetimeMs)
      offer.timer.unref()
      offer.accepts = accepts
    })
  }

  respond(answer, proof) {
    const offer = this.#pending
    if (!offer?.accepts || (answer !== 'yes' && answer !== 'no')) return false
    if (this.#now() >= offer.expires) {
      offer.finish('PLAN_EXPIRED')
      return false
    }
    if (!offer.accepts(proof)) return false
    // Consume before the promise continuation can dispatch even the first step.
    offer.finish(answer === 'yes' ? 'CONFIRMED' : 'CANCELLED')
    return true
  }
}
