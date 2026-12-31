import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {Monitor,Ledger} from './live_ab.mjs'
import {Steps} from './live_steps.mjs'
import {retimeSteps} from './retime_steps.mjs'
import {runStep,validateStepInputs} from './step_run.mjs'
import {Watcher} from './live_watch.mjs'
import {stepPath,stepRow,safeCommand} from './step_data.mjs'
import {createState} from './ui_data.mjs'
import {startUI} from './ui.mjs'

function project(t,run,stepTransport) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'vif-stream-'))
  const dir=join(root,'sessions'), cwd=join(root,'repo 2'), file=join(dir,'rollout.jsonl')
  const abPath=join(root,'ab.jsonl'),usagePath=join(root,'usage.jsonl')
  mkdirSync(dir); mkdirSync(cwd)
  writeFileSync(join(cwd,'README.md'),'hello\nworld\n')
  const ledger=new Ledger(abPath)
  const monitor=new Monitor(ledger,{binary:resolve(process.env.VIF_BIN||'build/vif'),auth:join(root,'auth.json'),stepTransport},
    undefined,()=>assert.fail('Mixed turn sent to the model'))
  const steps=monitor.steps=new Steps(new Ledger(stepPath(abPath)),monitor.options,run)
  t.after(async()=>{
    await steps.close()
    steps.ledger.close()
    ledger.close()
    rmSync(root,{recursive:true,force:true})
  })
  return {root,dir,cwd,file,abPath,usagePath,monitor,steps}
}
const ts_ms=Date.now()
const event=(cwd,command,n=1)=>({id:n.toString(16).padStart(32,'0'),cwd,command,ts_ms,ok:true,ms:2,bytes:6})
const line=(payload,type='event_msg')=>JSON.stringify({timestamp:new Date(ts_ms).toISOString(),type,payload})+'\n'
const item=i=>line({type:'item_completed',item:i})
const read=(id,command,output='hello\n')=>item({id,type:'CommandExecution',command,aggregated_output:output,
  exit_code:0,duration:{secs:0,nanos:12345678}})

test('live reads record their actual transport, keep ordering and rerun with the current transport',async t=>{
  const {cwd,steps,abPath,usagePath}=project(t)
  const spawned=project(t,undefined,'cli')
  for (const [n,command] of ['sed -n 1,2p README.md','head -1 README.md','cat README.md',
    'vif read README.md:1','grep -n hello README.md'].entries()) {
    const pending=steps.accept(event(cwd,command,n+1))
    assert.ok(pending && pending.transport===undefined)
    assert.ok(spawned.steps.accept(event(spawned.cwd,command,n+1)))
  }
  await Promise.all([steps.idle,spawned.steps.idle])
  const rows=[...steps.ledger.rows.values()]
  assert.deepEqual(rows.map(r=>r.first_arm),['vif','base','vif','base','vif'])
  assert.deepEqual(rows.map(r=>r.vif.bytes),[12,6,12,6,8])
  assert.ok(rows.every(r=>r.status==='done' && r.transport==='vif1' && r.vif.bytes===r.base.bytes))
  assert.ok(createState({abPath,usagePath})().steps.rows.every(r=>r.transport==='vif1'))
  assert.ok([...spawned.steps.ledger.rows.values()].every(r=>r.status==='done' && r.transport==='cli'))
  assert.ok(steps.rerun(rows[3].id))
  await steps.idle
  const rerun=steps.ledger.rows.get(rows[3].id)
  assert.equal(rerun.transport,'vif1')
  assert.equal(rerun.vif.bytes,6)
  assert.equal(rerun.first_arm,'base')
})

test('piped Vif reads retain the shell head on both arms and use the CLI',async t=>{
  const {cwd,steps}=project(t)
  for (const [i,file] of ['README.md','README.md:1-2'].entries())
    assert.ok(steps.accept(event(cwd,'vif read '+file+' | head -n 1',i+1)))
  await steps.idle
  for (const row of steps.ledger.rows.values()) {
    assert.equal(row.status,'done')
    assert.equal(row.transport,'cli')
    assert.match(row.base.command,/\| head -n 1$/)
    assert.equal(row.base.bytes,6)
    assert.equal(row.vif.bytes,row.base.bytes)
  }
})

test('project-local blob and JSON stats replays run over VIF1 with real stock controls',async t=>{
  const {cwd,steps}=project(t)
  const text='project\né\nend\n'
  const file='data/'+createHash('sha256').update(text).digest('hex').slice(0,16)+'.txt'
  mkdirSync(join(cwd,'data'))
  writeFileSync(join(cwd,file),text,{mode:0o600})
  const line=JSON.stringify({tool:'code_query',op:'read',elapsed_us:80,ts_ms:10,ok:true,input_bytes:9,output_bytes:9})
  writeFileSync(join(cwd,'usage.jsonl'),(line+'\n').repeat(3))
  const commands=['blob '+file,'blob '+file+' --head 1','blob '+file+' --lines 2-3',
    'blob '+file+':2-3','stats usage.jsonl --json','stats --json usage.jsonl --by-cmd']
  for (const [i,cmd] of commands.entries()) assert.ok(steps.accept(event(cwd,'vif '+cmd,i+1)),cmd)
  await steps.idle
  const rows=[...steps.ledger.rows.values()]
  assert.equal(rows.length,commands.length)
  for (const r of rows) {
    assert.equal(r.status,'done',JSON.stringify(r))
    assert.equal(r.transport,'vif1')
    if (r.vif.command.startsWith('vif blob')) assert.equal(r.vif.bytes,r.base.bytes)
    else {
      assert.match(r.note,/Approximate.*awk/)
      assert.equal(r.base.bytes,Buffer.byteLength('3 code_query:read\n'))
      assert.ok(r.vif.bytes>r.base.bytes)
    }
  }
  symlinkSync('usage.jsonl',join(cwd,'link.jsonl'))
  const bad=steps.accept(event(cwd,'vif stats link.jsonl --json',20))
  await steps.idle
  assert.equal(steps.ledger.rows.get(bad.id).status,'error')
})

