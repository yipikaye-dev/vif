import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Watcher} from './live_watch.mjs'
import {Ledger, Monitor, replayDefault} from './live_ab.mjs'
import {startUI} from './ui.mjs'

const now = Date.parse('2026-12-27T10:00:00Z')
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'vif-watch-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir = join(root,'sessions')
  const day = join(dir,'2026/12/27')
  mkdirSync(day,{recursive:true})
  return {dir,day,root}
}

function turn(id,offset,{vif=false,write=false,context=true,prompt=id}={}) {
  const msg = (type,data={}) => ({type:'event_msg',payload:{type,...data}})
  const completed = item => msg('item_completed',{item})
  const rows = [msg('task_started',{turn_id:id})]
  if (context) rows.push({type:'turn_context',payload:{cwd:'/repo',model:'gpt-6-astra',effort:'low'}})
  rows.push(msg('user_message',{message:prompt}),completed(vif
    ? {type:'McpToolCall',server:'vif',tool:'code_query',status:'completed'}
    : {type:'CommandExecution',command:['cat','README.md'],exitCode:0}))
  if (write) rows.push(completed({type:'FileChange'}))
  rows.push({type:'token_usage_record',payload:{response_id:id,turn_token_usage:{input_tokens:70,cached_input_tokens:20}}},
    msg('task_complete',{duration_ms:500}))
  return rows.map(row=>JSON.stringify({...row,timestamp:new Date(now+offset).toISOString()})).join('\n')+'\n'
}

test('backfill counts distinct eligible turns across files and also shows the latest skipped rows', t => {
  const {dir,day,root} = fixture(t)
  const copy = turn('recent',-4)
  writeFileSync(join(day,'a.jsonl'),turn('older',-11)+turn('vif',-6,{vif:true})+copy)
  // A later turn in an established thread can inherit prior context.
  writeFileSync(join(day,'c.jsonl'),turn('context',-2,{context:false}))
  writeFileSync(join(day,'b.jsonl'),turn('write-old',-8,{write:true})+turn('shell',-5)+copy+
    turn('write',-3,{write:true})+turn('assignment',-1,{prompt:'password=example'}))
  mkdirSync(join(root,'archived_sessions'))
  writeFileSync(join(root,'archived_sessions','old.jsonl'),turn('archived',0))
  const watch = new Watcher(dir,3,now)
  const rows = watch.poll()
  assert.deepEqual(rows.map(r=>r.ts_ms-now),[-5,-4,-3,-2,-1])
  assert.deepEqual(rows.filter(r=>!r.skip).map(r=>r.observed),['base','base','base'])
  assert.equal(rows[2].skip,'skipped (write)')
  assert.equal(rows[3].skip,'skipped (context)')
  assert.equal(rows.at(-1).prompt,'password=example')
  assert.equal(new Set(rows.map(r=>r.id)).size,5)
  assert.deepEqual(watch.poll(),[])
})

test('historical scan releases abandoned prompts and resumes an in-flight UTF-8 turn on append', t => {
  const {dir,day} = fixture(t)
  const inflight = Buffer.from(turn('alive',1,{prompt:'Read café docs'}))
  const cut = inflight.indexOf('é')+1
  for(let i=0;i<60;i++) {
    const file = join(day,i+'.jsonl')
    writeFileSync(file,turn('done'+i,i-100))
    appendFileSync(file,inflight.subarray(0,cut))
  }
  const watch = new Watcher(dir,2,now)
  assert.deepEqual(watch.poll().map(t=>t.prompt),['done58','done59'])
  assert.ok([...watch.cursors.values()].every(c=>!c.session && !c.parts))
  const file = join(day,'0.jsonl')
  appendFileSync(file,inflight.subarray(cut))
  appendFileSync(file,turn('next',2)+turn('last',3))
  const fresh = watch.poll()
  assert.deepEqual(fresh.map(t=>t.prompt),['Read café docs','next','last'])
  assert.ok(fresh.every(t=>!t.skip))
})

