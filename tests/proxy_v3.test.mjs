import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {test} from 'node:test'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

const endpoint='/api/v1/responses'
const first={role:'user',content:'Look for the worker timeout'}
const second={role:'user',content:'Explain the next step'}
const sample=response('INFO worker ready\n'.repeat(1000)+'ERROR worker timeout')
async function fixture(t,...args) {
  const p=await mockProxy(undefined,args)
  t.after(()=>p.close())
  return p
}

test('shaping off and a full holdout leave structured policy, whitespace and user bytes untouched',async t=>{
  for (const args of [[],['--output-shaper','terse','--output-holdout','1']]) {
    const p=await fixture(t,...args)
    const wire='  {"instructions" : "hello\\n\\u0041", "input" : [{"role":"user","content":"\\u0042"}]}'
    assert.equal((await p.post(endpoint,wire)).text,wire)
    assert.equal(p.stats()[0].output_shaper_mode,args[1]||'off')
    assert.equal(p.stats()[0].output_shaper_holdout,!!args.length)
  }
})

test('output policy rejects invalid CLI or environment, including a nonfinite holdout',()=>{
  for(const args of [['--output-shaper','secret'],...['-0.5','2','1x','nan','inf'].map(n=>['--output-holdout',n]),[]]){
    const r=spawnSync(binary,['proxy','--listen','127.0.0.1:0',...args],{
      env:{...process.env,VIF_OUTPUT_SHAPER:args.length?'off':'invalid'},encoding:'utf8',timeout:cliTimeout(2500)})
    assert.ifError(r.error)
    assert.ok(r.status>0)
    assert.match(r.stderr,/holdout|off, terse or concise/)
  }
})

test('shaper appends only to the last leading instruction and freezes the transformed prefix',async t=>{
  const p=await fixture(t,'--output-shaper','terse')
  const developer={content:'Do not change safety rules.',role:'developer'}
  const initial=[{role:'system',content:'Base'},developer,first,sample]
  const before=await p.post(endpoint,{input:initial})
  const items=JSON.parse(before.text).input
  assert.deepEqual(items[0],initial[0])
  assert.match(items[1].content,/^Do not change safety rules\.\nBe terse\./)
  assert.deepEqual(items[2],first)
  assert.match(items[3].output,/vif blob /)
  const later={role:'developer',content:'New turn'}
  const next=await p.post(endpoint,{input:[...initial,later,second]})
  assert.ok(next.text.startsWith(before.text.slice(0,-2)+','))
  assert.deepEqual(JSON.parse(next.text).input.slice(-2),[later,second])
  assert.ok(p.stats()[1].prefix_bytes>0)
  assert.equal(p.stats()[1].prefix_drift,undefined)
})

test('shaper respects Responses policy after compressed history and Anthropic / Chat content blocks',async t=>{
  const p=await fixture(t,'--output-shaper','concise')
  const request=async(path,body)=>JSON.parse((await p.post(path,body)).text)
  for(const input of [[first,sample],[first,sample,second]]){
    const r=await request(endpoint,{input,instructions:'Answer in French.'})
    assert.match(r.instructions,/^Answer in French\.\nBe concise\./)
    assert.equal(r.input[0].content,first.content)
    assert.equal(r.input.length,input.length)
  }
  const block={type:'text',text:'Keep this',cache_control:{type:'ephemeral'}}
  const a=await request('/v1/messages',{system:[block],messages:[first]})
  assert.deepEqual(a.system[0],block)
  assert.match(a.system[1].text,/^Be concise/)
  assert.deepEqual(a.messages,[first])
  const c=await request('/v1/chat/completions',{messages:[{role:'system',content:[block]},first]})
  assert.deepEqual(c.messages[0].content[0],block)
  assert.match(c.messages[0].content[1].text,/^Be concise/)
  const noPolicy=await request('/api/v1/chat/completions',{messages:[first]})
  assert.equal(noPolicy.messages[0].role,'system')
  assert.deepEqual(noPolicy.messages[1],first)
  assert.match((await request(endpoint,{input:'text'})).instructions,/^Be concise/)
  assert.match((await request('/v1/messages',{messages:[first]})).system,/^Be concise/)
  assert.equal((await request('/v1/chat/completions',{messages:[]})).messages.length,1)
})

test('holdout is deterministic per session, including restarts',async t=>{
  const p=await fixture(t,'--output-shaper','terse','--output-holdout','0.5')
  async function cohort(){
    const seen=[]
    for(let i=0;i<10;++i) {
      const headers={session_id:'offline-session-'+i}
      for(const input of [[first],[first,second]]) {
        const r=await p.post(endpoint,{input},headers)
        const held=p.stats().at(-1).output_shaper_holdout
        assert.equal(held,!JSON.parse(r.text).instructions)
        if(input.length===1) seen.push(held)
        else assert.equal(held,seen[i])
      }
    }
    return seen
  }
  const firstRun=await cohort()
  assert.equal(new Set(firstRun).size,2)
  await p.restart()
  assert.deepEqual(await cohort(),firstRun)
})