test('local read comparisons use full ranges, suppress headers and retain observed budgets',async t=>{
  const {cwd,steps,abPath,usagePath}=project(t)
  const body='123456789\n'.repeat(2000)
  for (const name of ['a','b']) writeFileSync(join(cwd,name),body)
  const commands=['vif read a b','vif read a:1-1000 b:251-1200 --max-tokens 3800','cat a b','cat a b a b a b a']
  for (const [i,cmd] of commands.entries()) assert.ok(steps.accept(event(cwd,cmd,i+1)))
  await steps.idle
  const rows=[...steps.ledger.rows.values()]
  assert.equal(rows.length,4)
  for (const [i,bytes] of [40000,19500,40000].entries()) {
    const row=rows[i]
    assert.equal(row.status,'done')
    assert.equal(row.base.bytes,bytes)
    assert.equal(row.vif.bytes,bytes)
    assert.equal(row.vif.paired_limits,true)
    assert.equal(row[row.observed].command,commands[i])
  }
  assert.equal(rows[1].vif.recorded_bytes,6)
  assert.equal(rows[3].status,'incomplete')
  assert.equal(rows[3].vif.error,'output_limit')
  const state=createState({abPath,usagePath})()
  assert.equal(state.steps.summary.pairs,3)
  assert.equal(stepRow({...rows[3],status:'error'}).status,'incomplete')
  assert.equal(stepRow({...rows[3],status:'error',base:{...rows[3].base,ok:false,error:'failed'}}).status,'error')
})

test('paired search can exceed 100 hits but a safety ceiling is never a user match limit',async t=>{
  const {cwd,steps}=project(t)
  writeFileSync(join(cwd,'many'),'marker\n'.repeat(300))
  writeFileSync(join(cwd,'huge'),'x\n'.repeat(10001))
  for (const [i,cmd] of ['grep -n marker many','grep -n marker many | head -15','grep -n x huge'].entries())
    assert.ok(steps.accept(event(cwd,cmd,i+1)))
  await steps.idle
  const [unbounded,limited,capped]=steps.ledger.rows.values()
  assert.equal(unbounded.status,'done')
  assert.equal(unbounded.vif.bytes,unbounded.base.bytes)
  assert.equal(limited.status,'done')
  assert.equal(limited.vif.bytes,limited.base.bytes+Buffer.byteLength('[truncated]\n'))
  assert.equal(capped.status,'incomplete')
  assert.equal(capped.vif.error,'output_limit')
})

