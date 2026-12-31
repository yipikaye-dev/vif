import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Ledger, Monitor, ledgerPath, parseOptions, preview} from './live_ab.mjs'
import {Watcher} from './live_watch.mjs'
import {summarize} from './live_table.mjs'
import {rememberAnswer} from './live_calls.mjs'
import {captureSnapshot,isCloneRoot} from './write_clone.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'viftail-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const sessions = join(dir,'sessions')
  const folder = join(sessions,'2026/12/27')
  mkdirSync(folder,{recursive:true})
  return {sessions,file:join(folder,'rollout-test.jsonl'),log:join(dir,'state/ab.jsonl')}
}

const now = Date.parse('2026-12-27T10:00:00Z')
function rollout(id, delta, extra = []) {
  const msg = (type,extra) => ({type:'event_msg',payload:{type,...extra}})
  return [msg('task_started',{turn_id:id}),
    {type:'turn_context',payload:{cwd:'/repo',model:'gpt-6-astra',effort:'low'}},
    msg('user_message',{message:'Where is the café '+id+'?'}),
    msg('item_completed',{item:{type:'McpToolCall',server:'vif',tool:'code_query'}}),
    ...extra,
    {type:'token_usage_record',payload:{response_id:'1',turn_token_usage:{input_tokens:30,cached_input_tokens:10}}},
    msg('task_complete',{duration_ms:900})].map(row=>JSON.stringify({...row,
      timestamp:new Date(now+delta).toISOString()})).join('\n')+'\n'
}
const metric = arm => ({status:'completed',wall_ms:arm==='vif'?500:1000,llm_turns:2,input_tokens:90,
  cached_input_tokens:30,uncached_input_tokens:60,vif_calls:Number(arm==='vif'),shell_calls:Number(arm==='baseline')})

test('watch starts at EOF, preserves an in-flight turn, split UTF-8 and a final partial line', t => {
  const {file,sessions} = fixture(t)
  const current = Buffer.from(rollout('live',1))
  const cut = current.indexOf('é')+1
  writeFileSync(file,rollout('old',-5000))
  appendFileSync(file,current.subarray(0,cut))
  const w = new Watcher(sessions,0,now)
  assert.deepEqual(w.poll(),[])
  appendFileSync(file,current.subarray(cut,-1))
  assert.deepEqual(w.poll(),[])
  appendFileSync(file,'\n')
  const [turn] = w.poll()
  assert.equal(turn.prompt,'Where is the café live?')
  assert.equal(turn.skip,null)
  assert.deepEqual(w.poll(),[])
  renameSync(file,file+'.old')
  writeFileSync(file,rollout('copied',-1000)+rollout('after',10))
  assert.deepEqual(w.poll().map(t=>t.prompt),['Where is the café after?'])
})

test('backfill chooses newest turns across sessions and a malformed row prevents replay', t => {
  const {file,sessions} = fixture(t)
  writeFileSync(file,rollout('a',-3)+rollout('c',-1))
  writeFileSync(file+'2.jsonl',rollout('b',-2))
  symlinkSync(file,file+'3.jsonl')
  const w = new Watcher(sessions,2,now)
  assert.deepEqual(w.poll().map(t=>t.ts_ms),[now-2,now-1])
  assert.deepEqual(w.poll(),[])
  appendFileSync(file,rollout('d',1).replace('\n','\n{malformed\n')+rollout('e',2))
  assert.deepEqual(w.poll().map(t=>t.skip),['skipped (context)',null])
})

