import {stageCLI} from './cli_pair.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, cliTimeout} from '../tests/mcp.mjs'
import {Ledger,Monitor} from './live_ab.mjs'
import {Watcher} from './live_watch.mjs'
import {Captures,blockedWrite} from './write_capture.mjs'
import {installCheck} from './write_check.mjs'
import {isCloneRoot,withClones} from './write_clone.mjs'
import {createState} from './ui_data.mjs'

const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
function fixture(t,run) {
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'vif-write-test-'))
  const cwd=join(dir,'app'),file=join(cwd,'main.js')
  const sessions=join(dir,'sessions'),log=join(sessions,'live.jsonl')
  const abPath=join(dir,'ab.jsonl'),usagePath=join(dir,'usage.jsonl')
  mkdirSync(join(cwd,'.git'),{recursive:true})
  writeFileSync(file,'initial\n')
  mkdirSync(sessions)
  writeFileSync(log,'')
  const ledger=new Ledger(abPath)
  const controller=new AbortController()
  const captures=new Captures(controller.signal)
  const watcher=new Watcher(sessions,0,Date.now()-1000,undefined,captures)
  const monitor=new Monitor(ledger,{signal:controller.signal},undefined,run)
  t.after(async()=>{
    controller.abort()
    await captures.close()
    ledger.close()
    rmSync(dir,{force:true,recursive:true})
  })
  const prompt={id:'f'.repeat(32),prompt:'Fix the default in main.js',write:true,model:'gpt-6-astra',
    effort:'low',ts_ms:Date.now(),cwd}
  return {cwd,dir,file,sessions,log,abPath,ledger,controller,captures,watcher,monitor,prompt,get:createState({abPath,usagePath})}
}
const metric=(arm,add={})=>({status:'completed',wall_ms:arm==='baseline'?1200:800,
  input_tokens:80,cached_input_tokens:30,uncached_input_tokens:50,llm_turns:3,
  vif_calls:Number(arm==='vif'),edits:1,shell_calls:0,web_calls:0,
  calls:[{kind:'other',op:'file_change',ok:true}],...add})
const msg=(payload,type='event_msg')=>JSON.stringify({type,timestamp:new Date(Date.now()+100).toISOString(),payload})+'\n'
const begin=(cwd,id='live')=>msg({cwd},'session_meta')+msg({type:'task_started',turn_id:id})+
  msg({cwd,model:'gpt-6-astra',effort:'low'},'turn_context')+msg({type:'user_message',message:'Fix the default in main.js'})
const edit=()=>msg({type:'item_completed',item:{id:'edit',type:'FileChange',status:'completed',
  changes:[{path:'main.js',kind:{type:'update'},diff:'@@ -1 +1 @@\n-initial\n+updated'}]}})
const end=()=>msg({type:'task_complete',duration_ms:600})

test('live capture preserves the dirty start, pairs only fresh clones, keeps post-turn file unchanged',async t=>{
  const seen=[]
  const f=fixture(t,async({arm,cwd,writeRoot,offline,transport})=>{
    seen.push({arm,cwd,writeRoot,offline,transport,source:readFileSync(join(cwd,'main.js'),'utf8'),active:isCloneRoot(writeRoot)})
    writeFileSync(join(cwd,'main.js'),'same fix\n')
    return metric(arm)
  })
  assert.deepEqual(f.watcher.poll(),[])
  appendFileSync(f.log,begin(f.cwd).replace('Fix the default in main.js','Fix main.js locally. Do not push to GitHub.'))
  assert.deepEqual(f.watcher.poll(),[])
  await Promise.all([...f.captures.jobs])
  writeFileSync(f.file,'updated\n')
  const hash=digest(f.file)
  appendFileSync(f.log,edit()+end())
  const [turn]=f.watcher.poll()
  assert.equal(turn.skip,null,turn.reason)
  assert.equal(turn.write,true)
  assert.ok(turn.snapshot)
  const row=f.monitor.enqueue(turn)
  assert.equal(row.snapshot,'turn_start')
  assert.equal(row.observed,undefined)
  await f.monitor.drain()
  assert.equal(row.status,'done')
  assert.deepEqual(seen.map(a=>a.arm),['baseline','vif'])
  assert.notEqual(seen[0].writeRoot,seen[1].writeRoot)
  for (const a of seen) {
    assert.equal(a.source,'initial\n')
    assert.ok(a.offline && a.active && a.transport==='cli')
    assert.equal(a.cwd,a.writeRoot)
    assert.ok(!existsSync(a.writeRoot))
  }
  assert.equal(digest(f.file),hash)
  assert.deepEqual([row.base.files_changed,row.vif.files_changed,row.diff_match],[1,1,true])
  const {rows,summary}=f.get().live
  assert.equal(summary.write_pairs,1)
  assert.equal(summary.matching_diffs,1)
  assert.equal(summary.speedup,1.5)
  assert.equal(rows[0].diff_match,true)
  assert.equal(rows[0].base.calls[0].op,'file_change')
  assert.doesNotMatch(readFileSync(f.abPath,'utf8'),/vif-pair-|same fix|initial|updated|@@/)
  assert.deepEqual(new Watcher(f.sessions,5).poll(),[])
})

