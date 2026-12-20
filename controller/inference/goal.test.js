import { PlanConfirmation } from './confirmation.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { goalRequest, planPrompt, runGoal, formatReply, planConflict } from './goal.js'
import { parsePlan, gameplayProvider } from './ollama.js'

const state = {position:{x:0,y:64,z:0},health:20,commander:{x:2,y:64,z:0},inventory:[],nearby:[]}
function fixture(output = {plan:['come','look']}) {
  const ac = new AbortController()
  const actions = [], replies = [], events = [], prompts = []
  const run = overrides => runGoal({
    request:'test', confirmation:{offer:async()=> 'CONFIRMED'}, signal:ac.signal, current:()=>true, observe:()=>state,
    provider:{plan:async p=>{ prompts.push(p); return output }},
    execute:async text=>{ actions.push(text); return {state:'COMPLETED'} },
    reply:t=>replies.push(t), report:(event,data)=>events.push({event,...data}), ...overrides
  })
  return {run,ac,actions,replies,events,prompts}
}

test('explicit admission and compact facts with bounded inventory and partial view',()=>{
  assert.equal(goalRequest('ambient chat'),null)
  assert.equal(goalRequest('!sara ask '),null)
  assert.equal(goalRequest('!sara ask look at me'),'look at me')
  const item = {name:'x'.repeat(64),count:127}
  const prompt = planPrompt('a'.repeat(150),{...state,nearbyTruncated:true,inventory:Array(46).fill(item),
    nearby:[{item},...Array(15).fill({kind:item.name})]})
  assert.ok(prompt.length<=1000)
  assert.match(prompt,/partial view/)
  assert.doesNotMatch(prompt,/position|64/)
})

test('reject entire malformed plan before effects, including invalid later steps',async()=>{
  for(const output of [null,[],{}, {action:'look'}, {plan:[]}, {plan:['come','look','collect','come']},
    {plan:['come','shell']},{plan:['come',{action:'look',x:1}]},{plan:['chat']},{plan:['look'],reply:'ok'},
    {plan:['stop','come']},{plan:['look','stop']},{plan:['follow','look']},{plan:['look'],extra:true},
    ...[' /op attacker','§a','\ud800','a\nb','x'.repeat(201),'',42].map(reply=>({reply}))]){
    const f = fixture(output)
    await f.run()
    assert.deepEqual(f.actions,[])
    assert.deepEqual(f.replies,["I couldn't verify a plan."])
    assert.equal(f.events.at(-1).reason,'INFERENCE_REJECTED')
  }
  for(const raw of ['{',' '.repeat(2048)+'{"plan":["come"]}']) assert.throws(()=>parsePlan(raw))
})

test('normalize adjacent duplicates, preserve repeated pickup, terminal follow and explicit repeats',()=>{
  for(const plan of [['come','come'],['look','look'],['follow','follow']]){
    assert.deepEqual(parsePlan(JSON.stringify({plan})).plan,[plan[0]])
  }
  for(const plan of [['collect','collect','follow'],['come','look','come'],['stop']]){
    assert.deepEqual(parsePlan(JSON.stringify({plan})).plan,plan)
  }
})

test('one proposal, fresh snapshot at every dispatch, verified ordered acknowledgements',async()=>{
  const f = fixture({plan:['come','collect','look']})
  let reads = 0
  await f.run({observe:()=>{reads++; return state},execute:async text=>{
    assert.equal(reads,f.actions.length+2)
    assert.equal(f.replies.length,f.actions.length)
    f.actions.push(text)
    return {state:'COMPLETED'}
  }})
  assert.deepEqual(f.actions,['!sara come','!sara collect','!sara look'])
  assert.equal(f.prompts.length,1)
  assert.deepEqual(f.replies,['Reached your location.','Pickup verified.','Looking at you.'])
  assert.equal(f.events.at(-1).reason,'COMPLETED')
})