test('watch queues only eligible baselines, persists safe metadata and deduplicates after restart', async t => {
  const {file,sessions,log} = fixture(t)
  const writes = [{type:'event_msg',payload:{type:'item_completed',item:{type:'FileChange'}}}]
  writeFileSync(file,rollout('one',1)+rollout('two',2,writes)+rollout('three',3)+
    rollout('four',4).replace('café','password=example'))
  const turns = new Watcher(sessions,4,now).poll()
  const ledger = new Ledger(log)
  const seen = []
  let busy = false
  const monitor = new Monitor(ledger,{},()=>{},async params => {
    assert(!busy)
    busy = true
    assert.equal(params.arm,'baseline')
    assert.equal(params.effort,'low')
    assert.equal(params.cwd,'/repo')
    assert.equal(params.model,'gpt-6-astra')
    seen.push(params.prompt)
    await new Promise(resolve => setImmediate(resolve))
    busy = false
    return {...metric('baseline'),answer:'never-store',cmd:'never-store'}
  })
  monitor.enqueue(turns[0])
  const running = monitor.drain()
  for (const turn of turns) monitor.enqueue(turn)
  assert.equal(ledger.rows.get(turns[2].id).status,'pending')
  await running
  ledger.close()
  assert.deepEqual(seen,['Where is the café one?','Where is the café three?','Where is the password=example four?'])
  const contents = readFileSync(log,'utf8')
  assert.match(contents,/café one/)
  assert.doesNotMatch(contents,/never-store|\/repo|answer|cmd/)
  assert.match(contents,/password=example/)
  assert.doesNotMatch(contents,/skipped \(write\)/)
  assert.doesNotMatch(contents,/skipped \(private\)/)
  assert.equal(statSync(log).mode & 0o777,0o600)
  appendFileSync(log,'{"id":')
  const again = new Ledger(log)
  assert.equal(again.rows.size,3)
  const next = new Monitor(again,{})
  for (const turn of turns) next.enqueue(turn)
  assert.equal(next.queue.length,0)
  assert.equal(summarize([...again.rows.values()]).pairs,3)
  again.close()
})

test('one-shot alternates order across launches, excludes timeout and unverified comparisons', async t => {
  const {log} = fixture(t)
  const order = []
  for (const [i,status] of ['done','timeout','incomplete','unused','incomplete'].entries()) {
    const ledger = new Ledger(log)
    const monitor = new Monitor(ledger,{},undefined,async ({arm,prompt}) => {
      assert.equal(prompt,'Short question?')
      order.push(arm)
      if (i === 1 && arm === 'vif') return {status:'timeout'}
      if (i === 2 && arm === 'vif') return {...metric(arm),web_calls:1}
      if (i === 3 && arm === 'vif') return {...metric(arm),vif_calls:0}
      if (i === 4 && arm === 'baseline') return {...metric(arm),shell_calls:0}
      return metric(arm)
    })
    const row = monitor.enqueue({id:String(i).repeat(32),ts_ms:now,prompt:'Short question?'})
    await monitor.drain()
    assert.equal(row.status,status)
    assert.equal(summarize([...ledger.rows.values()]).pairs,1)
    ledger.close()
  }
  assert.deepEqual(order,['baseline','vif','vif','baseline','baseline','vif','vif','baseline','baseline','vif'])
})

test('watch auto-detects CLI and mixed turns, replays only baselines and excludes contaminated pairs', async t => {
  const {file,sessions,log} = fixture(t)
  const message = {type:'event_msg',payload:{type:'item_completed',
    item:{type:'commandExecution',command:'vif locate "private argument"',exitCode:0}}}
  const one = rollout('cli',1,[message]).split('\n').filter(l=>!l.includes('McpToolCall')).join('\n')
  writeFileSync(file,one+rollout('both',2,[message]))
  const turns = new Watcher(sessions,2,now).poll()
  assert.deepEqual(turns.map(t=>t.transport),['cli','mixed'])
  const ledger = new Ledger(log)
  const monitor = new Monitor(ledger,{},undefined,async ({arm,transport})=>{
    assert.equal(arm,'baseline')
    return {...metric(arm),vif_calls:Number(transport==='mixed')}
  })
  const rows = turns.map(turn=>monitor.enqueue(turn))
  await monitor.drain()
  ledger.close()
  assert.deepEqual(rows.map(r=>r.status),['done','incomplete'])
  assert.deepEqual(rows.map(r=>r.vif.vif_calls),[1,2])
  assert.equal(summarize(rows).pairs,1)
  assert.doesNotMatch(readFileSync(log,'utf8'),/private argument/)
})

