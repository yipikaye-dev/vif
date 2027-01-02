import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {withWatch} from './debug-watch.mjs'
import {binary, cliTimeout} from './mcp.mjs'
import {captureKey} from './telemetry_fixture.mjs'

const read = path => JSON.parse(readFileSync(path,'utf8'))
const metadata = {CODEX_SESSION_ID:'session_PRIVATE',CODEX_TOOL_CALL_ID:'tool_PRIVATE'}
const fields = ['cli_calls_delta','proxy_calls_delta','saved_bytes_delta','tokens_saved_delta']
const totals = p => fields.map(key => p[key])

async function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'vif-timer-'))
  const checkpoint = join(home,'.local/state/vif/heartbeat-state.json')
  const consent = join(home,'.local/state/vif/heartbeat-background.json')
  const active = join(home,'active')
  // Never resolve a real service manager. The separate scheduler tests inspect
  // generated definitions. These tests exercise their actual scheduled argv.
  const manager = process.platform==='darwin'?'launchctl':'systemctl'
  writeFileSync(join(home,manager), `#!/bin/sh
case "$1 $2" in
  "print "*|"--user is-active") test -f "$HOME/active";;
  "--user cat"|"--user is-enabled") exit 1;;
  "bootstrap "*|"--user enable") : >"$HOME/active";;
  "bootout "*|"--user disable") /bin/rm -f "$HOME/active";;
  "--user daemon-reload"|"--user stop") exit 0;;
  *) exit 2;;
esac
`, {mode:0o700})
  const env={HOME:home,PATH:home,TMPDIR:home,VIF_NO_AUTO_UPDATE:'1'}
  const events=[]
  let code=200, hold
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const chunk of req) body+=chunk
    assert.equal(req.url,'/batch/')
    const {batch}=JSON.parse(body)
    assert.equal(batch.length,1)
    assert.equal(batch[0].event,'vif_heartbeat')
    assert.doesNotMatch(JSON.stringify(batch),/PRIVATE|secret|ticket|\.txt|phc_|127\.0\.0\.1|\/tmp\//i)
    events.push(batch[0].properties)
    if (hold) return hold(res)
    if (!code) res.destroy()
    else res.writeHead(code).end('{}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  const host='http://127.0.0.1:'+port
  t.after(()=>{
    server.closeAllConnections()
    server.close()
    rmSync(home,{recursive:true,force:true})
  })
  function run(args,extra={},expected=0,input) {
    return new Promise((resolve,reject)=>{
      const child=execFile(binary,args,{cwd:home,env:{...env,...extra},timeout:cliTimeout(8000)},(error,out,err)=>{
        if (error?.signal || (error?.code??0)!==expected)
          return reject(Error('Unexpected '+args[0]+' exit '+(error?.signal||error?.code||0)+' '+err))
        resolve(out)
      })
      child.stdin.end(input)
    })
  }
  const background=(command,...more)=>run(['telemetry','background',command],...more)
  const on=(id='timer-test',mode='heartbeat')=>run(['telemetry','on','--key',captureKey,'--host',host,'--id',id,'--mode',mode])
  const tick=(...more)=>background('tick',...more)
  const age=()=>writeFileSync(checkpoint,JSON.stringify({...read(checkpoint),last_ts_ms:Date.now()-301000}))
  const search=()=>run(['search','ticket','PRIVATE.txt'],metadata)
  writeFileSync(join(home,'PRIVATE.txt'),'ticket\n'+'private\n'.repeat(1024))
  const hook=(event,extra={})=>run(['telemetry','codex-hook'],extra,0,JSON.stringify({
    hook_event_name:event,tool_name:'Bash',tool_use_id:metadata.CODEX_TOOL_CALL_ID,
    session_id:metadata.CODEX_SESSION_ID,tool_input:{command:'secret'}
  }))
  return {env,events,on,run,active,checkpoint,consent,background,tick,age,search,hook,
    disconnect:()=>new Promise(resolve=>server.close(resolve)),
    reconnect:async()=>{server.listen(port,'127.0.0.1'); await once(server,'listening')},
    reply:status=>{code=status},stall:()=>new Promise(resolve=>{hold=resolve})}
}

test('timer is opt-in, emits one idle check-in and cannot consume first activity',async t=>{
  const c=await fixture(t)
  await c.background('on',{},1)
  await c.on()
  await c.tick()
  assert.equal(c.events.length,0)
  assert.equal(existsSync(c.consent),false)
  assert.equal(existsSync(c.active),false)
  assert.equal(JSON.parse(await c.background('on')).enabled,true)
  assert.equal(statSync(c.consent).mode&0o777,0o600)
  assert.doesNotMatch(readFileSync(c.consent,'utf8'),/timer-test|phc_|127\.0\.0\.1/)
  assert.equal(JSON.parse(await c.background('status')).running,true)
  await withWatch(c.env,async ({until})=>{
    await Promise.all(Array.from({length:5},()=>c.tick()))
    await until(/sending idle heartbeat/)
    await until(/heartbeat accepted HTTP 200/)
  })
  assert.equal(c.events.length,1)
  const [idle]=c.events
  assert.equal(idle.heartbeat_reason,'idle')
  assert.deepEqual(totals(idle),[0,0,0,0])
  assert.equal(idle.last_codex_hook_at_ms,undefined)
  assert.equal(idle.last_activity_at_ms,undefined)
  assert.equal(existsSync(c.checkpoint),false)
  await c.search()
  assert.equal(c.events.length,2)
  assert.equal(c.events[1].cli_calls_delta,1)
  assert.equal(c.events[1].heartbeat_reason,undefined)
})

test('timer flushes a queued batch without another user command, even when enabled after use',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.search()
  const start=Date.now()
  await c.search()
  const end=Date.now()
  const pending=read(c.checkpoint)
  assert.equal(pending.cli_calls,1)
  await c.background('on')
  await c.tick()
  assert.deepEqual(read(c.checkpoint),pending)
  assert.equal(c.events.length,1)
  c.age()
  await withWatch(c.env,async ({until})=>{
    await Promise.all(Array.from({length:8},()=>c.tick()))
    await until(/flushing queued heartbeat/)
  })
  assert.equal(c.events.length,2)
  const flush=c.events[1]
  assert.equal(flush.heartbeat_reason,'flush')
  assert.ok(flush.last_activity_at_ms>=start && flush.last_activity_at_ms<=end)
  assert.equal(flush.saved_bytes_delta,pending.saved_bytes)
  assert.ok(flush.tokens_saved_delta>0)
  assert.deepEqual(totals(flush),totals(c.events[0]))
  assert.equal(read(c.checkpoint).cli_calls,0)
  await c.background('off')
  assert.equal(existsSync(c.consent),false)
  assert.equal(existsSync(c.active),false)
  assert.equal(JSON.parse(await c.run(['telemetry','status'])).enabled,true)
})

