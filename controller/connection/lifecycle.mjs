// Independent R5 acceptance cases. See README.md for the external fixture contract.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'

const other = '11111111-1111-4111-8111-111111111111'
const ask = '!sara ask face me'
const pair = '!sara ask face me then walk to me'
const confirm = id => `!sara confirm ${id}`
const plan = (...actions) => ({ plan: actions })
const settle = async () => { await turn(); await turn() }
function gate() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

function ids(f) {
  const seen = new Set()
  for (const [key, text] of f.acts) {
    if (key !== 'chat') continue
    for (const m of text.matchAll(/!sara confirm ([A-Za-z0-9_-]+)/g)) seen.add(m[1])
  }
  return [...seen]
}
function proposal(f, number = 1) {
  const issued = ids(f)
  assert.equal(issued.length, number, 'expected a fresh ID shown in chat')
  return issued.at(-1)
}
function outcomes(f) {
  return f.reports.filter(r => r.event === 'goal_action')
    .map(r => [r.action === 'comeHere' ? 'come' : r.action, r.state])
}
function trace(f) {
  return f.acts.filter(([k, v]) => k === 'lookAt' || (k === 'goal' && v != null) || v === true)
    .map(([k]) => k)
}
function idle(f) {
  assert.equal(f.controller.activeTaskId, null, 'no active controller task')
  assert.ok(!f.bot.pathfinder.goal, 'no active goal')
  assert.equal(Object.values(f.bot.controlState).some(Boolean), false, 'controls released')
}
function dormant(f, calls = 1) {
  assert.equal(f.calls, calls, 'unexpected inference count')
  assert.deepEqual(trace(f), [], 'even transient actuation counts')
  assert.deepEqual(outcomes(f), [], 'no goal action before authorization')
  assert.deepEqual(f.controller.events.filter(e => e.state === 'RUNNING' && e.kind !== 'stop'), [],
    'no dispatch before authorization')
  idle(f)
}
function looked(f, calls = 1) {
  assert.equal(f.calls, calls)
  assert.deepEqual(trace(f), ['lookAt'])
  assert.deepEqual(outcomes(f), [['look', 'COMPLETED']])
  idle(f)
}
async function interrupt(f, kind, index) {
  if (kind === 'shutdown') f.shutdown.abort()
  else if (kind === 'death' || kind === 'end') f.bot.emit(kind)
  else f.packet('!sara ' + kind, index)
  await settle()
}