test('stock reads queue only vif, progress stays redacted and summaries fit native stats', async t=>{
  const {log} = fixture(t)
  const ledger = new Ledger(log)
  const calls = kind=>Array.from({length:64},()=>({kind,op:kind==='shell'?'rg':'locate',
    ms:4.125,bytes:1024,ok:true,command:'do-not-log'}))
  const base=rememberAnswer({...metric('baseline'),calls:calls('shell')},'never-store-answer')
  ledger.rows.set('a'.repeat(32),{mode:'watch',status:'skipped (no vif)'})
  let seen=0
  const monitor = new Monitor(ledger,{},undefined,async ({arm,transport,offline,onProgress})=>{
    seen++
    assert.equal(arm,'vif')
    assert.equal(transport,'cli')
    assert.equal(offline,true)
    onProgress({calls:calls('vif')})
    assert.equal(row.active,'vif')
    assert.equal(row.vif.calls[0].op,'locate')
    assert.equal(row.vif.calls[0].command,undefined)
    assert.equal(row.base.wall_ms,1000)
    return rememberAnswer({...metric('vif'),calls:calls('vif')},'never-store-answer')
  })
  const row = monitor.enqueue({id:'a'.repeat(32),ts_ms:now,prompt:'Where is the option?',
    cwd:'/home/example/repo',base})
  await monitor.drain()
  ledger.close()
  assert.equal(monitor.enqueue({id:row.id,base}),undefined)
  const line=readFileSync(log,'utf8')
  assert.equal(seen,1)
  assert.ok(Buffer.byteLength(line)<=4096)
  assert.doesNotMatch(line,/do-not-log|never-store|\/home|running|active/)
  const pair=JSON.parse(line)
  assert.equal(pair.observed,'base')
  assert.equal(pair.answer_match,true)
  assert.equal(pair.cwd_name,'repo')
  for(const arm of [pair.base,pair.vif]){
    assert.ok(arm.calls.length>0)
    assert.equal(arm.calls.length+arm.calls_omitted,64)
  }
  assert.equal(summarize([pair]).speedup,2)
})

test('web observations never pay for a network-disabled model replay',async t=>{
  const {log}=fixture(t)
  const ledger=new Ledger(log)
  const seen=[]
  const m=new Monitor(ledger,{},undefined,async ({arm})=>{seen.push(arm);return metric(arm)})
  const q={prompt:'Read the docs',ts_ms:now}
  const a=m.enqueue({...q,id:'a'.repeat(32),base:{...metric('baseline'),web_calls:1}})
  const b=m.enqueue({...q,id:'b'.repeat(32),vif:{...metric('vif'),web_calls:1}})
  await m.drain()
  ledger.close()
  assert.deepEqual(seen,[])
  assert.deepEqual([a,b],[undefined,undefined])
  assert.equal(ledger.rows.size,0)
})

function replayFixture(t) {
  const {log,sessions}=fixture(t)
  const cwd=join(sessions,'project')
  mkdirSync(cwd)
  const ledger=new Ledger(log)
  t.after(()=>ledger.close())
  const turn={id:'b'.repeat(32),ts_ms:now,prompt:'Where is ZebraQuill in the source? '+'description '.repeat(10)+'privateTail',cwd,
    model:'gpt-6-astra',effort:'medium',transport:'mcp'}
  return {log,ledger,turn}
}