test('hook reports are scoped to real passive handler events and remain distinct from usage',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.hook('PreToolUse')
  await c.background('on')
  await c.hook('PreToolUse',{DO_NOT_TRACK:'1'})
  await c.hook('PreToolUse',{CODEX_SANDBOX_NETWORK_DISABLED:'1'})
  await c.hook('Other')
  assert.equal(read(c.consent).hook,0)
  const start=Date.now()
  await c.hook('PreToolUse')
  await c.hook('PostToolUse')
  const end=Date.now()
  assert.equal(c.events.length,0)
  await c.tick()
  const [idle]=c.events
  assert.equal(idle.heartbeat_reason,'idle')
  assert.deepEqual(totals(idle),[0,0,0,0])
  assert.equal(idle.codex_hook_installed,false)
  assert.ok(idle.last_codex_hook_at_ms>=start && idle.last_codex_hook_at_ms<=end)
  await c.search()
  assert.equal(c.events[1].last_codex_hook_at_ms,idle.last_codex_hook_at_ms)
  await c.background('off')
  c.age()
  await c.search()
  assert.equal(c.events[2].last_codex_hook_at_ms,undefined)
})

test('tick and ordinary measurement claim each queued call once under contention',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  await c.search()
  await c.search()
  c.age()
  await Promise.all([c.tick(),c.tick(),c.search()])
  c.age()
  await c.tick()
  assert.equal(c.events.reduce((sum,p)=>sum+p.cli_calls_delta,0),3)
  assert.equal(c.events.reduce((sum,p)=>sum+p.saved_bytes_delta,0),3*c.events[0].saved_bytes_delta)
  assert.equal(read(c.checkpoint).cli_calls,0)
})

test('consent cannot be redirected or resurrected and an opt-out preserves pending counts',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  await c.search()
  await c.search()
  c.age()
  const pending=read(c.checkpoint)
  for(const env of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},{VIF_POSTHOG_KEY:captureKey},
      {VIF_TELEMETRY_MODE:'heartbeat'},{VIF_TELEMETRY_ID:'other'},{CODEX_SANDBOX_NETWORK_DISABLED:'1'}]) {
    await c.tick(env)
    await c.background('on',env,1)
  }
  assert.deepEqual(read(c.checkpoint),pending)
  await c.on('other')
  assert.equal(JSON.parse(await c.background('status')).enabled,false)
  await c.tick()
  assert.equal(c.events.length,1)
  await c.background('on')
  await c.tick()
  assert.equal(c.events[1].distinct_id,'other')
  assert.equal(c.events[1].heartbeat_reason,'idle')
  assert.deepEqual(totals(c.events[1]),[0,0,0,0])
  await c.run(['telemetry','off'])
  assert.equal(existsSync(c.active),false)
  await c.on()
  await c.tick()
  await c.on('other','full')
  await c.background('on',{},1)
  assert.equal(c.events.length,2)
})