test('attach at EOF recovers a long active turn without emitting any historical completions', t => {
  const {dir,day} = fixture(t)
  const file=join(day,'long.jsonl')
  const prompt='Which café serves tea?'
  const active=turn('current',-2,{prompt}).trimEnd().split('\n')
  // Force the opening event across a reverse-scan chunk boundary.
  active[0]=JSON.stringify({...JSON.parse(active[0]),extra:'é'.repeat(140000)})
  const read=JSON.parse(active[3])
  read.payload.item.id='before'
  const filler=JSON.stringify({type:'response_item',payload:{type:'reasoning',text:'x'.repeat(131072)}})+'\n'
  writeFileSync(file,turn('previous',-10)+active.slice(0,3).join('\n')+'\n'+JSON.stringify(read)+'\n'+filler.repeat(66))
  const steps=[]
  const watch=new Watcher(dir,0,now,event=>steps.push(event))
  assert.deepEqual(watch.poll(),[])
  assert.deepEqual(watch.activity(),[])
  read.payload.item.id='after'
  appendFileSync(file,JSON.stringify(read)+'\n')
  assert.deepEqual(watch.poll(),[])
  assert.deepEqual(watch.activity().map(t=>t.prompt),[prompt])
  assert.equal(steps.length,1)
  appendFileSync(file,active.slice(4).join('\n')+'\n')
  const turns=watch.poll()
  assert.deepEqual(turns.map(t=>[t.id,t.prompt]),[[steps[0].turn_id,prompt]])
  assert.deepEqual(watch.poll(),[])
  assert.equal(steps.length,1)
})

test('first append to a large rollout recovers subagent metadata outside the tail window', t => {
  const {dir,day} = fixture(t)
  const file = join(day,'large.jsonl')
  const meta = {type:'session_meta',payload:{source:{subagent:{thread_spawn:{depth:1}}}}}
  writeFileSync(file,JSON.stringify(meta)+'\n')
  const filler = JSON.stringify({type:'response_item',payload:{type:'reasoning',text:'x'.repeat(131072)}})+'\n'
  for (let i=0;i<65;i++) appendFileSync(file,filler)
  appendFileSync(file,turn('history',-1))
  const watch = new Watcher(dir,0,now)
  assert.deepEqual(watch.poll(),[])
  appendFileSync(file,turn('new',1))
  assert.deepEqual(watch.poll().map(t=>[t.prompt,t.skip]),[['new','skipped (context)']])
})