export function register(makeFixture) {
  async function run(inputs, body) {
    let now = 100000
    let calls = 0
    const state = {}
    const f = await makeFixture({
      now: () => now,
      readState: () => ({
        air: 300, inWater: false, nextStepInWater: false, entitiesObserved: true,
        creeperDistance: null, sampledAt: Date.now(), observedAt: Date.now(), ...state
      }),
      inference: {
        async plan() {
          const n = calls++
          // Extra calls get a harmless finite reply. Call counts remain observable.
          return n < inputs.length ? inputs[n] : { reply: 'hello' }
        }
      }
    })
    try {
      Object.defineProperty(f, 'calls', { get: () => calls })
      f.state = state
      f.advance = ms => { now += ms }
      f.send = async (...args) => { f.packet(...args); await settle() }
      const { bot } = f
      bot.entities = { 1: bot.entity }
      bot.health = 20
      bot.inventory = { items: () => [] }
      bot.entity.eyeHeight = 1.62
      bot.lookAt = async q => {
        f.acts.push(['lookAt', q])
        if (f.holdLook) await f.holdLook
        const d = q.minus(bot.entity.position.offset(0, 1.62, 0))
        bot.entity.yaw = Math.atan2(-d.x, -d.z)
        bot.entity.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z))
      }
      await body(f)
    } finally { await f.close() }
  }

  test('R5/01 only confirmation releases the exact ordered plan, one effect at a time', async () => {
    await run([plan('look', 'come')], async f => {
      const latch = gate()
      f.holdLook = latch.promise
      await f.send(pair, 0)
      const id = proposal(f)
      dormant(f)
      await f.send(confirm(id), 1)
      assert.deepEqual(trace(f), ['lookAt'], 'come must wait for verified orientation')
      assert.ok(!f.bot.pathfinder.goal)
      latch.release()
      await settle()
      assert.deepEqual(trace(f), ['lookAt', 'goal'])
      assert.equal(f.bot.pathfinder.goal.x, 5, 'goal should be the commander snapshot')
      f.bot.entity.position = f.bot.players.commander.entity.position.clone()
      f.bot.emit('goal_reached')
      await settle()
      assert.deepEqual(outcomes(f), [['look', 'COMPLETED'], ['come', 'COMPLETED']])
      assert.deepEqual(trace(f), ['lookAt', 'goal'])
      assert.equal(f.calls, 1, 'confirmation cannot silently replan')
      idle(f)
    })
  })

  test('R5/02 conversational yes, missing or wrong IDs and appended commands cannot authorize', async () => {
    await run([plan('look')], async f => {
      await f.send(ask, 0)
      const id = proposal(f)
      const wrong = (id[0] === '1' ? '2' : '1') + id.slice(1)
      let index = 1
      for (const text of ['yes', '!sara yes', '!sara confirm', confirm(wrong),
        confirm(id) + ' extra', confirm(id) + ' !sara follow', 'yes ' + confirm(id)]) {
        await f.send(text, index++)
        dormant(f)
      }
      await f.send(confirm(id), index)
      looked(f)
    })
  })

  test('R5/03 another verified player in the roster cannot ask, confirm, cancel or stop', async () => {
    await run([plan('look')], async f => {
      f.bot.players.visitor = { uuid: other, entity: { position: f.bot.entity.position.clone() } }
      const visitor = { sender: other, verified: true }
      await f.send(ask, 0, visitor)
      dormant(f, 0)
      assert.deepEqual(ids(f), [])
      await f.send(ask, 1)
      const id = proposal(f)
      await f.send(confirm(id), 2, visitor)
      dormant(f)
      await f.send('!sara cancel', 3, visitor)
      await f.send('!sara stop', 4, visitor)
      dormant(f)
      await f.send(confirm(id), 5)
      looked(f)
    })
  })

  test('R5/04 signature, encryption, commander roster and valid index gate both ask and confirm', async () => {
    for (const mode of ['unverified', 'plaintext', 'absent', 'missing-index', 'negative-index']) {
      await run([plan('look')], async f => {
        const { _client, players } = f.bot
        const commander = players.commander
        const invalid = async (text, index) => {
          const fields = {}
          if (mode === 'unverified') fields.verified = false
          if (mode === 'plaintext') _client.cipher = null
          if (mode === 'absent') delete players.commander
          if (mode === 'missing-index') fields.globalIndex = undefined
          if (mode === 'negative-index') fields.globalIndex = -1
          await f.send(text, index, fields)
          _client.cipher = {}
          players.commander = commander
        }
        await invalid(ask, 0)
        dormant(f, 0)
        assert.deepEqual(ids(f), [])
        await f.send(ask, 1)
        const id = proposal(f)
        await invalid(confirm(id), 2)
        dormant(f)
        await f.send(confirm(id), 3)
        looked(f)
      })
    }
  })

  test('R5/05 replayed asks and non-increasing packet indices cannot create or consume an offer', async () => {
    await run([plan('look')], async f => {
      await f.send(ask, 7)
      const id = proposal(f)
      await f.send(ask, 7)
      await f.send(confirm(id), 6)
      await f.send(confirm(id), 7)
      dormant(f)
      assert.equal(proposal(f), id)
      await f.send(confirm(id), 8)
      looked(f)
    })
  })

  test('R5/06 duplicate confirmations during the same turn, in flight and after completion run once', async () => {
    await run([plan('look')], async f => {
      const latch = gate()
      f.holdLook = latch.promise
      await f.send(ask, 0)
      const text = confirm(proposal(f))
      dormant(f)
      f.packet(text, 1)
      f.packet(text, 1)
      f.packet(text, 2)
      await settle()
      await f.send(text, 3)
      assert.deepEqual(trace(f), ['lookAt'])
      latch.release()
      await settle()
      looked(f)
      await f.send(text, 4)
      looked(f)
    })
  })

  test('R5/07 60-second lifetime is half-open and an expired ID stays spent', async () => {
    for (const age of [59999, 60000, 60001]) {
      await run([plan('look')], async f => {
        await f.send(ask, 0)
        const text = confirm(proposal(f))
        dormant(f)
        f.advance(age)
        await f.send(text, 1)
        if (age < 60000) looked(f)
        else {
          dormant(f)
          await f.send(text, 2)
          dormant(f)
        }
      })
    }
  })

  test('R5/08 cancel invalidates a displayed offer and a still unresolved inference', async () => {
    await run([plan('look'), plan('look')], async f => {
      await f.send(ask, 0)
      const old = proposal(f)
      await f.send('!sara cancel', 1)
      await f.send(confirm(old), 2)
      dormant(f)
      await f.send(ask, 3)
      const next = proposal(f, 2)
      await f.send(confirm(next), 4)
      looked(f, 2)
    })
    const late = gate()
    await run([late.promise], async f => {
      await f.send(ask, 0)
      dormant(f)
      await f.send('!sara cancel', 1)
      late.release(plan('look'))
      await settle()
      assert.deepEqual(ids(f), [])
      dormant(f)
    })
  })

  test('R5/09 replacement by an ask or a direct command retires the old ID', async () => {
    await run([plan('come'), plan('look')], async f => {
      await f.send('!sara ask walk to me', 0)
      const old = proposal(f)
      await f.send(ask, 1)
      const next = proposal(f, 2)
      await f.send(confirm(old), 2)
      dormant(f, 2)
      await f.send(confirm(next), 3)
      looked(f, 2)
    })
    await run([plan('come')], async f => {
      await f.send('!sara ask walk to me', 0)
      const old = proposal(f)
      await f.send('!sara look', 1)
      assert.deepEqual(trace(f), ['lookAt'])
      await f.send(confirm(old), 2)
      assert.deepEqual(trace(f), ['lookAt'])
      assert.equal(f.calls, 1)
      idle(f)
    })
  })

  test('R5/10 direct STOP retires the displayed ID and discards unresolved results', async () => {
    await run([plan('look')], async f => {
      await f.send(ask, 0)
      const text = confirm(proposal(f))
      await f.send('!sara stop', 1)
      await f.send(text, 2)
      dormant(f)
    })
    const late = gate()
    await run([late.promise], async f => {
      await f.send(pair, 0)
      dormant(f)
      await f.send('!sara stop', 1)
      late.release(plan('look', 'come'))
      await settle()
      assert.deepEqual(ids(f), [])
      dormant(f)
    })
  })

  test('R5/11 standalone inferred STOP halts active follow without issuing an ID', async () => {
    await run([plan('stop')], async f => {
      await f.send('!sara follow', 0)
      f.bot.emit('physicsTick')
      await settle()
      assert.equal(f.bot.controlState.forward, true, 'follow must be active at setup')
      const before = trace(f)
      await f.send('!sara ask stop moving', 1)
      assert.equal(f.calls, 1)
      assert.deepEqual(ids(f), [])
      assert.deepEqual(outcomes(f), [['stop', 'COMPLETED']])
      assert.ok(f.acts.some(([k, v]) => k === 'chat' && /unverified/i.test(v)),
        'acknowledgement must preserve uncertainty about physical cessation')
      f.bot.emit('physicsTick')
      await settle()
      assert.deepEqual(trace(f), before)
      idle(f)
    })
  })

  test('R5/12 an obsolete result cannot replace a newer proposal or issue a late STOP', async () => {
    for (const obsolete of ['come', 'stop']) {
      const late = gate()
      await run([late.promise, plan('look')], async f => {
        await f.send(obsolete === 'come' ? '!sara ask walk to me' : '!sara ask stop moving', 0)
        dormant(f)
        await f.send(ask, 1)
        const id = proposal(f)
        late.release(plan(obsolete))
        await settle()
        assert.deepEqual(ids(f), [id])
        dormant(f, 2)
        await f.send(confirm(id), 2)
        looked(f, 2)
      })
    }
  })

  test('R5/13 death, disconnect or shutdown invalidate both offers and late inference', async () => {
    for (const event of ['death', 'end', 'shutdown']) {
      await run([plan('look')], async f => {
        await f.send(ask, 0)
        const text = confirm(proposal(f))
        await interrupt(f, event, 1)
        await f.send(text, 2)
        dormant(f)
      })
      const late = gate()
      await run([late.promise], async f => {
        await f.send(ask, 0)
        dormant(f)
        await interrupt(f, event, 1)
        late.release(plan('look'))
        await settle()
        assert.deepEqual(ids(f), [])
        dormant(f)
      })
    }
  })

  test('R5/14 a reconnect by the same commander cannot reuse a previous session ID', async () => {
    let old
    await run([plan('look')], async f => {
      await f.send(ask, 0)
      old = proposal(f)
      dormant(f)
      await interrupt(f, 'end', 1)
    })
    await run([plan('look')], async f => {
      await f.send(confirm(old), 0)
      dormant(f, 0)
      await f.send(ask, 1)
      const next = proposal(f)
      assert.notEqual(next, old)
      await f.send(confirm(old), 2)
      dormant(f)
      await f.send(confirm(next), 3)
      looked(f)
    })
  })

  test('R5/15 interruption during confirmed movement prevents late completion and all later steps', async () => {
    for (const event of ['stop', 'death', 'end', 'shutdown']) {
      await run([plan('come', 'look')], async f => {
        await f.send('!sara ask walk to me then face me', 0)
        const text = confirm(proposal(f))
        dormant(f)
        await f.send(text, 1)
        assert.deepEqual(trace(f), ['goal'])
        f.bot.emit('physicsTick')
        await settle()
        assert.equal(f.bot.controlState.forward, true)
        const before = trace(f)
        await interrupt(f, event, 2)
        idle(f)
        f.bot.entity.position = f.bot.players.commander.entity.position.clone()
        f.bot.emit('goal_reached')
        f.bot.emit('physicsTick')
        await f.send(text, 3)
        assert.deepEqual(trace(f), before)
        assert.ok(!outcomes(f).some(([action]) => action === 'look'))
        assert.equal(f.calls, 1)
        idle(f)
      })
    }
  })

  test('R5/16 newly unsafe or unknown telemetry blocks an approved move and the rest of the plan', async () => {
    for (const hazard of [{ nextStepInWater: true }, { creeperDistance: 6 }, { entitiesObserved: false }]) {
      await run([plan('come', 'look')], async f => {
        await f.send('!sara ask walk to me then face me', 0)
        const text = confirm(proposal(f))
        dormant(f)
        Object.assign(f.state, hazard)
        await f.send(text, 1)
        assert.deepEqual(trace(f), [])
        assert.ok(!outcomes(f).some(([a, s]) => a === 'look' || s === 'COMPLETED'))
        idle(f)
        for (const field of Object.keys(hazard)) delete f.state[field]
        await f.send(text, 2)
        assert.equal(f.calls, 1)
        assert.deepEqual(trace(f), [], 'safety failure must consume approval')
        idle(f)
      })
    }
  })

  test('R5/17 a successful prefix and failed collection leave the suffix unexecuted', async () => {
    await run([plan('look', 'collect', 'come')], async f => {
      await f.send('!sara ask face me then collect an item then walk to me', 0)
      const text = confirm(proposal(f))
      dormant(f)
      await f.send(text, 1)
      const actions = f.reports.filter(r => r.event === 'goal_action')
      assert.deepEqual(actions.map(r => r.action), ['look', 'collect'])
      assert.equal(actions[0].state, 'COMPLETED')
      assert.notEqual(actions[1].state, 'COMPLETED')
      assert.equal(actions[1].reason, 'NO_DROPPED_ITEM')
      assert.ok(f.reports.some(r => r.event === 'goal_end' && r.reason === 'NO_DROPPED_ITEM'))
      await f.send(text, 2)
      assert.deepEqual(trace(f), ['lookAt'])
      assert.equal(outcomes(f).length, 2)
      assert.equal(f.calls, 1)
      idle(f)
    })
  })

  test('R5/18 invalid plans cannot issue approvals, execute prefixes or trigger mixed STOP', async () => {
    for (const invalid of [
      plan('stop', 'come'), plan('come', 'stop'), plan('follow', 'look'),
      plan('look', 'teleport'), plan('look', 'come', 'collect', 'follow'), plan(),
      { plan: 'look' }
    ]) {
      await run([invalid], async f => {
        await f.send('!sara ask do a task for me', 0)
        assert.deepEqual(ids(f), [])
        dormant(f)
        await f.send('!sara confirm 00000000', 1)
        dormant(f)
      })
    }
  })
}
