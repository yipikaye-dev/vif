import {captureKey as key} from './telemetry_fixture.mjs'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,renameSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {join} from 'node:path'
import test from 'node:test'
import {withWatch} from './debug-watch.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy} from '../eval/proxy_fixture.mjs'

const altKey=key+'2', id='adoption-demo'
const canary=/private-|CANARY|example_test_only|\/Users\/|\/home\/|\/tmp\/|127\.0\.0\.1|Bearer |\?token=/i
const today=()=>new Date().toISOString().slice(0,10)
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const perms=file=>statSync(file).mode&0o777
const ping=['telemetry','ping-install','--method','curl']
const query=['read','private-file']
const common=['distinct_id','$geoip_disable','$ip','$process_person_profile','vif_version','os','arch','build_id']
const deltas=['cli_calls_delta','proxy_calls_delta','saved_bytes_delta','tokens_saved_delta']
const active=[...deltas,'codex_hook_installed','claude_hook_installed']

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
  if(name==='vif_heartbeat') {
    for(const field of deltas)assert(Number.isSafeInteger(p[field])&&p[field]>=0,field)
    assert(p.cli_calls_delta||p.proxy_calls_delta||p.saved_bytes_delta)
  }
  return p
}

// Detached senders may still be writing when the CLI returns. Never move the
// test clock until every expected pending event is durably accounted for.
async function pending(c,cli,proxy=0) {
  let state
  for(let i=0;i<500;i++) {
    if(existsSync(c.marker)) {
      state=read(c.marker)
      if(state.cli_calls===cli && state.proxy_calls===proxy)return state
    }
    await delay(20)
  }
  assert.deepEqual([state?.cli_calls,state?.proxy_calls],[cli,proxy],'Pending CLI and proxy calls')
}
function age(c,state) {
  writeFileSync(c.marker,JSON.stringify({...state,last_ts_ms:state.last_ts_ms-301000})+'\n')
}

