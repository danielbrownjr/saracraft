import test from 'node:test'
import assert from 'node:assert/strict'
import { goalRequest, planPrompt, runGoal } from './goal.js'
import { parsePlan } from './ollama.js'

const state = {position:{x:0,y:64,z:0},health:20,commander:{x:2,y:64,z:0},inventory:[],nearby:[]}
function fixture(output = {plan:['come','look']}) {
  const ac = new AbortController()
  const actions = [], replies = [], events = [], prompts = []
  const run = overrides => runGoal({
    request:'test', signal:ac.signal, current:()=>true, observe:()=>state,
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