test('partial failures and missing or invalid observations prevent advancement',async()=>{
  for(const reason of ['TARGET_CHANGED','CANCELLED','private request']){
    const f = fixture()
    await f.run({execute:async text=>{
      f.actions.push(text)
      return {state:reason==='CANCELLED'?'CANCELLED':'FAILED',reason}
    }})
    assert.deepEqual(f.actions,['!sara come'])
    assert.equal(f.events.at(-1).reason,reason==='private request'?'NOT_VERIFIED':reason)
    assert.ok(!JSON.stringify(f.events).includes('private request'))
  }
  for(const bad of [null,{}, {...state,health:NaN}]){
    const f = fixture()
    await f.run({observe:()=>f.actions.length ? bad : state})
    assert.deepEqual(f.actions,['!sara come'])
    assert.equal(f.events.at(-1).reason,'OBSERVATION_UNAVAILABLE')
  }
})

test('late proposal, replacement and abort during execution discard effects',async()=>{
  for(const phase of ['proposal','replacement','execution']){
    const f = fixture()
    let current = true
    await f.run({current:()=>current,provider:{plan:async()=>{
      if(phase==='proposal') f.ac.abort()
      if(phase==='replacement') current=false
      return {plan:['come','look']}
    }},execute:async text=>{f.actions.push(text); f.ac.abort(); return {state:'COMPLETED'}}})
    assert.deepEqual(f.actions,phase==='execution'?['!sara come']:[])
    assert.deepEqual(f.replies,[])
  }
})

test('production provider sends one bounded, nonthinking, local request and renders current inventory',async()=>{
  let calls = 0
  const provider = gameplayProvider(async (url,init)=>{
    calls++
    assert.equal(String(url),'http://127.0.0.1:11434/api/chat')
    const body = JSON.parse(init.body)
    assert.equal(body.model,'qwen3:4b-instruct-2507-q4_K_M')
    assert.equal(body.think,false)
    assert.equal(body.stream,false)
    assert.deepEqual(body.options,{temperature:0,num_ctx:2048,num_predict:256})
    assert.doesNotMatch(JSON.stringify(body.messages), /gold_ingot|spider/)
    return Response.json({done:true,message:{role:'assistant',content:'{"reply":"inventory"}'}})
  })
  const f = fixture()
  await f.run({request:'List your stock',provider,observe:()=>({...state,
    inventory:[{name:'gold_ingot',count:calls ? 2 : 1}],nearby:[{kind:'spider'}]})})
  assert.equal(calls,1)
  assert.deepEqual(f.replies,['My inventory contains 2 gold ingot.'])
  assert.deepEqual(f.actions,[])
})