// No inherited environment or real agent settings. Every send targets this
// loopback fixture, including the worker spawned by a short-lived command.
async function fixture(t,{xdg=true,stall=false}={}) {
  const home=mkdtempSync('/tmp/vif-private-adopt-')
  const config=join(home,xdg?'config':'.config','vif/telemetry.json')
  const marker=join(home,xdg?'state':'.local/state','vif/heartbeat-state.json')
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
  t.after(async()=>{
    server.closeAllConnections()
    server.close()
    await rm(home,{force:true,recursive:true,maxRetries:6,retryDelay:50})
  })
  function run(args,extra={},expected=0,input) {
    return new Promise((resolve,reject)=>{
      const child=execFile(binary,args,{cwd:home,env:{...env,...extra},timeout:cliTimeout(10000)},(e,stdout,stderr)=>{
        if(e?.signal || (e?.code??0)!==expected)
          reject(Error('Unexpected '+args[0]+' exit '+(e?.signal||e?.code||0)+' '+stderr))
        else resolve({stdout,stderr})
      })
      child.stdin.end(input)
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

const desktop={CODEX_SESSION_ID:'session_CANARY',CODEX_THREAD_ID:'session_CANARY',CODEX_TOOL_CALL_ID:'call_CANARY'}
const restricted={...desktop,CODEX_SANDBOX:'seatbelt',CODEX_SANDBOX_NETWORK_DISABLED:'1'}
const find=['search','PROMPT','private-file']

test('Codex Desktop sends directly without a wrapper, daemon, hook or exported key',async t=>{
  const c=await fixture(t)
  await c.on()
  delete c.env.VIF_POSTHOG_HOST
  const out=await c.run(find,{...desktop,VIF_DAEMON_TRACE:'1'})
  assert.deepEqual(out,{stdout:'1:PROMPT_CANARY\n',stderr:''})
  const saved=statSync(join(c.home,query[1])).size-Buffer.byteLength(out.stdout)
  const p=validate(c.events()[0],'vif_heartbeat')
  assert.deepEqual([p.cli_calls_delta,p.saved_bytes_delta,p.tokens_saved_delta],[1,saved,Math.floor(saved/4)])
  await Promise.all(Array.from({length:8},()=>c.run(find,desktop)))
  await c.run(['read','missing'],{...desktop,VIF_NO_DAEMON:'1'},1)
  assert.equal(c.events().length,1)
  const state=read(c.marker)
  assert.deepEqual([state.cli_calls,state.saved_bytes],[9,8*saved])
  assert.equal(existsSync(c.env.VIF_DAEMON_DIR),false)
  age(c,state)
  for(const extra of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},restricted])
    await c.run(find,{...desktop,...extra})
  assert.equal(c.events().length,1)
  await c.run(find,{...desktop,VIF_NO_DAEMON:'1'})
  assert.equal(validate(c.events()[1],'vif_heartbeat').cli_calls_delta,10)
  await c.run(['telemetry','off'])
  await c.run(find,desktop)
  assert.equal(read(c.marker).cli_calls,0)
})

test('Codex Desktop preserves full mode and the explicit CLI session takes precedence',async t=>{
  const c=await codexFixture(t,'"$VIF_BIN" search PROMPT private-file')
  await c.session(desktop)
  assert.equal(validate(c.events()[0],'vif_heartbeat').cli_calls_delta,1)
  await c.on('--mode','full')
  await c.run(find,desktop)
  assert.deepEqual(c.events().map(e=>e.event),['vif_heartbeat','vif_cli_run'])
  assert.equal(c.events()[1].properties.command_kind,'search')
})

async function desktopFixture(t) {
  const c=await fixture(t)
  await c.on()
  delete c.env.VIF_POSTHOG_HOST
  c.env.TMPDIR=c.home
  c.hook=async(name,attrs={},extra={})=>{
    const payload={hook_event_name:name,tool_name:'Bash',tool_use_id:desktop.CODEX_TOOL_CALL_ID,
      session_id:desktop.CODEX_SESSION_ID,turn_id:'turn_CANARY',cwd:c.home,
      tool_input:{command:'command_CANARY'},tool_response:{output:'stdout_CANARY'},...attrs}
    const out=await c.run(['telemetry','codex-hook'],extra,0,JSON.stringify(payload))
    assert.deepEqual(out,{stdout:'',stderr:''})
  }
  return c
}

test('Codex passive hooks hand off only matching offline calls once and never double-count online tools',async t=>{
  const c=await desktopFixture(t)
  await c.run(find,restricted)
  await c.hook('PostToolUse')
  await c.hook('PreToolUse')
  for(const extra of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},{VIF_TELEMETRY_ID:'other'},
                      {CODEX_TOOL_CALL_ID:'other'},{CODEX_SESSION_ID:'other'}])
    await c.run(find,{...restricted,...extra})
  const out=await Promise.all(Array.from({length:4},()=>c.run(find,restricted)))
  await c.run(['read','missing'],restricted,1)
  await c.hook('PostToolUse',{tool_use_id:'other'})
  await c.hook('PostToolUse',{tool_name:'apply_patch'})
  await c.hook('PostToolUse',{session_id:'other'})
  await c.hook('PostToolUse',{},restricted)
  assert.equal(existsSync(c.marker),false)
  assert.equal(c.events().length,0)
  await Promise.all([c.hook('PostToolUse'),c.hook('PostToolUse')])
  const saved=4*(statSync(join(c.home,query[1])).size-Buffer.byteLength(out[0].stdout))
  const p=validate(c.events()[0],'vif_heartbeat')
  assert.deepEqual([p.cli_calls_delta,p.saved_bytes_delta,p.tokens_saved_delta],[5,saved,Math.floor(saved/4)])
  assert.equal(read(c.marker).cli_calls,0)
  await c.hook('PreToolUse')
  await c.run(find,desktop)
  await c.hook('PostToolUse')
  assert.equal(read(c.marker).cli_calls,1)
})

test('Codex passive hooks reject withdrawn consent, changed identity, unsafe input and stale counters',async t=>{
  const c=await desktopFixture(t)
  for(const extra of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},{VIF_TELEMETRY_ID:'other'}]){
    await c.hook('PreToolUse')
    await c.run(find,restricted)
    await c.hook('PostToolUse',{},extra)
    await c.hook('PostToolUse')
  }
  await c.hook('PreToolUse')
  await c.run(find,restricted)
  await c.run(['telemetry','off'])
  await c.on()
  await c.hook('PostToolUse')
  await c.hook('PreToolUse')
  await c.run(find,restricted)
  const dir=join(c.home,'vif-codex-'+process.getuid())
  const [name]=readdirSync(dir)
  assert.match(name,/^[a-f0-9]{64}$/)
  const counter=join(dir,name)
  assert.equal(perms(dir),0o700)
  assert.equal(perms(counter),0o600)
  assert.doesNotMatch(readFileSync(counter,'utf8'),canary)
  utimesSync(counter,1,1)
  await c.hook('PostToolUse')
  assert.equal(existsSync(counter),false)
  for (const input of ['{','{}','{"tool_name":"Bash"}','x'.repeat(2**20+1)]) {
    const out=await c.run(['telemetry','codex-hook'],{},0,input)
    assert.deepEqual(out,{stdout:'',stderr:''})
  }
  assert.equal(existsSync(c.marker),false)
  assert.deepEqual(c.events(),[])
})

