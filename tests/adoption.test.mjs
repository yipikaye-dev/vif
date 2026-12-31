import {captureKey as key} from './telemetry_fixture.mjs'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {binary,mockProxy} from '../eval/proxy_fixture.mjs'

const altKey=key+'2', id='adoption-demo'
const canary=/private-|CANARY|example_test_only|\/Users\/|\/home\/|\/tmp\/|127\.0\.0\.1|Bearer |\?token=/i
const today=()=>new Date().toISOString().slice(0,10)
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const perms=file=>statSync(file).mode&0o777
const ping=['telemetry','ping-install','--method','curl']
const query=['read','private-file']
const common=['distinct_id','$geoip_disable','$ip','$process_person_profile','vif_version','os','arch','build_id']
const active=['cli_calls_24h','proxy_calls_24h','saved_bytes_24h','codex_hook_installed','claude_hook_installed']

function validate(event,name,expectedId=id) {
  assert.deepEqual(Object.keys(event).sort(),['event','properties'])
  assert.equal(event.event,name)
  const p=event.properties
  assert.deepEqual(Object.keys(p).sort(),common.concat(name==='vif_install'
    ? ['install_method','mode','auto_bugreport'] : active).sort())
  assert.equal(p.distinct_id,expectedId)
  assert.equal(p.$geoip_disable,true)
  assert.equal(p.$ip,'0.0.0.0')
  assert.equal(p.$process_person_profile,false)
  assert.match(p.vif_version,/^\d+\.\d+\.\d+/)
  assert.match(p.build_id,/^(?:[a-f0-9]{7,64}|unknown)$/)
  assert.match(p.os,/^(macos|linux)$/)
  assert.match(p.arch,/^(arm64|x86_64|other)$/)
  assert.doesNotMatch(JSON.stringify(event),canary)
  return p
}