test('fallback uses two copies of current state, exposes different changes and alternates order',async t=>{
  const seen=[]
  const f=fixture(t,async({arm,cwd})=>{
    seen.push(arm)
    writeFileSync(join(cwd,'main.js'),arm)
    if (arm==='vif') writeFileSync(join(cwd,'new.js'),'also changed')
    return metric(arm)
  })
  const hash=digest(f.file)
  f.monitor.enqueue(f.prompt)
  f.monitor.enqueue({...f.prompt,id:'b'.repeat(32)})
  await f.monitor.drain()
  assert.deepEqual(seen,['baseline','vif','vif','baseline'])
  const data=f.get().live
  assert.equal(data.summary.matching_diffs,0)
  for (const r of data.rows) {
    assert.equal(r.write,true)
    assert.equal(r.snapshot,'current')
    assert.equal(r.diff_match,false)
    assert.deepEqual(r.diff_counts,{paths:1,content:1,modes:0})
    assert.deepEqual([r.base.files_changed,r.vif.files_changed],[1,2])
  }
  assert.equal(digest(f.file),hash)
})

test('historical edits are never replayed and a late capture is discarded',async t=>{
  const f=fixture(t,async()=>assert.fail('unexpected run'))
  writeFileSync(f.log,begin(f.cwd,'past')+edit()+end())
  assert.deepEqual(f.watcher.poll(),[])
  const history=new Watcher(f.sessions,3,Date.now(),undefined,f.captures)
  assert.deepEqual(history.poll(),[])
  assert.equal(f.captures.jobs.size,0)
  appendFileSync(f.log,begin(f.cwd,'current'))
  assert.deepEqual(f.watcher.poll(),[])
  await Promise.all([...f.captures.jobs])
  assert.equal(f.captures.active.size,1)
  const late=JSON.parse(edit())
  late.timestamp=new Date(Date.now()-1000).toISOString()
  appendFileSync(f.log,JSON.stringify(late)+'\n'+end())
  const [turn]=f.watcher.poll()
  assert.equal(turn.write,true)
  assert.equal(turn.snapshot,undefined)
  assert.equal(f.captures.active.size,0)
})

test('a timeout or abort removes both workspaces and does not submit the second prompt',async t=>{
  for (const cancel of [false,true]) {
    const seen=[]
    const f=fixture(t,async({writeRoot})=>{
      seen.push(dirname(writeRoot))
      if (cancel) f.controller.abort()
      return {status:cancel?'cancelled':'timeout'}
    })
    const row=f.monitor.enqueue(f.prompt)
    await f.monitor.drain()
    assert.equal(row.status,cancel?'cancelled':'timeout')
    assert.equal(seen.length,1)
    assert.ok(!existsSync(seen[0]))
    assert.equal(row.diff_match,undefined)
  }
})

test('remote and outside-project prompts cannot schedule a writable run',async t=>{
  const f=fixture(t,async()=>assert.fail('unexpected run'))
  let n=0
  for (const prompt of ['git push origin main','gh pr create','npm publish','docker push app',
    'curl -X DELETE https://example.com','ssh host','scp README.md remote:path',
    'codex_app send_message_to_thread','Write ../outside','Edit /tmp/a.txt']) {
    assert.ok(blockedWrite(prompt))
    const row=f.monitor.enqueue({...f.prompt,prompt,id:(++n).toString(16).padStart(32,'0')})
    assert.equal(row.status,'skipped (write)')
    assert.ok(['external_action','outside_project'].includes(row.reason))
  }
  assert.equal(f.monitor.queue.length,0)
})

test('the private CLI bridge pins argv, surfaces failures and declines arbitrary shell code',async t=>{
  const f=fixture(t)
  const bin=join(f.dir,'bin')
  mkdirSync(bin)
  stageCLI(binary,bin)
  installCheck(bin)
  await withClones(f.cwd,({vif})=>{
    const run=args=>spawnSync(join(bin,'vif-run-check'),args,
      {cwd:vif.cwd,env:{HOME:vif.root,PATH:dirname(process.execPath)+':/bin:/usr/bin'},encoding:'utf8',timeout:cliTimeout(8000)})
    writeFileSync(join(vif.cwd,'bad.test.mjs'),'throw Error("intentional test")\n')
    const failed=run(['node','--test','bad.test.mjs'])
    assert.equal(failed.status,1)
    assert.equal(JSON.parse(failed.stdout).exit_code,1)
    assert.equal(run(['sh','-c','touch forbidden']).status,2)
    assert.ok(!existsSync(join(vif.cwd,'forbidden')))
  })
})