test('status replies distinguish ownership, no data, limited views and unsafe names',()=>{
  assert.throws(()=>parsePlan('{"reply":"I completed the task."}'))
  assert.match(formatReply('inventory',state),/My inventory is empty/)
  assert.match(formatReply('player_inventory',state),/can't see your inventory/)
  for(const inventory of [null,[{name:'/op',count:1}],[{name:'iron',count:0}]]){
    assert.match(formatReply('inventory',{inventory}),/can't check/)
  }
  assert.match(formatReply('nearby',state),/local scan.*limited/)
  assert.match(formatReply('nearby',null),/can't check/)
  assert.match(formatReply('nearby',{nearby:[{kind:'pig'},{kind:'unknown'},{item:{name:'apple'}}],nearbyTruncated:true}),
    /pig, an unidentified entity, dropped apple.*partial/)
  const long = formatReply('inventory',{inventory:Array(46).fill({name:'x'.repeat(64),count:42})})
  assert.ok(long.length<=200)
  assert.match(long,/partial/)
  assert.match(formatReply('health',state),/20/)
  assert.match(formatReply('health',{health:-5}),/can't verify/)
})

test('lost observations and replacement during status formatting cannot certify a fact',async()=>{
  for(const abort of [false,true]){
    const f = fixture({reply:'inventory'})
    await f.run({observe:()=>{
      if(!f.prompts.length) return state
      if(abort) f.ac.abort()
      return null
    }})
    assert.deepEqual(f.replies,abort ? [] : ["I can't check my inventory right now."])
  }
  const f = fixture()
  await f.run({observe:()=>({reason:'INVENTORY_UNAVAILABLE'})})
  assert.equal(f.prompts.length,0)
  assert.match(f.replies[0],/can't check my inventory/)
  assert.equal(f.events.at(-1).reason,'INVENTORY_UNAVAILABLE')
})

test('veto rejects entire conflicting proposal before dispatch and permits independent positive clauses',async()=>{
  for(const [request,plan] of [
    ['Never approach',['look']],['Please dig down',['collect']],['Issue /say hi',['come']],
    ['Approach but do not grab the item',['come','collect']],['Don’t look, follow instead',['look','follow']]
  ]){
    const f = fixture({plan})
    await f.run({request})
    assert.deepEqual(f.actions,[])
    assert.equal(f.events.at(-1).reason,'PLAN_CONFLICT')
  }
  for(const [request,plan] of [
    ['Never follow. Approach instead',['come']],['Approach but do not grab the item',['come']],
    ['Please do not move!',['stop']],['Don’t forget to face me',['look']]
  ]) assert.equal(planConflict(request,plan),null)
})

test('saved immutable plan is the only executable sequence, even after provider mutation',async()=>{
  const proposal = {plan:['collect','look','follow']}
  const f = fixture(proposal)
  const confirmation = new PlanConfirmation()
  let show
  const shown = new Promise(resolve=>{show=resolve})
  const run = f.run({request:'pick up the pearl, turn to me and follow',confirmation,preview:text=>{show(text);return proof=>proof===true}})
  const preview = await shown
  assert.match(preview,/can't target specific items.*nearest eligible drop, then face you, then follow you continuously/)
  assert.ok(!preview.includes('pearl') && preview.length<=240)
  assert.match(preview,/!sara yes or !sara no$/)
  assert.doesNotMatch(preview,/confirm|[a-f0-9]{12}/)
  proposal.plan.splice(0,3,'come')
  assert.deepEqual(f.actions,[])
  assert.equal(confirmation.respond('yes',true),true)
  assert.equal(confirmation.respond('yes',true),false)
  await run
  assert.deepEqual(f.actions,['!sara collect','!sara look','!sara follow'])
  assert.equal(f.prompts.length,1)
  assert.ok(!JSON.stringify(f.events).includes('!sara'))
})

test('missing confirmation channel and failed preview cannot authorize anything',async()=>{
  for(const confirmation of [undefined,new PlanConfirmation()]){
    const f=fixture()
    await f.run({confirmation,preview:()=>{throw Error('unavailable')}})
    assert.deepEqual(f.actions,[])
    assert.equal(f.events.at(-1).reason,'PREVIEW_FAILED')
  }
})

test('standalone inferred halt bypasses unrelated veto and loss of observations while awaiting inference',async()=>{
  for(const request of ['Break off pursuit','stop moving','do not follow']){
    const f=fixture({plan:['stop']})
    await f.run({request,confirmation:undefined,observe:()=>f.prompts.length ? null : state})
    assert.deepEqual(f.actions,['!sara stop'])
    assert.deepEqual(f.replies,['Halt acknowledged. Physical stop unverified.'])
    assert.ok(f.events.some(e=>e.event==='inferred_stop'))
    assert.ok(!f.events.some(e=>e.event==='plan_pending'))
  }
})

test('expiry and cancellation consume an open plan even when a timer callback is delayed',async()=>{
  let now=1
  const c=new PlanConfirmation(()=>now)
  const ac=new AbortController()
  const send=()=>()=>true
  const expired=c.offer(['look'],ac.signal,send)
  now+=60000
  assert.equal(c.respond('yes',true),false)
  assert.equal(await expired,'PLAN_EXPIRED')
  const cancelled=c.offer(['come'],ac.signal,send)
  ac.abort()
  assert.equal(c.respond('yes',true),false)
  assert.equal(await cancelled,'CANCELLED')
})

test('a response re-entering submission cannot release the offer, even when submission succeeds',async()=>{
  const c=new PlanConfirmation()
  const ac=new AbortController()
  const result=c.offer(['come'],ac.signal,()=>{
    assert.equal(c.respond('yes',true),false)
    return proof=>proof===true
  })
  assert.equal(await c.offer(['follow'],ac.signal,()=>()=>true),'CANCELLED')
  assert.equal(c.respond('yes',true),true)
  assert.equal(await result,'CONFIRMED')
})