// No inherited environment or real agent settings. Every send targets this
// loopback fixture, including the worker spawned by a short-lived command.
async function fixture(t,{xdg=true,stall=false}={}) {
  const home=mkdtempSync('/tmp/vif-private-adopt-')
  const config=join(home,xdg?'config':'.config','vif/telemetry.json')
  const marker=join(home,xdg?'state':'.local/state','vif/last-heartbeat')
  const captured=[]
  const server=createServer(async(req,res)=>{
    let text=''
    for await(const chunk of req) text+=chunk
    const body=JSON.parse(text)
    const {host,...headers}=req.headers
    assert.match(host,/^127\.0\.0\.1:\d+$/)
    assert.equal(req.method,'POST')
    assert.equal(req.url,'/batch/')
    assert.deepEqual(Object.keys(body).sort(),['api_key','batch'])
    assert.ok([key,altKey].includes(body.api_key))
    assert.doesNotMatch(JSON.stringify([headers,body.batch]),canary)
    captured.push({body,res})
    if(!stall)res.end('{"status":1}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='http://127.0.0.1:'+server.address().port
  const env={HOME:home,PATH:'/usr/bin:/bin',VIF_POSTHOG_HOST:host,
    VIF_DAEMON_DIR:join(home,'run'),VIF_DAEMON_IDLE:'2'}
  if(xdg)Object.assign(env,{XDG_CONFIG_HOME:join(home,'config'),XDG_STATE_HOME:join(home,'state')})
  writeFileSync(join(home,query[1]),'PROMPT_CANARY\n?token=SECRET_CANARY\n')
  t.after(()=>{
    server.closeAllConnections()
    server.close()
    rmSync(home,{force:true,recursive:true,maxRetries:5,retryDelay:20})
  })
  function run(args,extra={},expected=0) {
    return new Promise((resolve,reject)=>{
      const child=execFile(binary,args,{cwd:home,env:{...env,...extra},timeout:10000},(e,stdout,stderr)=>{
        if(e?.signal || (e?.code??0)!==expected)
          reject(Error('Unexpected '+args[0]+' exit '+(e?.signal||e?.code||0)+' '+stderr))
        else resolve({stdout,stderr})
      })
      child.stdin.end()
    })
  }
  const json=async(...args)=>JSON.parse((await run(...args)).stdout)
  const status=extra=>json(['telemetry','status'],extra)
  const on=(...flags)=>run(['telemetry','on','--key',key,'--host',host,'--id',id,...flags])
  const events=()=>captured.flatMap(c=>c.body.batch)
  async function wait(name,n=1) {
    for(let i=0;i<250;i++) {
      const matching=events().filter(e=>e.event===name)
      if(matching.length>=n)return matching
      await delay(20)
    }
    assert.fail('Timed out waiting for '+name+' × '+n+', got '+events().map(e=>e.event))
  }
  return {env,host,home,config,marker,run,json,status,on,events,captured,wait,server}
}

test('on/off persists a private XDG config, retaining settings without revealing the key',async t=>{
  const c=await fixture(t)
  const initial=await c.status()
  assert.equal(initial.mode,'heartbeat')
  assert.equal(initial.enabled,false)
  assert.equal(initial.opted_out_reason,'no_key')
  assert.equal(initial.config_path,'$XDG_CONFIG_HOME/vif/telemetry.json')
  assert.equal(initial.last_heartbeat_utc,null)
  assert.deepEqual(await c.run(ping),{stdout:'',stderr:''})
  assert(!existsSync(c.config))
  const result=await c.on('--mode','full','--auto-bugreport')
  const expected={enabled:true,mode:'full',posthog_key:key,posthog_host:c.host,telemetry_id:id,auto_bugreport:true}
  assert.deepEqual(read(c.config),expected)
  assert.equal(perms(c.config),0o600)
  const on=await c.status()
  assert.equal(on.mode,'full')
  assert.equal(on.enabled,true)
  assert.equal(on.auto_bugreport,true)
  assert.doesNotMatch(JSON.stringify([initial,result,on]),canary)
  await c.run(['telemetry','off'])
  assert.deepEqual(read(c.config),{...expected,enabled:false})
  assert.equal(perms(c.config),0o600)
  assert.equal((await c.status()).opted_out_reason,'config_disabled')
  assert.deepEqual(await c.run(ping),{stdout:'',stderr:''})
  const alternate=await fixture(t)
  const env={VIF_POSTHOG_KEY:altKey,VIF_POSTHOG_HOST:alternate.host,VIF_TELEMETRY_MODE:'heartbeat',
    VIF_TELEMETRY_ID:'another-id',VIF_AUTO_BUGREPORT:'0'}
  const overridden=await c.status(env)
  assert(overridden.enabled&&!overridden.auto_bugreport)
  assert.equal(overridden.mode,'heartbeat')
  await c.run(ping,env)
  const [install]=await alternate.wait('vif_install')
  assert.equal(alternate.captured[0].body.api_key,altKey)
  const props=validate(install,'vif_install','another-id')
  assert.equal(props.mode,'heartbeat')
  assert.equal(props.auto_bugreport,false)
  await c.run(['telemetry','on','--no-auto-bugreport'])
  assert.deepEqual(read(c.config),{...expected,auto_bugreport:false})
  assert.equal((await c.status({VIF_POSTHOG_KEY:''})).enabled,false)
  assert.equal(c.events().length,0)
  assert.equal(alternate.events().length,1)
})

test('install preview matches wire payload, environment key persists, stalled or offline delivery is silent',async t=>{
  const c=await fixture(t,{xdg:false,stall:true})
  await c.run(['telemetry','on','--host',c.host,'--id',id,'--auto-bugreport'],{VIF_POSTHOG_KEY:key})
  const stored=read(c.config)
  assert.equal(stored.posthog_key,key)
  assert.equal(stored.posthog_host,c.host)
  assert.equal((await c.status()).config_path,'~/.config/vif/telemetry.json')
  delete c.env.VIF_POSTHOG_HOST
  const dry=await c.json([...ping,'--dry-run'])
  assert.equal(dry.api_key,'[redacted]')
  assert.equal(dry.batch.length,1)
  const p=validate(dry.batch[0],'vif_install')
  assert.equal(p.install_method,'curl')
  assert.equal(p.mode,'heartbeat')
  assert.equal(p.auto_bugreport,true)
  for (const method of ['tarball','brew']) {
    const preview=await c.json(['telemetry','ping-install','--method',method,'--dry-run'])
    assert.equal(validate(preview.batch[0],'vif_install').install_method,method)
  }
  assert.equal(c.events().length,0)
  const [out]=await Promise.all([c.run(ping),c.wait('vif_install')])
  assert.deepEqual(out,{stdout:'',stderr:''})
  assert.equal(c.captured[0].res.destroyed,false,'ping waited for a stalled collector')
  assert.deepEqual(c.captured[0].body,{...dry,api_key:key})
  c.captured[0].res.end('{}')
  c.server.close()
  assert.deepEqual(await c.run(ping),{stdout:'',stderr:''})
  assert.deepEqual(c.events(),dry.batch)
  assert(!existsSync(c.marker))
})

test('unsafe or malformed config never enables remote capture',async t=>{
  const c=await fixture(t)
  await c.on()
  const stored=read(c.config)
  chmodSync(c.config,0o644)
  assert.equal((await c.status()).enabled,false)
  chmodSync(c.config,0o600)
  renameSync(c.config,c.config+'.target')
  symlinkSync(c.config+'.target',c.config)
  assert.equal((await c.status()).enabled,false)
  rmSync(c.config)
  for(const text of ['{"enabled":true,','{"enabled":false,'+JSON.stringify(stored).slice(1),
                     JSON.stringify({...stored,mode:'private-INVALID_CANARY'}),
                     JSON.stringify({...stored,enabled:'true'})]) {
    writeFileSync(c.config,text,{mode:0o600})
    const status=await c.status()
    assert.equal(status.enabled,false)
    assert.doesNotMatch(JSON.stringify(status),canary)
    assert.deepEqual(await c.run(ping),{stdout:'',stderr:''})
  }
  assert.equal(c.events().length,0)
})

for(const [flag,reason] of [['DO_NOT_TRACK','do_not_track'],['VIF_NO_TELEMETRY','env_disabled']]) {
  test(flag+' blocks installation, active use, full events and remote reports while local snapshots still work',async t=>{
    const c=await fixture(t)
    await c.on('--mode','full','--auto-bugreport')
    Object.assign(c.env,{[flag]:'1',VIF_POSTHOG_KEY:altKey,VIF_TELEMETRY_MODE:'full'})
    const status=await c.status()
    assert.equal(status.enabled,false)
    assert.equal(status.opted_out_reason,reason)
    assert.equal(status.auto_bugreport,true)
    assert.deepEqual(await c.run(ping),{stdout:'',stderr:''})
    await c.run(['telemetry','test'],{},1)
    const report=await c.json(['bugreport','--test-auto'])
    assert(report.saved&&!report.sent)
    await c.run(query)
    await c.run(query,{VIF_DAEMON_TRACE:'1'})
    await c.run(['code_query','{"op":"private-CANARY"}'],{VIF_DAEMON_TRACE:'1'},1)
    await c.run(query,{VIF_NO_DAEMON:'1'})
    const proxy=await mockProxy(undefined,['--no-blobs'],false,'',c.env)
    try {assert.equal((await proxy.post('/v1/responses',{input:'PROMPT_CANARY'})).status,200)}
    finally {await proxy.close()}
    await delay(120)
    assert(!existsSync(c.marker))
    assert.deepEqual(c.events(),[])
  })
}

test('config-only fast reads send one UTC heartbeat with 24h counters and hook booleans only',async t=>{
  const c=await fixture(t,{xdg:false})
  await c.on()
  mkdirSync(join(c.home,'.codex'))
  const hook={type:'command',command:'vif route --format codex'}
  writeFileSync(join(c.home,'.codex/hooks.json'),JSON.stringify({hooks:{PreToolUse:[{matcher:'^Bash$',hooks:[hook]}]}}))
  const row={tool:'code_query',op:'read',input_bytes:100,output_bytes:20,ok:true,elapsed_us:100,
    ts_ms:Date.now()-23*3600000,cache_hit:false,truncated:false,detail:'SECRET_CANARY',argv:[c.home]}
  const rows=[row,{...row,tool:'proxy',op:'compress',input_bytes:500,cache_hits:0,replaced:1,tool_outputs:2},
              {...row,ts_ms:Date.now()-25*3600000}]
  mkdirSync(join(c.home,'.local/state/vif'),{recursive:true,mode:0o700})
  writeFileSync(join(c.home,'.local/state/vif/usage.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600})
  assert.match((await c.run(query)).stdout,/PROMPT_CANARY/)
  const [event]=await c.wait('vif_active_day')
  const p=validate(event,'vif_active_day')
  assert.deepEqual(active.map(name=>p[name]),[1,1,560,true,false])
  assert.equal(perms(c.marker),0o600)
  assert.equal(readFileSync(c.marker,'utf8').trim(),today())
  assert.equal((await c.status()).last_heartbeat_utc,today())
  await c.run(query)
  await c.run(['check','--','/bin/sh','-c','exit 7'],{},7)
  await delay(100)
  assert.deepEqual(c.events(),[event])
})

test('automatic diagnostics remain independent of heartbeat-only usage',async t=>{
  const c=await fixture(t)
  await c.on('--auto-bugreport')
  await c.run(['code_query','{"op":"private-CANARY"}'],{VIF_DAEMON_TRACE:'1'},1)
  const [report]=await c.wait('vif_bugreport_auto')
  assert.equal(report.properties.component,'daemon')
  assert.equal(report.properties.exit_code,1)
  await c.wait('vif_active_day')
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event).sort(),['vif_active_day','vif_bugreport_auto'])
})

test('an environment key alone defaults to a single daily event across concurrent workers and restarts',async t=>{
  const c=await fixture(t)
  c.env.VIF_POSTHOG_KEY=key
  const status=await c.status()
  assert(status.enabled)
  assert.equal(status.mode,'heartbeat')
  const run=()=>c.run(query,{VIF_NO_DAEMON:'1'})
  await Promise.all(Array.from({length:6},run))
  const [event]=await c.wait('vif_active_day')
  const anon=readFileSync(join(c.home,'.cache/vif/telemetry-id'),'utf8').trim()
  assert.match(anon,/^[\da-f-]{36}$/i)
  validate(event,'vif_active_day',anon)
  await run()
  await delay(150)
  assert.deepEqual(c.events(),[event])
  assert.equal(readFileSync(c.marker,'utf8').trim(),today())
  writeFileSync(c.marker,'2000-01-01\n')
  await c.run(query,{VIF_DAEMON_TRACE:'1'})
  const [,renewed]=await c.wait('vif_active_day',2)
  validate(renewed,'vif_active_day',anon)
  assert.equal((await c.status()).last_heartbeat_utc,today())
  assert.deepEqual(c.events(),[event,renewed])
})

test('proxy traffic alone triggers a single heartbeat without a prior CLI invocation',async t=>{
  const c=await fixture(t)
  const proxy=await mockProxy(undefined,['--no-blobs'],false,'',{...c.env,VIF_POSTHOG_KEY:key,VIF_TELEMETRY_ID:id})
  try {
    const post=()=>proxy.post('/v1/responses',{input:'PROMPT_CANARY'})
    assert.equal((await post()).status,200)
    const [event]=await c.wait('vif_active_day')
    const p=validate(event,'vif_active_day')
    assert.equal(p.cli_calls_24h,0)
    assert.equal(p.proxy_calls_24h,1)
    assert.equal((await post()).status,200)
  } finally {await proxy.close()}
  assert.deepEqual(c.events().map(e=>e.event),['vif_active_day'])
  assert.equal(perms(c.marker),0o600)
})

test('invalid, unsafe and symlinked heartbeat markers fail closed without affecting normal commands',async t=>{
  const c=await fixture(t)
  await c.on('--mode','full')
  mkdirSync(join(c.env.XDG_STATE_HOME,'vif'),{recursive:true,mode:0o700})
  const run=async n=>{
    assert.match((await c.run(query,{VIF_NO_DAEMON:'1'})).stdout,/PROMPT_CANARY/)
    await c.wait('vif_cli_run',n) // Full-mode event is batched after the daily claim.
    assert.equal((await c.status()).last_heartbeat_utc,null)
  }
  writeFileSync(c.marker,'2025-02-31\n',{mode:0o600})
  await run(1)
  assert.equal(readFileSync(c.marker,'utf8'),'2025-02-31\n')
  const old='2000-01-01\n'
  writeFileSync(c.marker,old)
  chmodSync(c.marker,0o644)
  await run(2)
  assert.equal(readFileSync(c.marker,'utf8'),old)
  chmodSync(c.marker,0o600)
  renameSync(c.marker,c.marker+'.target')
  symlinkSync(c.marker+'.target',c.marker)
  await run(3)
  assert.equal(readFileSync(c.marker+'.target','utf8'),old)
  assert.deepEqual(c.events().map(e=>e.event),Array(3).fill('vif_cli_run'))
})

test('heartbeat suppresses per-call CLI, proxy and error records, full mode enables them on the same install',async t=>{
  const c=await fixture(t)
  await c.on()
  const proxy=await mockProxy((_req,res)=>res.writeHead(429).end('SECRET_CANARY'),['--no-blobs'],false,'',c.env)
  t.after(()=>proxy.close())
  const post=()=>proxy.post('/v1/responses',{input:'PROMPT_CANARY'})
  const daemon={VIF_DAEMON_TRACE:'1'}
  await c.run(query,daemon)
  await c.wait('vif_active_day')
  assert.equal((await post()).status,429)
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event),['vif_active_day'])
  await c.run(['telemetry','on','--mode','full'])
  await c.run(query,daemon)
  await c.wait('vif_cli_run')
  assert.equal((await post()).status,429)
  await c.wait('vif_proxy_turn')
  await c.wait('vif_error')
  await c.run(['telemetry','off'])
  await c.run(query,daemon)
  assert.equal((await post()).status,429)
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event).sort(),['vif_active_day','vif_cli_run','vif_error','vif_proxy_turn'])
})