test('a watched rerun is a fresh cold pair in the same FIFO and supersedes one ledger ID',async t=>{
  const {log,ledger,turn}=replayFixture(t)
  const calls=[]
  const monitor=new Monitor(ledger,{fallbackModel:'gpt-6-astra'},undefined,async p=>{
    calls.push(p)
    await new Promise(resolve=>setImmediate(resolve))
    return {...metric(p.arm),wall_ms:42}
  })
  const old=monitor.enqueue({...turn,vif:metric('vif'),transport:'mixed',provider:'openrouter'})
  assert.equal(monitor.rerun(turn.id),undefined)
  await monitor.drain()
  assert.equal(old.observed,'vif')
  assert.equal(monitor.canRerun(turn.id),true)
  assert.equal(monitor.canReplace(turn.id),false)
  assert.equal(monitor.rerun(turn.id,{cwd:turn.cwd,prompt:turn.prompt}),undefined)
  monitor.enqueue({...turn,id:'a'.repeat(32),prompt:'List files'})
  const before=Date.now()
  const row=monitor.rerun(turn.id)
  assert.equal(row.mode,'prompt')
  assert.equal(row.transport,'cli')
  assert.equal(row.ts_ms,turn.ts_ms)
  assert.ok(row.rerun_ms>=before)
  assert.equal(row.status,'pending')
  assert.equal(row.vif,undefined)
  assert.equal(monitor.rerun(turn.id),undefined)
  assert.equal(ledger.rows.size,2)
  const running=monitor.drain()
  assert.equal(monitor.canReplace(turn.id),false)
  await running
  assert.deepEqual(calls.map(p=>p.prompt),[turn.prompt,'List files','List files',turn.prompt,turn.prompt])
  assert.deepEqual(calls.slice(-2).map(p=>p.arm),['vif','baseline'])
  assert.ok(calls.slice(-2).every(p=>p.watch && p.provider!=='openai' && p.offline && p.transport==='cli' &&
    p.effort===turn.effort && p.cwd===turn.cwd && p.model===turn.model))
  assert.equal(old.vif.wall_ms,500)
  assert.equal(row.vif.wall_ms,42)
  assert.equal(row.status,'done')
  assert.equal(monitor.canRerun(turn.id),true)
  assert.doesNotMatch(readFileSync(log,'utf8'),/privateTail|viftail-|openrouter/)
  const again=new Ledger(log)
  t.after(()=>again.close())
  assert.equal(again.rows.size,2)
  assert.equal(summarize([...again.rows.values()]).pairs,2)
  assert.equal(again.rows.get(turn.id).rerun_ms,row.rerun_ms)
})

test('after restart only a complete matching user replacement can start a pair',async t=>{
  const {ledger,turn}=replayFixture(t)
  const original=new Monitor(ledger,{},undefined,async p=>metric(p.arm))
  const label=original.enqueue(turn).preview
  await original.drain()
  const seen=[]
  const monitor=new Monitor(ledger,{},undefined,async p=>{seen.push(p);return metric(p.arm)})
  const {id,cwd,prompt}=turn
  assert.equal(monitor.canRerun(id),false)
  assert.equal(monitor.canReplace(id),true)
  for (const input of [undefined,null,{cwd},{prompt},{prompt:'...',cwd},{prompt:label,cwd},
    {cwd,prompt:'Read the docs'},{cwd,prompt:'API_KEY=redacted'},{cwd:join(cwd,'other'),prompt},
    {cwd,prompt,write:true},{cwd,prompt,model:'other'},{cwd,prompt,transport:'cli'}])
    assert.equal(monitor.rerun(id,input),undefined)
  assert.equal(monitor.queue.length,0)
  const replacement=monitor.rerun(id,{cwd,prompt})
  assert.equal(replacement.replacement,true)
  assert.equal(monitor.canReplace(id),false)
  const running=monitor.drain()
  assert.equal(replacement.status,'replaying')
  assert.equal(monitor.rerun(id,{cwd,prompt}),undefined)
  await running
  assert.ok(seen.every(p=>p.prompt===prompt && p.cwd===cwd && p.offline && !p.writeRoot &&
    p.transport==='mcp' && p.model===turn.model && p.effort===turn.effort))
  assert.equal(seen.length,2)
  assert.equal(monitor.canRerun(id),true)
  assert.equal(monitor.rerun(id).replacement,true)
  await monitor.drain()
  assert.equal(seen.length,4)
})