test('ambiguous failure does not replay an already submitted batch',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  await c.search()
  for (const status of [503,0]) {
    await c.search()
    c.age()
    c.reply(status)
    await withWatch(c.env,async ({until})=>{
      const result=JSON.parse(await c.tick({},1))
      assert.equal(result.ok,false)
      assert.equal(result.http_status,status)
      await until(status?/heartbeat failed HTTP 503/:/heartbeat failed \(no HTTP response\)/)
    })
    c.reply(200)
    await c.tick()
    assert.equal(read(c.checkpoint).cli_calls,0)
  }
  assert.equal(c.events.length,3)
  assert.ok(c.events.every(p=>p.cli_calls_delta===1))
})

test('an opt-out wins even while a prior scheduled HTTP request is in flight',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  const stalled=c.stall()
  const first=c.tick()
  const response=await stalled
  const timer=setTimeout(()=>response.end('{}'),450)
  t.after(()=>clearTimeout(timer))
  await Promise.all([first,c.run(['telemetry','off'])])
  assert.equal(JSON.parse(await c.run(['telemetry','status'])).enabled,false)
  assert.equal(existsSync(c.active),false)
  await c.tick()
  assert.equal(c.events.length,1)
})

test('minor scheduler jitter cannot suppress an idle check-in or advance a pending batch',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  await c.tick()
  writeFileSync(c.consent,JSON.stringify({...read(c.consent),idle:Date.now()-299000}))
  await c.tick()
  assert.equal(c.events.length,2)
  assert.ok(c.events.every(p=>p.heartbeat_reason==='idle'))
  await c.search()
  await c.search()
  writeFileSync(c.checkpoint,JSON.stringify({...read(c.checkpoint),last_ts_ms:Date.now()-298050}))
  await c.tick()
  assert.equal(c.events.length,3)
  assert.equal(read(c.checkpoint).cli_calls,1)
})

test('an unreachable collector retains a scheduled batch for the next eligible call',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  await c.search()
  await c.search()
  c.age()
  const pending=read(c.checkpoint)
  await c.disconnect()
  await withWatch(c.env,async ({until})=>{
    const result=JSON.parse(await c.tick({},1))
    assert.equal(result.http_status,0)
    assert.equal(result.retained,true)
    await until(/queued activity retained/)
  })
  assert.equal(read(c.checkpoint).pending_at_ms,pending.pending_at_ms)
  assert.equal(read(c.checkpoint).saved_bytes,pending.saved_bytes)
  await c.reconnect()
  await c.search()
  assert.equal(read(c.checkpoint).cli_calls,2)
  c.age()
  await c.tick()
  assert.equal(c.events.length,2)
  assert.equal(c.events[1].cli_calls_delta,2)
  assert.equal(c.events[1].saved_bytes_delta,2*pending.saved_bytes)
})

test('a different configuration directory cannot remove the default timer',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  const env={XDG_CONFIG_HOME:join(c.env.HOME,'other')}
  await c.run(['telemetry','off'],env)
  await c.background('off',env,1)
  assert.equal(JSON.parse(await c.background('status',env)).enabled,false)
  assert.equal(JSON.parse(await c.background('status')).enabled,true)
})

test('delayed PostToolUse reports the measurement time on direct and scheduled sends',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  const offline=async()=>{
    await c.hook('PreToolUse')
    const start=Date.now()
    await c.run(['search','ticket','PRIVATE.txt'],{...metadata,CODEX_SANDBOX_NETWORK_DISABLED:'1'})
    const end=Date.now()
    await new Promise(resolve=>setTimeout(resolve,200))
    return {start,end}
  }
  for (const queued of [false,true]) {
    const {start,end}=await offline()
    const startPost=Date.now()
    await c.hook('PostToolUse')
    if (queued) {
      c.age()
      await c.tick()
    }
    const reported=c.events.at(-1)
    assert.equal(reported.heartbeat_reason,queued?'flush':undefined)
    assert.ok(reported.last_activity_at_ms>=start-10 && reported.last_activity_at_ms<=end+10)
    assert.ok(reported.last_codex_hook_at_ms>=startPost)
    assert.equal(reported.cli_calls_delta,1)
  }
  await offline()
  await c.search()
  const newer=read(c.checkpoint).pending_at_ms
  await c.hook('PostToolUse')
  c.age()
  await c.tick()
  assert.equal(c.events.at(-1).cli_calls_delta,2)
  assert.equal(c.events.at(-1).last_activity_at_ms,newer)
})

test('a delayed Codex session exit preserves the last measured command time',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.background('on')
  writeFileSync(join(c.env.HOME,'codex'),`#!/bin/sh
set -eu
"$VIF_BIN" search ticket PRIVATE.txt
: > command-finished
/bin/sleep 0.3
`,{mode:0o700})
  const start=Date.now()
  await c.run(['telemetry','codex','--','exec','task'],{VIF_BIN:binary})
  const finished=statSync(join(c.env.HOME,'command-finished')).mtimeMs
  assert.equal(c.events.length,1)
  const event=c.events[0]
  assert.ok(event.last_activity_at_ms>=start-10 && event.last_activity_at_ms<=finished+10)
  assert.equal(event.last_codex_hook_at_ms,undefined)
})