test('a nested command cannot inherit full reporting through stripped overrides',async t=>{
  const c=await fixture(t)
  await c.on('--mode','full')
  await c.run(['run','--',binary,...query],{VIF_TELEMETRY_MODE:'heartbeat'})
  await c.wait('vif_active_day')
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event),['vif_active_day'])
})

test('a relative HOME cannot redirect an anonymous identity to the project',async t=>{
  const c=await fixture(t)
  await c.run(['telemetry','on','--key',key,'--host',c.host])
  assert.equal((await c.status({HOME:'.'})).enabled,false)
  await c.run(ping,{HOME:'.'})
  assert(!existsSync(join(c.home,'.cache/vif/telemetry-id')))
  assert.deepEqual(c.events(),[])
})

test('queued events cannot acquire a new collector or broader consent',async t=>{
  const c=await fixture(t,{stall:true})
  const second=await fixture(t)
  delete c.env.VIF_POSTHOG_HOST
  await c.on('--mode','full')
  const daemon={VIF_DAEMON_TRACE:'1'}
  await c.run(query,daemon)
  await c.wait('vif_cli_run')
  await c.run(query,daemon)
  await c.run(['telemetry','on','--host',second.host])
  c.captured[0].res.end('{}')
  await c.run(query,daemon)
  await second.wait('vif_cli_run')
  await delay(120)
  assert.deepEqual(second.events().map(e=>e.event),['vif_cli_run'])
})