test('write reruns consume fresh isolated current copies and never reuse a saved snapshot',async t=>{
  const {ledger,turn}=replayFixture(t)
  const file=join(turn.cwd,'Makefile')
  writeFileSync(file,'original')
  const snapshot=await captureSnapshot(turn.cwd)
  const seen=[]
  const monitor=new Monitor(ledger,{},undefined,async p=>{
    const path=join(p.cwd,'Makefile')
    seen.push([p.arm,p.writeRoot,isCloneRoot(p.writeRoot),readFileSync(path,'utf8')])
    writeFileSync(path,'only in clone')
    return metric(p.arm)
  })
  const row=monitor.enqueue({...turn,prompt:'Fix the build',write:true,observed:'base',snapshot})
  await monitor.drain()
  assert.equal(row.snapshot,'turn_start')
  writeFileSync(file,'current')
  const next=monitor.rerun(turn.id)
  assert.equal(next.write,true)
  assert.equal(next.mode,'prompt')
  assert.equal(next.snapshot,'current')
  await monitor.drain()
  assert.equal(next.status,'done')
  assert.deepEqual(seen.map(item=>item[3]),['original','original','current','current'])
  assert.ok(seen.every(item=>item[2] && item[1]!==turn.cwd))
  assert.equal(new Set(seen.map(item=>item[1])).size,4)
  assert.equal(readFileSync(file,'utf8'),'current')
})

test('cache eviction, blocked rows and shutdown cannot replay a preview or bypass write restrictions',async t=>{
  const {ledger,turn}=replayFixture(t)
  const controller=new AbortController()
  const monitor=new Monitor(ledger,{signal:controller.signal},undefined,async p=>metric(p.arm))
  const ids=Array.from({length:65},(_,i)=>i.toString(16).padStart(32,'0'))
  for (const id of ids) monitor.enqueue({...turn,id})
  await monitor.drain()
  assert.equal(monitor.canRerun(ids[0]),false)
  assert.equal(monitor.rerun(ids[0]),undefined)
  assert.equal(monitor.canReplace(ids[0]),true)
  assert.equal(ids.filter(id=>monitor.canRerun(id)).length,64)
  const previous=ledger.rows.get(ids[0])
  const external='git push origin main'
  for (const patch of [{mode:'step'},{status:'pending'},{status:'observing'},{status:'skipped (write)'},
    {status:'skipped (context)'},{preview:'[private]'},{base:{status:'sandbox_mismatch'}},{model:'other'},
    {write:true,transport:'cli',preview:preview(external)}]) {
    ledger.rows.set(previous.id,{...previous,...patch})
    assert.equal(monitor.rerun(previous.id,{cwd:turn.cwd,prompt:patch.write?external:turn.prompt}),undefined)
  }
  controller.abort()
  assert.equal(monitor.canRerun(ids[1]),false)
  assert.equal(monitor.canReplace(ids[1]),false)
  assert.equal(monitor.queue.length,0)
})

test('an unsuccessful rerun ledger append restores the original row',async t=>{
  const {ledger,turn,log}=replayFixture(t)
  const monitor=new Monitor(ledger,{},undefined,async p=>metric(p.arm))
  const old=monitor.enqueue(turn)
  await monitor.drain()
  const saved=readFileSync(log,'utf8')
  monitor.rerun(turn.id)
  ledger.append=()=>{throw Error('disk unavailable')}
  await assert.rejects(monitor.drain(),/disk unavailable/)
  assert.equal(ledger.rows.get(turn.id),old)
  assert.equal(readFileSync(log,'utf8'),saved)
  assert.equal(monitor.canRerun(turn.id),true)
})