test('mixed turns wait for their own queued steps and context-only turns leave no ledger row',async t=>{
  const {cwd,dir,file,abPath,monitor,steps}=project(t)
  const watcher=new Watcher(dir,0,ts_ms,e=>steps.accept(e))
  writeFileSync(file,line({cwd},'session_meta'))
  watcher.poll()
  const turn=(id,call)=>line({type:'task_started',turn_id:id})+
    line({cwd,model:'gpt-6-astra',effort:'low'},'turn_context')+
    line({type:'user_message',message:'Check '+id})+call+
    item({id:id+'-other',type:'mcpToolCall',server:'other',tool:'send_message_to_thread'})+
    line({type:'task_complete',duration_ms:500})
  appendFileSync(file,turn('first',read('one',['cat','README.md']))+turn('meta','')+
    turn('second',read('two',['head','-n','1','README.md'])))
  for (const completed of watcher.poll()) monitor.enqueue(completed)
  assert.equal(monitor.queue.length,0)
  assert.equal(steps.pending.size,2)
  await steps.idle
  const rows=readFileSync(abPath,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(rows.map(r=>[r.mode,r.status,r.preview,r.step_count,r.base.bytes,r.vif.bytes]),[
    ['rollup','done','Check first',1,12,12],
    ['rollup','done','Check second',1,6,6],
  ])
  for (const r of rows) assert.equal(steps.ledger.rows.get(r.step_ids[0]).turn_id,r.id)
})

test('a promptless subagent uses its own first captured target live and in the saved summary',async t=>{
  const {cwd,dir,file,abPath,monitor,steps}=project(t)
  const watcher=new Watcher(dir,0,ts_ms,e=>steps.accept(e))
  writeFileSync(file,line({cwd,source:'subagent'},'session_meta')+
    line({type:'task_started',turn_id:'previous'})+
    line({type:'user_message',message:'Do not reuse this prompt'})+
    read('old',['cat','README.md'])+line({type:'task_complete'})+
    line({type:'task_started',turn_id:'agent'})+
    line({type:'message',role:'user',content:[{type:'input_text',text:'# AGENTS.md instructions'}]},'response_item'))
  assert.deepEqual(watcher.poll(),[])
  writeFileSync(join(cwd,'second.txt'),'test\n')
  appendFileSync(file,read('a',['head','-n','1','README.md'])+read('b',['cat','second.txt']))
  assert.deepEqual(watcher.poll(),[])
  monitor.observe(watcher.activity())
  assert.equal(monitor.observing[0].preview,'repo 2 · README.md +1')
  await Promise.resolve()
  assert.equal(steps.pending.values().next().value.status,'replaying')
  monitor.observe(watcher.activity())
  assert.equal(monitor.observing[0].preview,'repo 2 · README.md +1')
  appendFileSync(file,line({type:'task_complete'}))
  const [turn]=watcher.poll()
  assert.equal(turn.prompt,undefined)
  monitor.enqueue(turn)
  await steps.idle
  assert.equal(monitor.queue.length,0)
  assert.equal(steps.ledger.rows.size,2)
  const row=JSON.parse(readFileSync(abPath,'utf8'))
  assert.equal(row.mode,'rollup')
  assert.equal(row.preview,'repo 2 · README.md +1')
})

test('watch → real read replay → HTTP state before turn completion, even after a write, with no backfill',async t=>{
  const files=project(t)
  const {root,dir,cwd,file,steps,monitor,abPath}=files
  const ui=await startUI({...files,port:0})
  t.after(()=>ui.close())
  const get=async()=> (await fetch(ui.url+'/api/state')).json()
  writeFileSync(file,line({cwd},'session_meta')+line({type:'task_started',turn_id:'mixed'})+
    line({cwd,model:'gpt-6-astra',effort:'low'},'turn_context')+
    line({type:'user_message',message:'Please check the code'})+read('old',['cat','README.md']))
  const watcher=new Watcher(dir,0,ts_ms,e=>steps.accept(e))
  assert.deepEqual(watcher.poll(),[])
  const original=['/bin/zsh','-lc','head -n 1 README.md']
  const desktop=item({id:'new',type:'CommandExecution',command:original,cwd:pathToFileURL(cwd).href,
    exit_code:0,duration:{secs:0,nanos:12345678},aggregated_output:'hello\n'})
  appendFileSync(file,item({type:'FileChange'})+desktop+desktop)
  assert.deepEqual(watcher.poll(),[])
  assert.equal(steps.pending.size,1)
  await steps.idle
  const first=await get()
  assert.equal(first.live.summary.pairs,0)
  assert.equal(first.steps.summary.pairs,1)
  const r=first.steps.rows[0]
  assert.equal(r.base.command,'head -n 1 README.md')
  assert.equal(r.base.recorded_ms,12.345678)
  assert.equal(r.base.recorded_bytes,6)
  assert.ok(r.local && r.base.ms>0)
  assert.equal(r.base.bytes,6)
  assert.equal(r.vif.command,'vif read README.md:1')
  assert.ok(r.vif.ms>0 && r.vif.bytes===6 && r.vif.ok)
  assert.equal(r.status,'done')
  appendFileSync(file,read('build',['cmake','--build','.'])+
    item({type:'McpToolCall',id:'next',server:'vif',tool:'code_query',status:'completed',
      arguments:{op:'read',ranges:[{path:'README.md',start:1,end:1}]},
      duration:{secs:0,nanos:8000000},result:{content:[{type:'text',text:'ééé'}]}}))
  assert.deepEqual(watcher.poll(),[])
  await steps.idle
  const second=await get()
  assert.equal(second.steps.summary.pairs,2)
  const reverse=second.steps.rows.find(r=>r.observed==='vif')
  assert.equal(reverse.vif.recorded_bytes,6)
  assert.ok(reverse.local && reverse.vif.bytes>6)
  assert.equal(reverse.observed_transport,'mcp')
  assert.equal(reverse.transport,'vif1')
  assert.ok(steps.rerun(reverse.id))
  await steps.idle
  assert.equal(steps.ledger.rows.get(reverse.id).observed_transport,'mcp')
  assert.equal(reverse.base.bytes,6)
  assert.equal(reverse.status,'done')
  appendFileSync(file,line({type:'task_complete',duration_ms:500}))
  for (const turn of watcher.poll()) monitor.enqueue(turn)
  assert.equal(monitor.queue.length,0)
  const last=await get()
  assert.equal(last.live.rows[0].mode,'rollup')
  assert.equal(last.live.rows[0].transport,'vif1')
  assert.equal(last.live.rows[0].step_count,2)
  assert.equal(last.live.rows[0].status,'done')
  for (const k of ['base','vif']) assert.deepEqual(last.live.rows[0][k],last.steps.summary[k])
  assert.equal(last.steps.summary.pairs,2)
  assert.equal(last.live.summary.pairs,0)
  assert.equal(last.usage.summary.calls,0)
  assert.equal(statSync(stepPath(abPath)).mode&0o777,0o600)
  const contents=readFileSync(stepPath(abPath),'utf8')
  assert.doesNotMatch(contents,/hello|éé|Please check|vif-stream-/)
  assert.ok(!contents.includes(root))
  const again=new Watcher(dir,1,ts_ms,e=>assert.fail('historical step reached queue'))
  again.poll()
  appendFileSync(file,line({type:'task_started',turn_id:'another'}))
  again.poll()
})

test('live subagent compound reads stream before turn completion and repeat across distinct calls',async t=>{
  const {dir,cwd,file,steps}=project(t)
  writeFileSync(file,line({cwd,source:{subagent:'worker'}},'session_meta')+line({type:'task_started',turn_id:'active'}))
  const watcher=new Watcher(dir,0,ts_ms,e=>steps.accept(e))
  watcher.poll()
  const cmd=['/bin/zsh','-lc',`git status -sb; VIF_LOG= vif read README.md:1; rg -n 'hello|world' "${cwd}/README.md" | head -30; date`]
  appendFileSync(file,item({type:'FileChange'})+read('first',cmd)+read('first',cmd)+read('repeat',cmd))
  assert.deepEqual(watcher.poll(),[])
  assert.equal(steps.pending.size,4)
  await steps.idle
  const rows=[...steps.ledger.rows.values()]
  assert.equal(rows.length,4)
  assert.deepEqual(rows.map(r=>r.observed),['vif','base','vif','base'])
  for (const row of rows) {
    assert.equal(row.status,'done',JSON.stringify(row))
    assert.ok(row.local && row.base.ms>0 && row.vif.ms>0 && row.base.bytes && row.vif.bytes)
    assert.equal(row[row.observed].recorded_ms,undefined)
    assert.equal(row[row.observed].recorded_bytes,undefined)
    assert.doesNotMatch(JSON.stringify(row),/date|VIF_LOG|vif-stream-|git status/)
  }
  assert.equal(rows[0].vif.command,'vif read README.md:1')
  assert.match(rows[1].vif.command,/vif search .*README.md .*--limit 30/)
  assert.ok(steps.rerun(rows[1].id))
  await steps.idle
  assert.equal(steps.ledger.rows.size,4)
  assert.equal(steps.ledger.rows.get(rows[1].id).status,'done')
})

test('cwd changes stay confined and read batching stops at unrelated stages',async t=>{
  const {cwd,steps,root}=project(t)
  const sub=join(cwd,'docs')
  mkdirSync(sub)
  writeFileSync(join(sub,'a'),'test\n')
  symlinkSync(root,join(cwd,'outside'))
  assert.ok(steps.accept(event(cwd,`cd docs && sed -n '1p' a && echo "---" && sed -n '1p' "${sub}/a"; cat a`)))
  assert.ok(steps.accept({...event(cwd,'LC_ALL=C cat README.md; false',2),ok:false}))
  for (const [i,cmd] of [`cat "${cwd}/docs/../README.md"`,`cat "${cwd}-other/file"`,
    `cat "${root}/README.md"`,'cd outside && cat README.md','cd ../ && cat a'].entries())
    assert.equal(steps.accept(event(cwd,cmd,i+3)),undefined,cmd)
  await steps.idle
  const rows=[...steps.ledger.rows.values()]
  assert.equal(rows.length,3)
  assert.ok(rows.every(r=>r.status==='done' && r.local))
  assert.deepEqual(rows.map(r=>r.cwd_name),['docs','docs','repo 2'])
  assert.match(rows[1].vif.command,/^vif read a:1 a --no-headers/)
  assert.deepEqual(rows.map(r=>r.vif.bytes),[5,10,12])
})

function homeProject(t,run) {
  const p=project(t,run)
  const old=process.env.HOME, home=join(p.root,'home'), codex=join(home,'.codex')
  const scratch=join(home,'Documents','Codex','scratch'),config=join(codex,'config.toml')
  const docs=join(codex,'docs')
  mkdirSync(scratch,{recursive:true})
  mkdirSync(docs,{recursive:true})
  writeFileSync(config,'theme = blue\n')
  writeFileSync(join(docs,'guide.md'),'Example setting\n')
  process.env.HOME=home
  t.after(()=>{ if (old===undefined) delete process.env.HOME; else process.env.HOME=old })
  return {...p,home,codex,scratch,config,docs}
}

test('scratch steps pin both arms to an explicit home file or subtree, without promoting the model cwd',async t=>{
  const calls=[]
  const {steps,scratch,config,codex,docs,home,abPath}=homeProject(t,async(p,opts)=>{
    calls.push({p,...opts})
    return runStep(p,opts)
  })
  const read=steps.accept(event(scratch,`cat "${config}"; grep -rn -i setting "${docs}" | head -3`))
  assert.ok(read)
  assert.ok(steps.accept(event(home,`sed -n '1p' "${config}"`,2)))
  await steps.idle
  const rows=[...steps.ledger.rows.values()]
  assert.equal(rows.length,3)
  assert.deepEqual(calls.map(c=>c.cwd),[codex,codex,docs,docs,codex,codex])
  assert.equal(rows[0].vif.command,'vif read config.toml')
  assert.equal(rows[0].base.bytes,13)
  assert.equal(rows[0].base.bytes,rows[0].vif.bytes)
  assert.match(rows[1].vif.command,/vif search setting \./)
  for (const row of rows) {
    assert.equal(row.status,'done',JSON.stringify(row))
    assert.ok(row.local && row.vif.bytes>0 && row.base.bytes>0)
  }
  const saved=readFileSync(stepPath(abPath),'utf8')
  assert.ok(!saved.includes(home) && !saved.includes('blue') && !saved.includes('Example'))
  assert.equal(validateStepInputs(calls[0].p,codex,calls[0].bin),false)
  assert.equal(validateStepInputs([[['cat','auth.json']]],codex,calls[0].bin,calls[0].scope),false)
  assert.equal(validateStepInputs(calls[0].p,codex,calls[0].bin,{...calls[0].scope}),false)
  assert.ok(steps.rerun(read.id))
  await steps.idle
  assert.equal(steps.ledger.rows.get(read.id).status,'done')
  steps.recent.clear()
  assert.equal(steps.rerunMode(read.id),undefined)
  assert.equal(steps.rerun(read.id,codex),undefined)
})

test('never broaden home reads to a full scan, credential, symlink, stale file or historical label',async t=>{
  const {steps,home,codex,scratch,config,docs,root}=homeProject(t)
  mkdirSync(join(home,'.ssh'))
  mkdirSync(join(home,'.aws'))
  for (const p of ['.ssh/config','.aws/config','.codex/auth.json','.codex/example-api-key',
    '.codex/.env','private.pem','id_rsa','notes.txt']) writeFileSync(join(home,p),'private data')
  symlinkSync(config,join(home,'alias'))
  symlinkSync(codex,join(home,'aliasdir'))
  let n=0
  for (const path of ['.ssh/config','.aws/config','.codex/auth.json','.codex/example-api-key','.codex/.env',
    'private.pem','id_rsa','alias','aliasdir/config.toml','.codex/../notes.txt']) {
    assert.equal(steps.accept(event(scratch,`cat "${home}/${path}"`,++n)),undefined,path)
  }
  for (const dir of [home,codex,root]) assert.equal(steps.accept(event(scratch,`grep -rn test "${dir}"`,++n)),undefined)
  for (const cmd of ['rg foo .','grep -rn theme .codex','cat .codex/config.toml','rg --files'])
    assert.equal(steps.accept(event(home,cmd,++n)),undefined)
  const old=gap(`cat '${config}'`)
  steps.ledger.append(old)
  assert.equal(steps.rerun(old.id,join(root,'repo 2'),false,true),undefined)
  const read=steps.accept(event(scratch,`head -1 '${config}'`,++n))
  rmSync(config)
  symlinkSync(join(codex,'auth.json'),config)
  writeFileSync(join(docs,'auth.json'),'credential')
  const recursive=steps.accept(event(scratch,`grep -rn theme '${docs}'`,++n))
  await steps.idle
  for (const {id} of [read,recursive]) {
    assert.equal(steps.ledger.rows.get(id).status,'error')
    assert.equal(steps.rerun(id),undefined)
  }
})

test('step ledger bounds recent IDs across restarts, retaining latest reruns and all disk rows',t=>{
  const {root}=project(t)
  const path=join(root,'bounded.jsonl')
  const writer=new Ledger(path,23)
  const append=i=>writer.append({id:event(root,'',i).id,text:'x'.repeat(3410)})
  for(let i=0;i<40;i++) append(i)
  append(25)
  append(1)
  assert.equal(writer.rows.size,23)
  writer.close()
  const reader=new Ledger(path,23)
  t.after(()=>reader.close())
  assert.deepEqual([...reader.rows],[...writer.rows])
  assert.equal(readFileSync(path,'utf8').trim().split('\n').length,42)
})

test('one comparison per shell item, no duplicate, explicit cwd, sequential worker and missing metadata',async t=>{
  const calls=[]
  let unblock
  const gate=new Promise(resolve=>{unblock=resolve})
  const {steps,cwd,abPath,usagePath}=project(t,async(pipelines,{cwd})=>{
    calls.push({pipelines,cwd})
    await gate
    return {ms:2,bytes:pipelines[0][0][0]==='vif'?4:6,ok:true,raw:'untrusted output'}
  })
  mkdirSync(join(cwd,'test'))
  const e=event(cwd,"cd test && cat a.txt; head -n 2 b.txt")
  steps.accept(e)
  steps.accept(e)
  steps.accept({...event(cwd,['/usr/bin/head','-n','2',join(cwd,'README.md')],2),ms:null})
  await Promise.resolve()
  const get=createState({abPath,usagePath})
  const queued=get([],steps.pending.values())
  assert.equal(queued.steps.summary.pending,2)
  assert.equal(calls.length,1)
  assert.equal(calls[0].cwd,join(cwd,'test'))
  assert.equal(calls[0].pipelines.length,1)
  assert.deepEqual(calls[0].pipelines[0][0],['vif','read','a.txt','b.txt:1-2',
    '--no-headers','--max-bytes','131072','--max-tokens','32768'])
  unblock()
  await steps.idle
  assert.equal(calls.length,4)
  assert.deepEqual(calls[1].pipelines,[[['cat','a.txt']],[['head','-n','2','b.txt']]])
  const done=get()
  assert.equal(done.steps.summary.pairs,2)
  assert.equal(done.steps.summary.total,2)
  assert.ok(done.steps.rows.every(r=>r.local && r.base.ms===2 && r.vif.ms===2))
  assert.ok(!JSON.stringify(done.steps).includes('untrusted output'))
  assert.ok(!JSON.stringify(done.steps).includes(cwd))
  const persisted=new Ledger(stepPath(abPath))
  t.after(()=>persisted.close())
  const restarted=new Steps(persisted,steps.options,async()=>assert.fail('duplicate replay'))
  assert.equal(restarted.accept(e),undefined)
  assert.equal(restarted.pending.size,0)
})

test('a compound read launches one real vif query and verifies the original on the same clock',async t=>{
  const calls=[]
  const {steps,cwd}=project(t,(pipelines,options)=>{
    calls.push(pipelines)
    return runStep(pipelines,options)
  })
  writeFileSync(join(cwd,'more.txt'),'café\nnext\n')
  const command=['/bin/zsh','-lc',
    "cat README.md; head -n 1 more.txt\nsed -n '1,2p' README.md\ncat more.txt | sed -n '2p'"]
  const bytes=Buffer.byteLength('hello\nworld\ncafé\nhello\nworld\nnext\n')
  for (const [n,ms] of [50.5,0.021,8.5].entries()) {
    assert.ok(steps.accept({...event(cwd,command,n),bytes:bytes+(n===2?1:0),ms}))
  }
  await steps.idle
  const [matched,short,changed]=[...steps.ledger.rows.values()]
  assert.equal(calls.length,6)
  assert.equal(calls[0].length,1)
  assert.equal(calls[0][0].length,1)
  assert.deepEqual(calls[0][0][0],['vif','read','README.md','more.txt:1','README.md:1-2','more.txt:2',
    '--no-headers','--max-bytes','131072','--max-tokens','32768'])
  assert.deepEqual(calls[1],[
    [['cat','README.md']],[['head','-n','1','more.txt']],
    [['sed','-n','1,2p','README.md']],[['cat','more.txt'],['sed','-n','2,2p']]
  ])
  for (const r of [matched,short]) {
    assert.equal(r.status,'done')
    assert.ok(r.base.ms>0 && r.vif.ms>0 && r.vif.bytes===bytes)
    assert.equal(r.base.bytes,bytes)
    assert.equal(r.vif.command.match(/vif read/g).length,1)
  }
  assert.equal(matched.base.recorded_ms,50.5)
  assert.equal(short.base.recorded_ms,0.021)
  assert.equal(changed.base.recorded_ms,8.5)
  assert.equal(changed.base.recorded_bytes,bytes+1)
  assert.equal(changed.base.bytes,bytes)
  assert.equal(changed.status,'done')
  assert.ok(!JSON.stringify(matched).includes('café'))
})

test('mixed statements yield only safe reads and never replay skipped commands',async t=>{
  const calls=[]
  const {steps,cwd}=project(t,async (p,options)=>{
    calls.push({p,shared:options.shared})
    return {ms:4,ok:true,bytes:250}
  })
  const statements=['head b c','sed -n "1w file" b','cat b > copy','cat "$file"','touch c',
    'rm file','git status -sb','node -v','echo "---"','false && curl https://example.org/']
  let i=0
  for (const text of statements) {
    assert.ok(steps.accept(event(cwd,'cat a; '+text+'; head -1 b',++i)),text)
  }
  await steps.idle
  assert.equal(steps.ledger.rows.size,statements.length*2)
  for (const row of steps.ledger.rows.values()) {
    assert.equal(row.status,'done')
    assert.ok(['cat a','head -1 b'].includes(row.base.command),row.base.command)
    assert.equal(row.base.recorded_ms,undefined)
    assert.equal(row.base.recorded_bytes,undefined)
  }
  assert.ok(calls.every(({p})=>['cat','vif','head'].includes(p[0][0][0])))
  assert.equal(steps.accept(event(cwd,'false && cd sub; cat a',++i)),undefined)
  const pair=steps.accept(event(cwd,'pwd; curl -s https://example.org/docs; date',++i))
  await steps.idle
  assert.ok(pair.sharedWeb && calls.at(-1).shared)
  assert.equal(calls.at(-1).shared,calls.at(-2).shared)
})

test('chained searches alternate the first arm regardless of observed direction and survive restart',async t=>{
  const calls=[]
  const run=async p=>{
    assert.equal(p.length,1)
    assert.equal(p[0].length,1)
    calls.push(p[0][0])
    return {ms:calls.length,bytes:6,ok:true}
  }
  const {steps,cwd,abPath,usagePath}=project(t,run)
  const chain=event(cwd,'rg -n hello README.md; grep -in WORLD README.md && rg -n hello README.md')
  assert.ok(steps.accept(chain))
  assert.equal(steps.accept(chain),undefined)
  await steps.idle
  assert.deepEqual(calls.map(a=>a[0]),['vif','rg','grep','vif','vif','rg'])
  assert.deepEqual(calls.filter(a=>a[0]==='vif'),[
    ['vif','search','hello','README.md'],['vif','search','WORLD','README.md','-i'],
    ['vif','search','hello','README.md']
  ])
  const rows=[...steps.ledger.rows.values()]
  assert.deepEqual(rows.map(r=>[r.first_arm,r.vif.ms,r.base.ms]),[['vif',1,2],['base',4,3],['vif',5,6]])
  assert.equal(stepRow({...rows[0],first_arm:'invalid'}).first_arm,undefined)
  const persisted=new Ledger(stepPath(abPath),100)
  t.after(()=>persisted.close())
  const restarted=new Steps(persisted,steps.options,run)
  restarted.accept(event(cwd,'vif search hello README.md',2))
  restarted.accept(event(cwd,'vif search world README.md',3))
  await restarted.idle
  assert.deepEqual(calls.slice(6).map(a=>a[0]),['rg','vif','vif','rg'])
  assert.deepEqual(createState({abPath,usagePath})().steps.rows.map(r=>r.first_arm),
    ['vif','base','vif','base','vif'])
})

test('a failed control cannot produce a speedup',async t=>{
  const {steps,cwd}=project(t,async p=>{
    if (p[0][0][0]==='vif') return {ms:4,ok:true,bytes:250}
    throw Error('control failed')
  })
  assert.ok(steps.accept(event(cwd,'cat a && cat b')))
  await steps.idle
  const [row]=steps.ledger.rows.values()
  assert.equal(row.status,'error')
  assert.equal(row.base.recorded_ms,2)
  assert.equal(row.base.ms,null)
  assert.equal(row.vif.bytes,250)
})

test('sensitive input, writes, redirections and untrusted ledger fields cannot reach a replay or dashboard',async t=>{
  const calls=[]
  const {steps,cwd}=project(t,async p=>{calls.push(p); return {ok:true,ms:4,bytes:1}})
  let n=0
  for(const cmd of ['cat .env','cat ../README.md','git reset --hard','touch b','cat a > b',
    'cat <(date)','cat a | sh','rm file','vif run_check make','sh -c "touch b"',
    "curl -L https://example.com/","curl https://me:pwd@example.com/","vif web https://example.com/?key=abc",
    "cat ~/.ssh/config","awk '{system(\"touch file\")}' input.log","cd .. && cat a"]) {
    assert.equal(steps.accept(event(cwd,cmd,++n)),undefined,cmd)
  }
  assert.equal(steps.accept({...event(cwd,'cat a',++n),ok:false}),undefined)
  assert.equal(steps.accept({...event(cwd,'cat a',++n),tool:'run_check',args:{command:'ls'}}),undefined)
  await steps.idle
  assert.deepEqual(calls,[])
  for(const text of ['cat a\nrm b','rg \x1b[31m','curl https://example.org/a?password=abc',
    'vif web https://user%40example.com']) assert.ok(!safeCommand(text),text)
  for(const text of ['rg %2574oken%253Dabc','rg "authorization: Bearer foo" .',
    'rg user@domain.org .','vif code_query {"pattern":"sk-example0000"}']) assert.equal(safeCommand(text),text)
  for(const cmd of ["grep 'token=123' README.md","rg 'sk-example000' .","rg 'me@example.org' ."])
    assert.ok(steps.accept(event(cwd,cmd,++n)),cmd)
  await steps.idle
  assert.equal(calls.length,6)
  assert.equal(safeCommand('rg -n VIF_ENABLE_PDF CMakeLists.txt'),'rg -n VIF_ENABLE_PDF CMakeLists.txt')
  const raw={id:'a'.repeat(32),mode:'step',ts_ms,status:'done',observed:'base',note:'private',cwd_name:'dir',
    base:{command:'cat README.md',bytes:6,ms:4,ok:true},vif:{command:'vif locate test',bytes:1,ms:0,ok:true,error:'raw'}}
  const projected=stepRow(raw)
  assert.equal(projected.status,'incomplete')
  assert.equal(projected.note,undefined)
  assert.equal(projected.vif.error,undefined)
  raw.vif.command='vif web https://me:pwd@example.com'
  assert.equal(stepRow(raw),undefined)
})

test('single live web commands and MCP calls use a fresh shared fixture per pair',async t=>{
  const calls=[]
  const {steps,cwd}=project(t,async(p,{shared})=>{
    calls.push(shared)
    return {ok:true,ms:7,bytes:64}
  })
  const url='https://example.org/docs?q=HTTP%2F2%20query&page=1'
  const commands=[`curl -s '${url}'`,`VIF_LOG= vif web "${url}" --query docs`]
  for (const [i,cmd] of commands.entries()) steps.accept(event(cwd,cmd,i+1))
  steps.accept({...event(cwd,null,3),tool:'web_query',args:{urls:[url]}})
  for (const [i,cmd] of [`curl '${url}&%6bey=1'`,`vif web '${url}&sig=x'`,`false && curl '${url}'; true`,
    `curl -H Authorization '${url}'`,`curl -L '${url}'`,`curl '${url}' > file`].entries())
    assert.equal(steps.accept(event(cwd,cmd,i+4)),undefined,cmd)
  for (const ok of [null,false]) assert.equal(steps.accept({...event(cwd,commands[0],11),ok,completed:true}),undefined)
  await steps.idle
  assert.equal(calls.length,6)
  assert.equal(new Set(calls).size,3)
  for (const [i,row] of [...steps.ledger.rows.values()].entries()) {
    assert.ok(calls[i*2] && calls[i*2]===calls[i*2+1])
    assert.ok(row.sharedWeb && row.local && row.status==='done')
    assert.equal(row[row.observed].recorded_ms,2)
    for(const side of [row.base,row.vif]) assert.ok(side.command.includes(url))
    assert.deepEqual(stepRow(row),row)
  }
})

test('local timing is independent of historical byte counts for each supported arm',async t=>{
  const {steps,cwd}=project(t)
  const observe=(cmd,bytes,n)=>steps.accept({...event(cwd,cmd,n),ms:0.011,bytes})
  observe('head -n 1 README.md',6,1)
  observe('head -n 1 README.md',10,2)
  await steps.idle
  const [matched,other]=[...steps.ledger.rows.values()]
  assert.equal(matched.base.recorded_ms,0.011)
  assert.equal(matched.status,'done')
  assert.equal(matched.base.bytes,6)
  assert.ok(matched.base.ms>0)
  assert.equal(other.status,'done')
  assert.equal(other.base.recorded_ms,0.011)
  assert.equal(other.base.recorded_bytes,10)
  assert.equal(other.base.bytes,6)
  const seen=[]
  steps.run=async p=>{
    seen.push(p)
    return {ok:true,ms:10,bytes:12}
  }
  observe('curl -s https://example.org/',12,3)
  observe('vif web https://example.org/',12,4)
  observe('vif locate "hello" --paths README.md --limit 2',12,5)
  observe('vif agg events.log --where env=prod --group-by host',12,6)
  await steps.idle
  assert.equal(seen.length,8)
  assert.equal(seen[0][0][0][1],'web_query')
  assert.equal(seen[1][0][0][0],'curl')
  assert.equal(seen[2][0][0][0],'curl')
  assert.equal(seen[3][0][0][1],'web')
  assert.deepEqual(seen[4],[[['vif','locate','hello','--paths','README.md','--limit','2']]])
  assert.deepEqual(seen[7],[[['vif','agg','events.log','--where','env=prod','--group-by','host']]])
  assert.equal([...steps.ledger.rows.values()].at(-1).vif.recorded_ms,0.011)
})

const gap=(command,id='e'.repeat(32))=>({id,ts_ms,mode:'step',observed:'base',transport:'cli',
  status:'unmatched',cwd_name:'repo 2',base:{command,ms:0.009,bytes:17,ok:true},
  vif:{command:'outdated recipe',ms:30,bytes:4,ok:true}})

test('explicit clock gap migration re-translates current reads and supersedes the same link once',async t=>{
  const files=project(t),{steps,cwd,monitor,abPath}=files
  writeFileSync(monitor.options.auth,'{}')
  const legacy=gap('head -n 1 README.md ; cat README.md')
  steps.ledger.append(legacy)
  const ui=await startUI({...files,port:0})
  t.after(()=>ui.close())
  const args={port:Number(new URL(ui.url).port),cwd,ids:[legacy.id,legacy.id]}
  const lines=[]
  assert.equal(await retimeSteps(args,line=>lines.push(line)),0)
  assert.equal(lines.length,1)
  assert.match(lines[0],/Standard Codex .* ms  Vif .* ms .*18 → /)
  const first=createState(files)().steps
  assert.equal(first.summary.pairs,1)
  assert.equal(first.rows.length,1)
  const [r]=first.rows
  assert.equal(r.id,legacy.id)
  assert.equal(r.ts_ms,ts_ms)
  assert.ok(r.local && r.rerun_ms && r.base.ms>0 && r.vif.ms>0)
  assert.equal(r.status,'done')
  assert.equal(r.base.recorded_ms,0.009)
  assert.equal(r.base.recorded_bytes,17)
  assert.equal(r.base.bytes,18)
  assert.equal(r.vif.bytes,r.base.bytes)
  assert.match(r.vif.command,/^vif read README.md:1 README.md --no-headers/)
  assert.equal(await retimeSteps(args,line=>lines.push(line)),1)
  assert.match(lines.at(-1),/skipped/)
  assert.equal(steps.rerunMode(r.id),'ready')
  writeFileSync(join(cwd,'README.md'),'new\n')
  assert.ok(steps.rerun(r.id))
  assert.equal(steps.rerun(r.id),undefined)
  await steps.idle
  const again=createState(files)().steps
  assert.equal(again.summary.pairs,1)
  assert.equal(again.rows[0].base.bytes,8)
  assert.equal(again.rows[0].base.recorded_bytes,17)
  assert.equal(again.rows[0].base.recorded_ms,0.009)
  const raw=readFileSync(stepPath(abPath),'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(raw.map(x=>x.status),['unmatched','done','done'])
  assert.ok(!JSON.stringify(raw).includes(cwd))
})

test('migration refuses missing, link, altered, nonlocal, untrusted and unsafe historical operations',async t=>{
  let runs=0
  const {steps,cwd,root}=project(t,async()=>{runs++;return {ok:true,bytes:1,ms:1}})
  symlinkSync(join(cwd,'README.md'),join(cwd,'shortcut'))
  const check=(legacy,dir=cwd)=>{
    steps.ledger.append(legacy)
    assert.equal(steps.rerun(legacy.id,dir,false,true),undefined,legacy.base.command)
  }
  for (const command of ['cat missing','cat shortcut','cat ../README.md','cat README.md ; touch bad',
    'cat README.md ; cat missing','cat README.md…','cat ./README.md && echo hello','curl https://example.org/'])
    check(gap(command))
  check(gap('cat README.md'),root)
  check({...gap('cat README.md'),status:'done',local:true})
  check({...gap('curl https://example.org/'),web:true})
  await steps.idle
  assert.equal(runs,0)
  assert.equal(steps.pending.size,0)
})

test('legacy CLI reruns upgrade a read without rewriting live JSON',async t=>{
  const {steps,cwd}=project(t)
  const historical="vif code_query '"+JSON.stringify({op:'read',ranges:[{path:'README.md',start:1,end:1}]})+"'"
  const row={...gap('head -n 1 README.md'),observed:'vif',vif:{command:historical,ms:2,bytes:90,ok:true}}
  steps.ledger.append(row)
  assert.ok(steps.rerun(row.id,cwd))
  await steps.idle
  const upgraded=steps.ledger.rows.get(row.id)
  assert.equal(upgraded.vif.command,'vif read README.md:1')
  assert.equal(upgraded.vif.recorded_bytes,90)
  assert.equal(upgraded.vif.bytes,6)
  assert.equal(upgraded.base.bytes,6)
  assert.match(upgraded.note,/original vif code_query/)
  assert.ok(steps.rerun(row.id))
  const current=steps.accept(event(cwd,historical,2))
  const json=steps.accept(event(cwd,'vif read README.md:1 --json',3))
  await steps.idle
  assert.equal(current.vif.command,historical)
  assert.equal(json.vif.command,'vif read README.md:1 --json')
  assert.ok(current.vif.bytes>6 && json.vif.bytes>6)
})

test('historical search upgrades preserve options and leave MCP or nonrepresentable queries alone',async t=>{
  const {steps,cwd}=project(t,async()=>({ok:true,bytes:9,ms:1}))
  if (!validateStepInputs([[['rg','-n','--','hello','README.md']]],cwd,steps.options.binary))
    return t.skip('rg unavailable')
  const simple={op:'search',pattern:'hello',paths:['README.md'],ignore_case:true}
  for (const [i,transport,q] of [[1,'cli',simple],[2,'mcp',simple],[3,'cli',{...simple,respect_gitignore:false}]]) {
    const command=transport==='cli'?"vif code_query '"+JSON.stringify(q)+"'":'mcp__vif__code_query '+JSON.stringify(q)
    const legacy={...gap('rg -n -i hello README.md',String(i).repeat(32)),transport,
      observed:'vif',vif:{command,ms:4,bytes:100,ok:true}}
    steps.ledger.append(legacy)
    const updated=steps.rerun(legacy.id,cwd)
    assert.equal(updated.vif.command,i===1?'vif search hello README.md -i':command)
    await steps.idle
    assert.equal(steps.ledger.rows.get(legacy.id).vif.recorded_bytes,100)
  }
})

test('inside-root read/search operands are relative in both arms without rewriting regex data',async t=>{
  const {steps,cwd,root}=project(t,async()=>({ok:true,bytes:6,ms:1}))
  const file=join(cwd,'README.md')
  for (const [i,argv] of [
    ['vif','read',file+':2-','--root',cwd],
    ['vif','search','-i','hello',file],
    ['rg','-n','hello',file],
    ['grep','-e','hello',file]
  ].entries()) {
    const row=steps.accept(event(cwd,argv,i))
    assert.ok(row)
    for(const key of ['base','vif']) {
      assert.ok(!row[key].command.includes(cwd))
      assert.match(row[key].command,/README\.md/)
    }
  }
  for(const path of [join(root,'outside'),cwd+'-other/README.md',cwd+'/../README.md']) {
    assert.equal(steps.accept(event(cwd,['vif','read',path],50)),undefined)
    assert.equal(steps.accept(event(cwd,['vif','search','hello',path],51)),undefined)
  }
  await steps.idle
})

test('web step reruns require explicit consent per request, even with a cached command',async t=>{
  const calls=[]
  const files=project(t,async plan=>{
    calls.push(plan[0][0][0])
    return {ok:true,bytes:60,ms:0.25}
  })
  const {steps,cwd}=files
  const {id}=steps.accept(event(cwd,"vif web 'https://example.org/docs?q=a%20b&limit=1'"))
  await steps.idle
  assert.deepEqual(calls,['vif','curl'])
  const ui=await startUI({...files,port:0})
  t.after(()=>ui.close())
  const token=(await (await fetch(ui.url)).text()).match(/name="vif-token" content="([a-f0-9]+)"/)[1]
  const submit=extra=>fetch(ui.url+'/api/rerun',{method:'POST',
    headers:{origin:ui.url,'x-vif-token':token,'content-type':'application/json'},
    body:JSON.stringify({type:'step',id,...extra})})
  assert.equal((await submit()).status,400)
  assert.equal((await submit({web:true,command:'cat README.md'})).status,400)
  assert.equal((await submit({web:true})).status,202)
  await steps.idle
  assert.deepEqual(calls,['vif','curl','curl','vif'])
  assert.equal(steps.ledger.rows.get(id).status,'done')
  assert.equal((await submit()).status,400)
})