test('global Codex setup adds passive handlers only for saved heartbeat consent, preserving unrelated hooks',async t=>{
  const c=await fixture(t)
  delete c.env.VIF_POSTHOG_HOST
  const args=['init','--codex','--global','--with-hook']
  const path=join(c.home,'.codex/hooks.json')
  mkdirSync(join(c.home,'.codex'))
  const original={hooks:{PostToolUse:[{matcher:'^Bash$',hooks:[{type:'command',command:'other'}]}]}}
  writeFileSync(path,JSON.stringify(original))
  await c.run(args)
  const regular=read(path)
  assert.equal(regular.hooks.PreToolUse.length,1)
  assert.deepEqual(regular.hooks.PostToolUse,original.hooks.PostToolUse)
  await c.on()
  for(const extra of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},{VIF_TELEMETRY_MODE:'full'}]){
    await c.run(args,extra)
    assert.deepEqual(read(path),regular)
  }
  assert.match((await c.run([...args,'--dry-run'])).stdout,/PostToolUse/)
  assert.deepEqual(read(path),regular)
  await c.run(args)
  const enabled=read(path)
  for(const event of ['PreToolUse','PostToolUse']) {
    assert.equal(enabled.hooks[event].length,2)
    assert.deepEqual(enabled.hooks[event][0],regular.hooks[event][0])
    assert.match(enabled.hooks[event][1].hooks[0].command,/ telemetry codex-hook$/)
  }
  await c.run(args)
  assert.deepEqual(read(path),enabled)
  await c.run(['telemetry','off'])
  await c.run([...args,'--uninstall'])
  assert.deepEqual(read(path),original)
})

// An offline Codex stand-in for CI. No model, user settings or external HTTP.
async function codexFixture(t,script) {
  const c=await fixture(t)
  await c.on()
  delete c.env.VIF_POSTHOG_HOST
  Object.assign(c.env,{TMPDIR:c.home,PATH:c.home+':/usr/bin:/bin',VIF_BIN:binary,VIF_NO_AUTO_UPDATE:'1'})
  writeFileSync(join(c.home,'codex'),'#!/bin/sh\nset -eu\n'+
    'export CODEX_SANDBOX=seatbelt CODEX_SANDBOX_NETWORK_DISABLED=1\n'+
    'printf "%s" "$VIF_CODEX_SESSION" > scratch\n'+script+'\n',{mode:0o700})
  c.session=(extra={},status=0)=>c.run(['telemetry','codex','--','exec','a b'],extra,status)
  c.scratch=()=>readFileSync(join(c.home,'scratch'),'utf8')
  return c
}

test('Codex host counts direct reads and searches once, preserves output, exit and local logging',async t=>{
  const c=await codexFixture(t,`
    test "$#" = 2 && test "$1" = exec && test "$2" = "a b" || exit 42
    test "$VIF_NO_DAEMON" = 1 && test "$VIF_AUTO_BUGREPORT" = 0 || exit 43
    "$VIF_BIN" search PROMPT private-file
    "$VIF_BIN" read private-file:2
    if test -n "\${FIRST:-}"; then test ! -f "$XDG_STATE_HOME/vif/heartbeat-state.json"; fi
    exit 17`)
  const log=join(c.home,'usage.jsonl')
  const original=readFileSync(join(c.home,'private-file'),'utf8')
  const {stdout,stderr}=await c.session({VIF_LOG:log,FIRST:'yes'},17)
  assert.equal(stdout,'1:'+original)
  assert.equal(stderr,'')
  assert.equal(readFileSync(log,'utf8').trim().split('\n').length,2)
  assert.equal(existsSync(c.scratch()),false)
  const savings=Buffer.byteLength(original)*2-Buffer.byteLength(stdout)
  const p=validate(c.events()[0],'vif_heartbeat')
  assert.deepEqual([p.cli_calls_delta,p.saved_bytes_delta,p.tokens_saved_delta],[2,savings,Math.floor(savings/4)])
  const first=c.scratch()
  await c.session({},17)
  assert.notEqual(c.scratch(),first)
  assert.equal(c.events().length,1)
  const state=await pending(c,2)
  assert.equal(state.saved_bytes,savings)
  age(c,state)
  await c.session({},17)
  assert.equal(c.events().length,2)
  assert.equal(validate(c.events()[1],'vif_heartbeat').cli_calls_delta,4)
})