test('clear skipped stores a private recovery copy and preserves raw history, successes and steps',t=>{
  const {log}=fixture(t)
  const dir=join(log,'..')
  mkdirSync(dir)
  const done={id:'a'.repeat(32),mode:'watch',status:'done',base:metric('baseline'),vif:metric('vif')}
  const skip={id:'b'.repeat(32),status:'skipped (write)',preview:'[private]'}
  const restored={...done,id:'c'.repeat(32),rerun_ms:now}
  const encode=(...rows)=>Buffer.from(rows.map(r=>JSON.stringify(r)).join('\r\n')+'\r\n')
  const history=encode(done,{...skip,id:restored.id},{...done,id:restored.id},restored)
  const other=Buffer.concat([Buffer.from([0xff,0x00,10]),Buffer.from('{broken\n'),
    encode({id:'d'.repeat(32),status:'unused',mode:'step'},{id:'e'.repeat(32),status:'unknown'})])
  const partial=Buffer.from('{"unfinished":')
  const original=Buffer.concat([history,encode(skip,{...skip,status:'skipped (private)'}),
    other,encode({...restored,status:'unused'},{...restored,status:'error'}),partial])
  writeFileSync(log,original,{mode:0o600})
  const ledger=new Ledger(log)
  t.after(()=>ledger.close())
  const monitor=new Monitor(ledger,{})
  assert.equal(monitor.clearableCount(),2)
  assert.throws(()=>monitor.clearSkipped(3),{code:'STALE'})
  assert.deepEqual(readFileSync(log),original)
  assert.deepEqual(readdirSync(dir),['ab.jsonl'])
  assert.equal(monitor.clearSkipped(2),2)
  assert.equal(monitor.clearableCount(),0)
  assert.equal(monitor.clearSkipped(0),0)
  assert.deepEqual(readFileSync(log),Buffer.concat([history,other,partial]))
  assert.equal(statSync(log).mode & 0o777,0o600)
  const files=readdirSync(dir)
  assert.equal(files.length,2)
  const backup=join(dir,files.find(name=>name.endsWith('.bak')))
  assert.equal(statSync(backup).mode & 0o777,0o600)
  assert.deepEqual(readFileSync(backup),original)
  const next={id:'f'.repeat(32),status:'pending'}
  ledger.append(next)
  assert.deepEqual(readFileSync(log),Buffer.concat([history,other,partial,Buffer.from('\n'+JSON.stringify(next)+'\n')]))
  const again=new Ledger(log)
  t.after(()=>again.close())
  for (const state of [ledger,again]) {
    assert.equal(state.rows.has(skip.id),false)
    assert.deepEqual(state.rows.get(restored.id),restored)
    assert.equal(summarize([...state.rows.values()]).pairs,2)
  }
})

test('clearing final unscored turns leaves queued and running comparisons intact and appendable',async t=>{
  const {ledger,turn,log}=replayFixture(t)
  const monitor=new Monitor(ledger,{},undefined,async ({arm})=>metric(arm))
  const first=monitor.enqueue(turn)
  await monitor.drain()
  const id='a'.repeat(32)
  ledger.append({id,status:'unused'})
  const rerun=monitor.rerun(first.id)
  const pending=monitor.enqueue({...turn,id:'c'.repeat(32)})
  const running=monitor.drain()
  assert.equal(rerun.status,'replaying')
  assert.equal(pending.status,'pending')
  const states=['incomplete','timeout','failed','error','cancelled','skipped (no vif)']
  for (const [i,status] of states.entries()) ledger.append({id:String(i).repeat(32),status})
  assert.equal(monitor.clearSkipped(states.length+1),states.length+1)
  assert.equal(ledger.rows.get(first.id),rerun)
  assert.equal(ledger.rows.get(pending.id),pending)
  await running
  const again=new Ledger(log)
  t.after(()=>again.close())
  assert.equal(summarize([...again.rows.values()]).pairs,2)
  assert.equal(again.rows.get(first.id).rerun_ms,rerun.rerun_ms)
  assert.equal(again.rows.size,2)
})