test('no backfill: late appends in an established Desktop thread appear live, then pair in both directions',async t=>{
  const {root,dir,day}=fixture(t)
  const file=join(day,'live.jsonl')
  const event=(type,data={})=>({type:'event_msg',payload:{type,...data}})
  const item=entry=>event('item_completed',{item:entry})
  const raw=(...parts)=>({type:'response_item',payload:{type:'message',role:'user',
    content:parts.map(text=>({type:'input_text',text}))}})
  const send=(...rows)=>appendFileSync(file,rows.map(row=>JSON.stringify({...row,timestamp:new Date(now+40)})).join('\n')+'\n')
  const usage={type:'token_usage_record',payload:{response_id:'a',
    turn_token_usage:{input_tokens:420,cached_input_tokens:200}}}
  const done=event('task_complete',{duration_ms:1111})
  send({type:'session_meta',payload:{model_provider:'openrouter',cwd:root}})
  appendFileSync(file,turn('older',-5))
  const watcher=new Watcher(dir,0,now)
  assert.deepEqual(watcher.poll(),[])
  const abPath=join(root,'ab.jsonl')
  const ledger=new Ledger(abPath),runs=[]
  const monitor=new Monitor(ledger,{fallbackModel:'gpt-6-astra'},undefined,async params=>{
    runs.push(params)
    assert.equal(params.watch,true)
    assert.equal(params.provider,'openrouter')
    assert.equal(params.model,'provider/example-model')
    const vif=params.arm==='vif'
    const f={model:params.fallbackModel,fallback_reason:'provider_unsupported'}
    params.onProgress(f)
    params.onProgress({calls:[{kind:vif?'vif':'shell',op:vif?'locate':'rg'}]})
    assert.equal([...ledger.rows.values()].at(-1)[vif?'vif':'base'].model,'gpt-6-astra')
    return {...f,status:'completed',wall_ms:790,llm_turns:2,input_tokens:230,
      cached_input_tokens:100,uncached_input_tokens:130,shell_calls:1,vif_calls:Number(vif)}
  })
  const ui=await startUI({port:0,monitor,abPath,usagePath:join(root,'usage.jsonl')})
  t.after(async()=>{await ui.close();ledger.close()})
  const state=async()=> (await (await fetch(ui.url+'/api/state')).json()).live
  const poll=()=>{
    for(const row of watcher.poll())monitor.enqueue(row)
    monitor.observe(watcher.activity())
  }
  const prompt='Where is HTTP/2 in CMakeLists.txt?'
  send(event('task_started',{turn_id:'a'}),raw('# AGENTS.md instructions for /project','<environment_context>'),
    {type:'turn_context',payload:{cwd:root,model:'provider/example-model',effort:'high'}},
    raw(prompt),item({type:'UserMessage',message:prompt}),
    item({type:'CommandExecution',command:['/bin/zsh','-lc',"sed -n '1,8p' CMakeLists.txt && cat README.md | head -n 4"]}))
  poll()
  let live=await state()
  assert.equal(live.rows.length,1)
  assert.equal(live.rows[0].status,'observing')
  assert.equal(live.rows[0].preview,prompt)
  assert.equal(monitor.queue.length,0)
  send(usage,done)
  poll()
  assert.equal((await state()).rows[0].status,'pending')
  await monitor.drain()
  live=await state()
  assert.equal(live.rows.length,1)
  assert.equal(live.rows[0].model,'provider/example-model')
  assert.equal(live.rows[0].vif.model,'gpt-6-astra')
  assert.equal(live.rows[0].vif.fallback_reason,'provider_unsupported')
  assert.equal(live.summary.fallbacks,1)
  assert.equal(live.rows[0].status,'done')
  const cmd=item({type:'CommandExecution',command:'vif locate "PDF" | head -4'})
  send(event('task_started',{turn_id:'b'}),raw('Check PDF'),item({type:'UserMessage',message:'Check PDF'}),
    raw('Show the default'),item({type:'UserMessage',message:'Show the default'}),cmd,usage,done)
  poll()
  await monitor.drain()
  assert.deepEqual(runs.map(r=>[r.arm,r.prompt]),[['vif',prompt],['baseline','Check PDF\nShow the default']])
  assert.equal((await state()).summary.pairs,2)
  send(event('task_started',{turn_id:'late'}),raw('Where is PDF?'),cmd)
  poll()
  assert.equal((await state()).summary.pending,1)
  send(item({type:'FileChange'}),usage,done)
  poll()
  assert.equal(monitor.queue.length,0)
  assert.equal((await state()).rows.some(r=>r.status.startsWith('skipped')),false)
  assert.equal((await state()).summary.pending,0)
})

test('watch defaults only read trusted top-level OpenAI model settings',t=>{
  const {root}=fixture(t)
  const config=join(root,'config.toml')
  writeFileSync(config,'model="gpt-6.3-astra"\n[profiles.custom]\nmodel="gpt-6-mini"')
  assert.equal(replayDefault(root),'gpt-6.3-astra')
  writeFileSync(config,'model_provider="openrouter"\nmodel="provider/example-model"')
  assert.equal(replayDefault(root),'gpt-6-astra')
})