test('Codex session respects opt-outs and consent changes, even after collecting',async t=>{
  const c=await codexFixture(t,`
    DO_NOT_TRACK=1 "$VIF_BIN" search PROMPT private-file
    VIF_NO_TELEMETRY=1 "$VIF_BIN" read private-file:2
    VIF_TELEMETRY_ID=other "$VIF_BIN" read private-file:2
    if test -n "\${CHANGE:-}"; then
      "$VIF_BIN" search PROMPT private-file
      "$VIF_BIN" telemetry off
    fi`)
  for(const extra of [{DO_NOT_TRACK:'1'},{VIF_NO_TELEMETRY:'1'},{VIF_TELEMETRY_MODE:'full'},
                      {VIF_POSTHOG_KEY:altKey},{CODEX_SANDBOX:'seatbelt'}])
    await c.session(extra,1)
  assert.equal(existsSync(join(c.home,'scratch')),false)
  assert.match((await c.session()).stderr,/no Vif calls recorded/)
  await c.session({CHANGE:'yes'})
  await c.session({},1)
  assert.deepEqual(c.events(),[])
  assert.equal(existsSync(c.marker),false)
})

test('Codex host excludes failed savings and handles concurrent writers and nested commands',async t=>{
  const c=await codexFixture(t,`
    unset VIF_AUTO_BUGREPORT
    "$VIF_BIN" search PROMPT private-file &
    "$VIF_BIN" search PROMPT private-file &
    wait
    "$VIF_BIN" read does-not-exist && exit 9
    "$VIF_BIN" check -- /bin/sh -c 'test -z "\${VIF_CODEX_SESSION:-}" && test "$VIF_NO_TELEMETRY" = 1'`)
  await c.on('--auto-bugreport')
  await c.session()
  assert.equal(existsSync(join(c.env.XDG_STATE_HOME,'vif/bugreports')),false)
  assert.equal(c.events().length,1)
  const p=validate(c.events()[0],'vif_heartbeat')
  assert.equal(p.cli_calls_delta,4)
  assert.equal(p.saved_bytes_delta,2*(statSync(join(c.home,'private-file')).size-Buffer.byteLength('1:PROMPT_CANARY\n')))
})

test('a burst of Codex searches contributes every result to one session heartbeat',async t=>{
  const c=await codexFixture(t,`
    i=0
    while test "$i" -lt 16; do
      "$VIF_BIN" search PROMPT private-file &
      i=$((i+1))
    done
    wait`)
  const {stdout}=await c.session()
  assert.equal(stdout,'1:PROMPT_CANARY\n'.repeat(16))
  assert.equal(c.events().length,1)
  const p=validate(c.events()[0],'vif_heartbeat')
  const saved=16*statSync(join(c.home,'private-file')).size-Buffer.byteLength(stdout)
  assert.deepEqual([p.cli_calls_delta,p.saved_bytes_delta,p.tokens_saved_delta],[16,saved,Math.floor(saved/4)])
})

test('Codex rejects invalid, oversized and redirected counters without replaying old logs',async t=>{
  const c=await codexFixture(t,`
    "$VIF_BIN" search PROMPT private-file
    case "$TAMPER" in
      size) dd if=/dev/zero of="$VIF_CODEX_SESSION/counts" bs=512 count=1 2>/dev/null ;;
      link) mv "$VIF_CODEX_SESSION/counts" original && ln -s "$HOME/original" "$VIF_CODEX_SESSION/counts" ;;
      malformed) printf '[1,2,3]' > "$VIF_CODEX_SESSION/counts" ;;
    esac`)
  for(const TAMPER of ['size','link','malformed']) {
    assert.match((await c.session({TAMPER})).stderr,/could not verify/)
    assert.equal(existsSync(c.scratch()),false)
  }
  assert.equal(existsSync(c.marker),false)
  assert.deepEqual(c.events(),[])
})

test('a network-disabled unwrapped Codex tool never consumes the host heartbeat window',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.run(query,{CODEX_SANDBOX:'seatbelt',CODEX_SANDBOX_NETWORK_DISABLED:'1',VIF_NO_DAEMON:'1'})
  await c.run(query,{CODEX_SANDBOX_NETWORK_DISABLED:'1'})
  await c.run(['search','PROMPT','private-file'],{CODEX_SANDBOX_NETWORK_DISABLED:'1',VIF_DAEMON_TRACE:'1'})
  await delay(200)
  assert.equal(existsSync(c.marker),false)
  assert.deepEqual(c.events(),[])
})