test('a second writer cannot lose a completed pair or append to a replaced descriptor',t=>{
  const {ledger,log}=replayFixture(t)
  const monitor=new Monitor(ledger,{})
  const skip={id:'a'.repeat(32),status:'skipped (write)'}
  ledger.append(skip)
  const other=new Ledger(log)
  t.after(()=>other.close())
  other.append({...skip,status:'timeout'})
  assert.throws(()=>monitor.clearSkipped(1),{code:'STALE'})
  assert.equal(ledger.rows.get(skip.id).status,'timeout')
  assert.equal(monitor.clearableCount(),1)
  const done={...skip,status:'done',base:metric('baseline'),vif:metric('vif')}
  other.append(done)
  const before=readFileSync(log)
  assert.throws(()=>monitor.clearSkipped(1),{code:'STALE'})
  assert.deepEqual(readFileSync(log),before)
  assert.equal(monitor.clearableCount(),0)
  ledger.append({...skip,status:'error'})
  assert.equal(monitor.clearSkipped(1),1)
  other.append({...done,id:'d'.repeat(32)})
  ledger.append({...done,id:'e'.repeat(32)})
  const again=new Ledger(log)
  t.after(()=>again.close())
  assert.equal(summarize([...again.rows.values()]).pairs,3)
  assert.deepEqual(again.rows.get(skip.id),done)
})

test('a rotated or symlinked ledger refuses cleanup and leaves both files untouched',t=>{
  const {ledger,log}=replayFixture(t)
  ledger.append({id:'a'.repeat(32),status:'skipped (private)'})
  const original=readFileSync(log)
  const monitor=new Monitor(ledger,{})
  renameSync(log,log+'.original')
  symlinkSync(log+'.original',log)
  assert.throws(()=>monitor.clearSkipped(1),{code:'STALE'})
  assert.equal(monitor.clearableCount(),1)
  assert.deepEqual(readFileSync(log+'.original'),original)
  assert.throws(()=>ledger.append({id:'b'.repeat(32),status:'timeout'}))
  assert.deepEqual(readFileSync(log),original)
})

test('A/B ledger defaults to the usage directory and honors VIF_AB_LOG first', t => {
  const {log, sessions} = fixture(t)
  const env = {HOME:sessions, VIF_AB_LOG:'', VIF_LOG:''}
  assert.equal(ledgerPath(env),join(sessions,'.local/state/vif/ab.jsonl'))
  env.VIF_LOG = 'custom/usage-events.jsonl'
  assert.equal(ledgerPath(env),join(process.cwd(), 'custom/ab.jsonl'))
  env.VIF_AB_LOG = log
  const ledger = new Ledger(ledgerPath(env))
  ledger.append({id:'a'.repeat(32),status:'timeout'})
  ledger.close()
  assert.equal(JSON.parse(readFileSync(log,'utf8')).status,'timeout')
})

test('private storage refuses symlinks and non-private files', t => {
  const {log,file} = fixture(t)
  writeFileSync(file,'unchanged')
  chmodSync(file,0o644)
  assert.throws(()=>new Ledger(file))
  mkdirSync(join(log,'..'))
  symlinkSync(file,log)
  assert.throws(()=>new Ledger(log))
  assert.equal(readFileSync(file,'utf8'),'unchanged')
})