test('10% holdout survives appends, credential rotation and session ID encoding across APIs',async t=>{
  const p=await fixture(t,'--output-shaper','terse','--output-holdout','0.1')
  for(const [path,key] of [[endpoint,'input'],['/v1/messages','messages'],['/v1/chat/completions','messages']]){
    for(const explicit of [true,false]){
      const cohorts=new Set()
      for(let i=0;i<6;++i) {
        const id='thread-'+i
        // Different anonymous conversations can share a long project preamble.
        const history=[{role:'user',content:explicit?'shared':('X'.repeat(5000)+id)}]
        const request=async(headers,extra={})=>{
          const r=await p.post(path,{[key]:history,...extra},headers)
          assert.equal(r.status,200)
          const {output_shaper_holdout:held,prefix_bytes}=p.stats().at(-1)
          assert.equal(held,!r.text.includes('Be terse.'))
          return {held,wire:r.text,prefix_bytes}
        }
        const initial=await request({authorization:'Bearer synthetic-1',...(explicit?{session_id:id}:{})})
        cohorts.add(initial.held)
        for(const [turn,extra] of [{session_id:id},{prompt_cache_key:id},{conversation:{id}}].entries()){
          history.push({role:'assistant',content:'OK'},second)
          const next=await request({authorization:'Bearer synthetic-'+(turn+1)},explicit?extra:{})
          assert.equal(next.held,initial.held,`${path} ${explicit?'explicit':'implicit'} session changed group`)
          assert.ok(next.wire.startsWith(initial.wire.slice(0,-2)+','))
          if(!turn) assert.ok(next.prefix_bytes>0)
        }
      }
      assert.equal(cohorts.size,2,'expected both shaped and held sessions')
    }
  }
})

test('drift records the exact first divergent byte only within the same session, without storing its text',async t=>{
  const p=await fixture(t)
  const tools=[{type:'function',name:'foo'}]
  const request={instructions:'α answer',tools,timestamp:100,input:[first,sample]}
  const send=async(session_id,body)=>{
    await p.post(endpoint,body,{session_id})
    return p.stats().at(-1)
  }
  const session='opaque-thread-identifier'
  const change=async (field,value,reason)=>{
    const old=Buffer.from(JSON.stringify(request))
    request[field]=value
    const updated=Buffer.from(JSON.stringify(request))
    const pos=old.findIndex((b,i)=>b!==updated[i])
    const r=await send(session,request)
    assert.equal(r.prefix_drift,reason)
    assert.equal(r.prefix_drift_offset,pos)
    const appended=await send(session,{...request,input:[...request.input,second]})
    assert.equal(appended.prefix_drift,undefined)
    request.input.push(second)
  }
  assert.equal((await send(session,request)).prefix_drift,undefined)
  assert.equal((await send('other',{...request,instructions:'different'})).prefix_drift,undefined)
  await change('instructions','α reply','system_prompt_changed')
  await change('tools',[{type:'function',name:'bar'}],'tools_changed')
  await change('timestamp',101,'volatile_prefix_token')
  await change('input',[second,sample],'early_message_mutated')
  assert.doesNotMatch(JSON.stringify(p.stats()),/opaque-thread|α reply|worker timeout/)
})

test('tools after history changing across an exact prefix hit are visible without reshaping',async t=>{
  const p=await fixture(t)
  for(const size of [0,4000]){
    const body={input:[first],tools:[{name:'one',description:'x'.repeat(size)}]}
    const headers={session_id:'suffix-'+size}
    await p.post(endpoint,body,headers)
    body.input.push(second)
    body.tools[0].name='two'
    const wire=JSON.stringify(body)
    assert.equal((await p.post(endpoint,wire,headers)).text,wire)
    const row=p.stats().at(-1)
    assert.ok(row.prefix_bytes)
    assert.equal(row.prefix_drift,'tools_changed')
    assert.equal(row.prefix_drift_offset,wire.indexOf('"two"')+1)
    await p.post(endpoint,wire,headers)
    assert.equal(p.stats().at(-1).prefix_drift,undefined)
  }
})

test('drift compares to the latest request even when a previous exact checkpoint is reused',async t=>{
  const p=await fixture(t)
  const send=async instructions=>{
    await p.post(endpoint,{instructions,input:[first,sample]},{session_id:'revert'})
    return p.stats().at(-1)
  }
  await send('policy one')
  assert.equal((await send('policy two')).prefix_drift,'system_prompt_changed')
  const back=await send('policy one')
  assert.ok(back.prefix_bytes)
  assert.equal(back.prefix_drift,'system_prompt_changed')
  assert.equal((await send('policy one')).prefix_drift,undefined)
})