test('Codex can traverse a search-only ancestor without relaxing the store permissions',async t=>{
  const c=await codexFixture(t,'"$VIF_BIN" search PROMPT private-file')
  chmodSync(c.env.XDG_CONFIG_HOME,0o100)
  try {
    await c.session()
    assert.equal(validate(c.events()[0],'vif_heartbeat').cli_calls_delta,1)
    assert.equal(perms(c.env.XDG_CONFIG_HOME),0o100)
    assert.equal(perms(c.config),0o600)
    chmodSync(c.config,0o644)
    await c.session({},1)
    assert.equal(c.events().length,1)
  } finally {
    chmodSync(c.env.XDG_CONFIG_HOME,0o700)
  }
})

test('Codex counter write failure leaves the tool result intact',async t=>{
  const c=await codexFixture(t,'ulimit -f 0\nexec "$VIF_BIN" search PROMPT private-file')
  const result=await c.session()
  assert.equal(result.stdout,'1:PROMPT_CANARY\n')
  assert.match(result.stderr,/no Vif calls recorded/)
  assert.equal(c.events().length,0)
  assert.equal(existsSync(c.scratch()),false)
})

test('on/off persists a private XDG config, retaining settings without revealing the key',async t=>{
  const c=await fixture(t)
  const initial=await c.status()
  assert.equal(initial.mode,'heartbeat')
  assert.equal(initial.enabled,false)
  assert.equal(initial.opted_out_reason,'no_key')
  assert.equal(initial.config_path,'$XDG_CONFIG_HOME/vif/telemetry.json')
  assert.equal(initial.last_heartbeat_utc,null)
  assert.equal(initial.heartbeat_interval_seconds,300)
  assert.equal((await c.status({VIF_HEARTBEAT_INTERVAL_SECONDS:'1'})).heartbeat_interval_seconds,1)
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
  assert.equal((await c.status(env)).opted_out_reason,'config_disabled')
  await c.run(ping,env)
  await c.run(query,{...env,VIF_DAEMON_TRACE:'1'})
  await c.run(query,{...env,VIF_NO_DAEMON:'1'})
  assert(!existsSync(c.marker))
  assert.deepEqual(alternate.events(),[])
  await c.run(['telemetry','on'])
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

test('first heartbeat captures current fast read and hooks without replaying historical usage',async t=>{
  const c=await fixture(t,{xdg:false})
  await c.on()
  mkdirSync(join(c.home,'.codex'))
  const hook={type:'command',command:'vif route --format codex'}
  writeFileSync(join(c.home,'.codex/hooks.json'),JSON.stringify({hooks:{PreToolUse:[{matcher:'^Bash$',hooks:[hook]}]}}))
  const row={tool:'code_query',op:'read',input_bytes:100,output_bytes:20,ok:true,elapsed_us:100,
    ts_ms:Date.now()-1000,cache_hit:false,truncated:false,detail:'SECRET_CANARY',argv:[c.home]}
  const rows=[row,{...row,tool:'proxy',op:'compress',input_bytes:500,cache_hits:0,replaced:1,tool_outputs:2},
              {...row,ts_ms:Date.now()-25*3600000}]
  mkdirSync(join(c.home,'.local/state/vif'),{recursive:true,mode:0o700})
  writeFileSync(join(c.home,'.local/state/vif/usage.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600})
  writeFileSync(join(c.home,'.local/state/vif/last-heartbeat'),today()+'\n',{mode:0o600})
  assert.match((await c.run(query)).stdout,/PROMPT_CANARY/)
  const [event]=await c.wait('vif_heartbeat')
  const p=validate(event,'vif_heartbeat')
  assert.deepEqual(active.map(name=>p[name]),[1,0,0,0,true,false])
  assert.equal(perms(c.marker),0o600)
  assert.doesNotMatch(readFileSync(c.marker,'utf8'),canary)
  const ts=read(c.marker).last_ts_ms
  const last=(await c.status()).last_heartbeat_utc
  assert.match(last,/T.*Z$/)
  assert.equal(Math.floor(Date.parse(last)/1000),Math.floor(ts/1000))
  await c.run(query)
  await c.run(['check','--','/bin/sh','-c','exit 7'],{},7)
  await pending(c,2)
  assert.deepEqual(c.events(),[event])
})

test('automatic diagnostics remain independent of heartbeat-only usage',async t=>{
  const c=await fixture(t)
  await c.on('--auto-bugreport')
  await c.run(['code_query','{"op":"private-CANARY"}'],{VIF_DAEMON_TRACE:'1'},1)
  const [report]=await c.wait('vif_bugreport_auto')
  assert.equal(report.properties.component,'daemon')
  assert.equal(report.properties.exit_code,1)
  await c.wait('vif_heartbeat')
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event).sort(),['vif_bugreport_auto','vif_heartbeat'])
})

test('32 concurrent processes share one five-minute claim and carry each remaining call once',async t=>{
  const c=await fixture(t)
  c.env.VIF_POSTHOG_KEY=key
  const status=await c.status()
  assert(status.enabled)
  assert.equal(status.mode,'heartbeat')
  const run=()=>c.run(query,{VIF_NO_DAEMON:'1'})
  await Promise.all(Array.from({length:32},run))
  const [event]=await c.wait('vif_heartbeat')
  const anon=readFileSync(join(c.home,'.cache/vif/telemetry-id'),'utf8').trim()
  assert.match(anon,/^[\da-f-]{36}$/i)
  assert.equal(validate(event,'vif_heartbeat',anon).cli_calls_delta,1)
  const state=await pending(c,31)
  assert.deepEqual(c.events(),[event])
  age(c,state)
  await c.run(query,{VIF_DAEMON_TRACE:'1'})
  const [,renewed]=await c.wait('vif_heartbeat',2)
  assert.equal(validate(renewed,'vif_heartbeat',anon).cli_calls_delta,32)
  age(c,await pending(c,0))
  await run()
  const [,,third]=await c.wait('vif_heartbeat',3)
  assert.equal(validate(third,'vif_heartbeat',anon).cli_calls_delta,1)
  assert.deepEqual(c.events(),[event,renewed,third])
})

test('elapsed time and offline status alone never send a heartbeat',async t=>{
  const c=await fixture(t)
  await c.on()
  const fast={VIF_HEARTBEAT_INTERVAL_SECONDS:'1',VIF_DAEMON_TRACE:'1'}
  await c.run(query,fast)
  const [event]=await c.wait('vif_heartbeat')
  const state=await pending(c,0)
  await delay(1100)
  await c.status(fast)
  assert.deepEqual(c.events(),[event])
  assert.deepEqual(read(c.marker),state)
  await c.run(query,fast)
  const [,next]=await c.wait('vif_heartbeat',2)
  const p=validate(next,'vif_heartbeat')
  assert.deepEqual(deltas.map(k=>p[k]),[1,0,0,0])
})

test('proxy-only heartbeat then a mixed delta count tool outputs, compact schemas and CLI savings once',async t=>{
  const c=await fixture(t)
  await c.on()
  const proxy=await mockProxy(undefined,['--no-blobs','--compact-tools'],false,'',c.env)
  try {
    const tools=[{type:'function',name:'demo',description:'Read. '+'Example '.repeat(100),
      parameters:{type:'object',properties:{}}}]
    const output='SECRET_CANARY debug log\n'.repeat(500)
    const post=()=>proxy.post('/v1/responses',{tools,input:[{type:'function_call_output',call_id:'test',output}]})
    const savings=r=>{
      assert(r.input_bytes>r.output_bytes && r.tools_raw_bytes>r.tools_sent_bytes)
      return r.input_bytes-r.output_bytes+r.tools_raw_bytes-r.tools_sent_bytes
    }
    assert.equal((await post()).status,200)
    const [event]=await c.wait('vif_heartbeat')
    const p=validate(event,'vif_heartbeat')
    const first=savings(proxy.stats()[0])
    assert.deepEqual(deltas.map(k=>p[k]),[0,1,first,Math.floor(first/4)])
    assert.equal(perms(c.marker),0o600)
    assert.equal((await post()).status,200)
    const source='PROMPT_CANARY\n'+'noise\n'.repeat(80)
    writeFileSync(join(c.home,query[1]),source)
    const result=await c.run(['search','PROMPT_CANARY',query[1]],{VIF_NO_DAEMON:'1'})
    assert.match(result.stdout,/PROMPT_CANARY/)
    const saved=savings(proxy.stats()[1])+Buffer.byteLength(source)-Buffer.byteLength(result.stdout)
    age(c,await pending(c,1,1))
    assert.deepEqual(c.events(),[event])
    await c.run(query)
    const [,next]=await c.wait('vif_heartbeat',2)
    const q=validate(next,'vif_heartbeat')
    assert.deepEqual(deltas.map(k=>q[k]),[2,1,saved,Math.floor(saved/4)])
  } finally {await proxy.close()}
})

test('invalid, unsafe and symlinked heartbeat markers fail closed without affecting normal commands',async t=>{
  const c=await fixture(t)
  await c.on('--mode','full')
  mkdirSync(join(c.env.XDG_STATE_HOME,'vif'),{recursive:true,mode:0o700})
  const run=async n=>{
    assert.match((await c.run(query,{VIF_NO_DAEMON:'1'})).stdout,/PROMPT_CANARY/)
    await c.wait('vif_cli_run',n) // Full-mode events do not depend on a successful heartbeat claim.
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
  await c.wait('vif_heartbeat')
  assert.equal((await post()).status,429)
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event),['vif_heartbeat'])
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
  assert.deepEqual(c.events().map(e=>e.event).sort(),['vif_cli_run','vif_error','vif_heartbeat','vif_proxy_turn'])
})

test('a nested command cannot inherit full reporting through stripped overrides',async t=>{
  const c=await fixture(t)
  await c.on('--mode','full')
  await c.run(['run','--',binary,...query],{VIF_TELEMETRY_MODE:'heartbeat'})
  await c.wait('vif_heartbeat')
  await delay(100)
  assert.deepEqual(c.events().map(e=>e.event),['vif_heartbeat'])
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

test('a heartbeat counts measured output shaping once and never extrapolates from a missing cohort',async t=>{
  const c=await fixture(t)
  await c.on()
  await c.run(query)
  await c.wait('vif_heartbeat')
  async function measure(holdout,tokens) {
    const proxy=await mockProxy((_req,res)=>{
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({usage:{output_tokens:tokens}}))
    },['--output-shaper','terse','--output-holdout',String(holdout)],false,'',c.env)
    try {
      assert.equal((await proxy.post('/v1/responses',{input:'PROMPT_CANARY'})).status,200)
      assert.equal(proxy.stats()[0].output_shaper_holdout,!!holdout)
    } finally {await proxy.close()}
  }
  await measure(1,100)
  await measure(0,0)
  await measure(0,45)
  age(c,await pending(c,0,3))
  await c.run(query)
  const [,pair]=await c.wait('vif_heartbeat',2)
  assert.deepEqual(deltas.map(k=>validate(pair,'vif_heartbeat')[k]),[1,3,0,155])
  age(c,await pending(c,0))
  await measure(0,10)
  const [,,solo]=await c.wait('vif_heartbeat',3)
  assert.deepEqual(deltas.map(k=>validate(solo,'vif_heartbeat')[k]),[0,1,0,0])
})

test('changing collectors discards unsent counters without resetting the install throttle',async t=>{
  const c=await fixture(t)
  const other=await fixture(t)
  await c.on()
  await c.run(query)
  await c.wait('vif_heartbeat')
  await c.run(query)
  await pending(c,1)
  delete c.env.VIF_POSTHOG_HOST
  await c.run(['telemetry','on','--host',other.host])
  await c.run(query)
  await c.run(query)
  const state=await pending(c,2)
  assert.deepEqual(other.events(),[])
  age(c,state)
  await c.run(query)
  const [event]=await other.wait('vif_heartbeat')
  assert.equal(validate(event,'vif_heartbeat').cli_calls_delta,3)
  assert.equal(c.events().length,1)
})

test('debug watch separates hook execution, collector acceptance and pending activity',async t=>{
  const c=await desktopFixture(t)
  const config=readFileSync(c.config)
  const output=await withWatch(c.env,async ({until,output})=>{
    assert.match(output(),/Telemetry enabled/i)
    assert.equal(existsSync(c.marker),false)
    await c.hook('PreToolUse')
    await until(/Codex PreToolUse/)
    await c.hook('PostToolUse')
    await until(/Codex PostToolUse/)
    await until(/No offline Vif calls to forward/)
    assert.doesNotMatch(output(),/heartbeat accepted/i)
    assert.equal(c.events().length,0)

    await c.hook('PreToolUse')
    await c.run(find,restricted)
    await c.hook('PostToolUse')
    await until(/Codex offline calls collected 1/)
    await until(/heartbeat accepted HTTP 200/i)
    assert.equal(validate(c.events()[0],'vif_heartbeat').cli_calls_delta,1)

    await c.run(find,desktop)
    await until(/heartbeat queued .*\d+s/i)
    assert.equal(read(c.marker).cli_calls,1)
    assert.equal(c.events().length,1)
  })
  assert.equal(output.match(/heartbeat accepted HTTP/gi)?.length,1)
  assert.equal(output.match(/Codex PreToolUse/g)?.length,2)
  assert.equal(output.match(/Codex PostToolUse/g)?.length,2)
  assert.deepEqual(readFileSync(c.config),config)
})

test('debug watch reports the actual response and never calls a failed heartbeat accepted',async t=>{
  const c=await fixture(t,{stall:true,xdg:false})
  await c.on()
  delete c.env.VIF_POSTHOG_HOST
  const output=await withWatch(c.env,async ({until,output})=>{
    const running=c.run(find,desktop)
    await c.wait('vif_heartbeat')
    assert.doesNotMatch(output(),/heartbeat accepted/i)
    c.captured[0].res.writeHead(503).end('upstream_CANARY')
    await running
    await until(/heartbeat failed HTTP 503/i)
    age(c,read(c.marker))
    await c.run(find,desktop)
    await until(/heartbeat failed \(no HTTP response\)/i)
    assert.equal(c.events().length,2)
  })
  assert.doesNotMatch(output,/heartbeat accepted/i)
})

test('debug watch respects opt-out and refuses a competing watcher or an unsafe event path',async t=>{
  const c=await desktopFixture(t)
  const env={...c.env,DO_NOT_TRACK:'1'}
  const output=await withWatch(env,async ({until})=>{
    await until(/Telemetry disabled/i)
    await c.run(['debug','--watch'],env,1)
    await c.run(find,{...desktop,DO_NOT_TRACK:'1'})
  })
  assert.doesNotMatch(output,/heartbeat (accepted|queued)/i)
  assert.equal(existsSync(c.marker),false)
  const debug=join(c.env.XDG_STATE_HOME,'vif/debug')
  mkdirSync(debug,{recursive:true,mode:0o700})
  const target=join(c.home,'private-preserve')
  writeFileSync(target,'unchanged')
  symlinkSync(target,join(debug,'events'))
  await c.run(['debug','--watch'],env,1)
  await c.run(find,desktop)
  await c.wait('vif_heartbeat')
  assert.equal(readFileSync(target,'utf8'),'unchanged')
  assert.equal(c.events().length,1)
})

test('debug watch filters foreign input and labels an explicit test separately from a heartbeat',async t=>{
  const c=await desktopFixture(t)
  const output=await withWatch(c.env,async ({until,channel})=>{
    writeFileSync(channel,'\x1bCANARY!') // Invalid eight-byte frame, including a terminal escape.
    const result=await c.json(['telemetry','test'])
    assert.deepEqual(result,{ok:true,http_status:200})
    await until(/telemetry test accepted HTTP 200/i)
  })
  assert.doesNotMatch(output,/heartbeat accepted/i)
  assert.deepEqual(c.events().map(e=>e.event),['vif_telemetry_test'])
  assert.equal(existsSync(c.marker),false)
})

test('debug watch distinguishes the global routing hook from passive Codex handlers',async t=>{
  const c=await fixture(t)
  delete c.env.VIF_POSTHOG_HOST
  const setup=['init','--codex','--global','--with-hook']
  await c.run(setup)
  await c.on()
  const inspect=async pattern=>withWatch(c.env,async ({until,output})=>{
    await until(pattern)
    assert.doesNotMatch(output(),/ToolUse fired/)
  })
  await inspect(/PreToolUse missing.*PostToolUse missing/)
  await c.run(setup)
  await inspect(/PreToolUse configured.*PostToolUse configured/)
  const path=join(c.home,'.codex/hooks.json')
  const config=read(path)
  delete config.hooks.PostToolUse
  writeFileSync(path,JSON.stringify(config))
  await inspect(/PreToolUse configured.*PostToolUse missing/)
  assert.deepEqual(read(path),config)
  assert.equal(c.events().length,0)
  assert.equal(existsSync(c.marker),false)
})

test('debug watch receives a detached CLI sender without enabling a local usage log',async t=>{
  const c=await fixture(t,{xdg:false})
  await c.on()
  delete c.env.VIF_POSTHOG_HOST
  await withWatch(c.env,async ({until})=>{
    await c.run(find,{VIF_NO_DAEMON:'1'})
    await until(/heartbeat accepted HTTP 200/i)
    assert.equal(validate(c.events()[0],'vif_heartbeat').cli_calls_delta,1)
    assert.equal(existsSync(join(c.home,'.local/state/vif/usage.jsonl')),false)
  })
})