test('colors follow stdout and NO_COLOR unless explicitly selected in either mode', () => {
  for (const args of [['--watch'], ['--prompt','x']]) {
    assert.equal(parseOptions(args,false,{}).color,false)
    assert.equal(parseOptions(args,true,{}).color,true)
    assert.equal(parseOptions(args,true,{NO_COLOR:'1'}).color,false)
    assert.equal(parseOptions(args,true,{NO_COLOR:''}).color,false)
    assert.equal(parseOptions([...args,'--color','--no-color'],true,{}).color,false)
    assert.equal(parseOptions([...args,'--no-color','--color'],false,{NO_COLOR:'1'}).color,true)
  }
  assert.equal(parseOptions(['--prompt=--color'],false,{}).color,false)
})

test('local prompt text remains literal and structural validation still rejects missing or malformed input',t=>{
  const {ledger,turn}=replayFixture(t)
  const monitor=new Monitor(ledger,{},undefined,()=>assert.fail('unexpected model call'))
  const sample='Check '+['ghp','example_only'].join('_')+' in this code'
  const example=monitor.enqueue({...turn,prompt:sample})
  assert.equal(example.preview,sample)
  assert.equal(example.status,'pending')
  assert.equal(monitor.queue.length,1)
  for(const [i,prompt] of [undefined,'','   ','x'.repeat(65537),'\x1b[2J'].entries()){
    const row=monitor.enqueue({...turn,id:String(i).repeat(32),prompt})
    assert.equal(row.status,'skipped (context)')
    assert.equal(row.reason,'missing_prompt')
  }
  const prompt='@dev check tokens for abcdef0123456789abcdef0123456789 in /home/dev/projects/www'
  const normal=monitor.enqueue({...turn,id:'a'.repeat(32),prompt})
  assert.equal(normal.status,'pending')
  assert.equal(normal.preview,prompt)
  assert.equal(monitor.queue.length,2)
})

test('preview preserves everyday terms and CLI options never implicitly enable backfill', () => {
  assert.equal(preview('Where is XGH7a11? https://private.example.net test'), 'Where is XGH7a11? https://private.example.net test')
  assert.equal(preview('Test API_KEY=example'), 'Test API_KEY=example')
  assert.equal(preview('Please check sk-example00'), 'Please check sk-example00')
  assert.equal(parseOptions(['--watch']).backfill,0)
  assert.equal(parseOptions(['--watch'],false,{}).stepTransport,'vif1')
  assert.equal(parseOptions(['--watch'],false,{VIF_STEP_TRANSPORT:'cli'}).stepTransport,'cli')
  assert.equal(parseOptions(['--watch','--step-transport','vif1'],false,{VIF_STEP_TRANSPORT:'cli'}).stepTransport,'vif1')
  assert.equal(parseOptions(['--watch','--ui','--step-transport=cli']).stepTransport,'cli')
  assert.throws(()=>parseOptions(['--watch','--step-transport','mcp']))
  assert.throws(()=>parseOptions(['--watch'],false,{VIF_STEP_TRANSPORT:'other'}))
  assert.throws(()=>parseOptions(['--ui','--step-transport','cli']))
  assert.throws(()=>parseOptions(['--prompt','x','--step-transport','cli']))
  assert.equal(parseOptions(['--watch','--backfill','3']).backfill,3)
  assert.equal(parseOptions(['--prompt',' x ']).prompt,' x ')
  assert.equal(parseOptions(['--prompt','x']).transport,'mcp')
  assert.equal(parseOptions(['--mode','cli','--prompt','x']).transport,'cli')
  assert.equal(parseOptions(['--mode','mcp','--prompt','x']).transport,'mcp')
  assert.throws(()=>parseOptions(['--watch','--mode','cli']))
  assert.throws(()=>parseOptions(['--prompt','x','--mode','unknown']))
  for (const args of [[],['--backfill','1'],['--watch','--backfill','-1'],['--watch','--model','gpt-6'],
    ['--watch','--prompt','x'],['--prompt',''],['--prompt','x','--backfill','2']]) assert.throws(()=>parseOptions(args))
})
