import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile, execFileSync, spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {createServer} from 'node:http'
import {connect} from 'node:net'
import {setTimeout as delay} from 'node:timers/promises'
import {once} from 'node:events'
import {dirname, join} from 'node:path'
import {chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync, symlinkSync, existsSync} from 'node:fs'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  // macOS has only 104 bytes for a socket pathname, including the engine revision.
  const home=mkdtempSync('/tmp/vif-diag-')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd=join(home,'project'), log=join(home,'events.jsonl')
  mkdirSync(cwd)
  const env={HOME:home,PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:join(home,'sock'),VIF_DAEMON_IDLE:'2',VIF_LOG:log}
  const options={cwd,env,encoding:'utf8',timeout:cliTimeout(5000),stdio:['pipe','pipe','pipe']}
  const run=(...args)=>execFileSync(binary,args,options)
  const check=()=>JSON.parse(run('doctor','--json'))
  const stats=(...args)=>JSON.parse(run('stats','--json',...args))
  return {cwd,home,log,env,options,run,check,stats}
}

function byName(report) {
  return Object.fromEntries(report.checks.map(item=>[item.name,item]))
}

test('doctor on a fresh standalone install treats optional features as information',t=>{
  const {env,home,run,check}=fixture(t)
  env.VIF_NO_DAEMON='1'
  delete env.VIF_LOG
  const r=check(), checks=byName(r)
  assert.equal(r.status,'PASS')
  assert.equal(r.ok,true)
  assert.equal(r.build_id,run('--build-id').trim())
  for (const name of ['vif','vifd']) {
    assert.equal(checks[name].status,'PASS')
    assert.equal(checks[name].build_id,r.build_id)
    assert.equal(checks[name].version,r.version)
  }
  for (const name of ['socket','codex.instructions','claude.instructions','codex.hook','claude.hook','proxy','blobs','usage']) {
    assert.equal(checks[name].status,'INFO',name)
    assert.equal(checks[name].fix,undefined)
  }
  assert.doesNotMatch(run('doctor'),/WARN|FAIL/)
  // Docker's x86_64 emulator can create ~/.cache/rosetta on process launch.
  for (const dir of ['.local','.cache/vif','.codex','.claude','sock']) assert(!existsSync(join(home,dir)))
})

test('a lone launcher reports the missing engine without inventing a release',t=>{
  const {home,options}=fixture(t)
  const launcher=join(home,'vif')
  copyFileSync(binary,launcher)
  assert.throws(()=>execFileSync(launcher,['--build-id'],options),e=>e.status===127)
  assert.throws(()=>execFileSync(launcher,['doctor','--json'],options),e=>{
    const report=JSON.parse(e.stdout)
    assert.equal(e.status,1)
    assert.equal(report.status,'FAIL')
    assert.equal(byName(report).vifd.status,'FAIL')
    assert.equal(report.version,'unknown')
    assert.equal(report.build_id,'unknown')
    return true
  })
  copyFileSync(launcher,join(home,'vifd'))
  assert.throws(()=>execFileSync(launcher,['--version'],options),e=>e.status===127)
})

test('doctor fails on a missing, wrong-version or mismatched-build launcher without executing it',t=>{
  const {home,options,env}=fixture(t)
  env.VIF_NO_DAEMON='1'
  const engine=join(home,'vifd'),launcher=join(home,'vif')
  copyFileSync(join(dirname(binary),'vifd'),engine)
  const failed=()=>assert.throws(()=>execFileSync(engine,['doctor','--json'],options),e=>{
    assert.equal(e.status,1)
    const r=JSON.parse(e.stdout), checks=byName(r)
    assert.equal(r.status,'FAIL')
    assert.equal(checks.vif.status,'FAIL')
    assert.equal(checks.vifd.status,'PASS')
    assert.match(checks.vif.fix,/Reinstall/)
    return true
  })
  failed()
  for (const tag of ['vif-client:','vif-build:']) {
    const buf=readFileSync(binary),pos=buf.indexOf(tag)
    assert(pos>=0)
    const i=pos+tag.length
    buf[i]=buf[i]===48 ? 49 : 48
    writeFileSync(launcher,buf,{mode:0o700})
    failed()
  }
})

test('doctor reads actual binary metadata, pings a live worker and finds both project and global init hooks', async t=>{
  const {home,log,env,run,check}=fixture(t)
  const before=check()
  assert.equal(before.ok,true)
  const checks=byName(before)
  for (const name of ['vif','vifd']) {
    assert.equal(checks[name].status,'PASS')
    assert.equal('vif '+checks[name].version,run('--version').trim())
    assert.match(checks[name].arch,/^(arm64|x86_64)$/)
    assert(Array.isArray(checks[name].libraries))
    assert(checks[name].bytes>0)
  }
  if (process.platform==='darwin') assert.deepEqual(checks.vif.libraries.filter(name=>process.env.VIF_TEST_SANITIZED!=='1'||!name.startsWith('libclang_rt.')),['libSystem.B.dylib'])
  assert.equal(checks.socket.status,'INFO')
  assert.equal(checks.usage.status,'INFO')
  assert(!existsSync(env.VIF_DAEMON_DIR))
  assert(!existsSync(log))
  assert.match(run('doctor'),/INFO.*vif init --codex/)
  run('init','--codex','--project','--with-hook')
  run('init','--claude','--global','--with-hook')
  env.VIF_BLOB_DIR=join(home,'blobs')
  mkdirSync(env.VIF_BLOB_DIR,{mode:0o700})
  writeFileSync(join(env.VIF_BLOB_DIR,'0123456789abcdef.txt'),'abc',{mode:0o600})
  symlinkSync(binary,join(env.VIF_BLOB_DIR,'skip.txt'))
  writeFileSync(log,'',{mode:0o600})
  // A route command may fall back to standalone execution. Own the worker
  // and wait for its listener instead of relying on a two-second idle window.
  const path=run('daemon','path').trim()
  const worker=spawn(join(dirname(binary),'vifd'),['--daemon'],{
    cwd:home,env:{...env,VIF_DAEMON_IDLE:'30'},stdio:['ignore','ignore','inherit']
  })
  const closed=once(worker,'close')
  let after
  try {
    const deadline=performance.now()+10000
    for (;;) {
      const socket=connect(path)
      try { await once(socket,'connect'); break }
      catch (error) {
        if (!['ENOENT','ECONNREFUSED'].includes(error.code) || worker.exitCode!==null ||
            worker.signalCode!==null || performance.now()>=deadline) throw error
        await delay(20)
      } finally { socket.destroy() }
    }
    after=byName(check())
    assert.equal(after.socket.pid,worker.pid,JSON.stringify(after.socket))
  } finally {
    if (worker.exitCode===null && worker.signalCode===null) worker.kill()
    assert.deepEqual(await closed,[null,'SIGTERM'])
  }
  for (const id of ['codex.instructions','claude.instructions','codex.hook','claude.hook','blobs','usage','socket'])
    assert.equal(after[id].status,'PASS',JSON.stringify(after[id]))
  assert(after.socket.ping_us>=0)
  assert.equal(after.blobs.bytes,3)
  assert.equal(after.blobs.files,1)
  env.VIF_NO_DAEMON='1'
  assert.match(byName(check()).socket.detail,/Direct/)
})

async function localProxy(t,service='vif-proxy',version) {
  let calls=0
  const server=createServer((req,res)=>{
    ++calls
    assert.equal(req.method,'GET')
    assert.equal(req.url,'/_vif/health')
    assert.equal(req.headers.authorization,undefined)
    assert.equal(req.headers['x-api-key'],undefined)
    const body=JSON.stringify({service,version,ignored:'never_print'})
    res.writeHead(200,{'Content-Length':Buffer.byteLength(body)})
    res.end(body)
  })
  server.listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await once(server,'listening')
  return {url:'http://127.0.0.1:'+server.address().port,calls:()=>calls}
}

async function proxyCheck(options) {
  const {stdout,stderr}=await promisify(execFile)(binary,['doctor','--json'],options)
  assert.doesNotMatch(stdout+stderr,/never_print|Bearer|api_key|auth_token/)
  return byName(JSON.parse(stdout)).proxy
}

test('doctor checks VIF_PROXY_URL via loopback and never echoes configuration secrets', async t=>{
  const {options,env,cwd,home,run}=fixture(t)
  const proxy=await localProxy(t)
  env.VIF_PROXY_URL=proxy.url+'/api/v1'
  mkdirSync(join(home,'.codex'))
  writeFileSync(join(home,'.codex/config.toml'),'[model_providers.other]\nbase_url="'+proxy.url+'"')
  mkdirSync(join(cwd,'.claude'))
  writeFileSync(join(cwd,'.claude/settings.json'),'{"secret":"never_print"')
  const {stdout}=await promisify(execFile)(binary,['doctor','--json'],options)
  const checks=byName(JSON.parse(stdout))
  assert.equal(checks.proxy.status,'PASS')
  assert.equal(checks.proxy.source,'VIF_PROXY_URL')
  assert.equal(checks['claude.hook'].status,'WARN')
  assert.doesNotMatch(stdout,/never_print/)
  env.VIF_PROXY_URL='https://never_print.invalid'
  assert.throws(()=>run('doctor','--json'),e=>e.status===1 && !e.stdout.includes('never_print') &&
    byName(JSON.parse(e.stdout)).proxy.status==='FAIL')
  assert.equal(proxy.calls(),1)
})

test('doctor suggests an idle restart only for an older healthy proxy',async t=>{
  const {options,env,run}=fixture(t)
  const installed=run('--version').trim().split(' ')[1]
  for (const version of ['0.0.1',installed,'100.0.0','1..2']) {
    env.VIF_PROXY_URL=(await localProxy(t,'vif-proxy',version)).url
    const check=await proxyCheck(options)
    assert.equal(check.status,'PASS')
    assert.equal(check.detail.includes('restart when idle'),version==='0.0.1')
    if (version==='0.0.1') assert(check.detail.includes('installed '+installed))
  }
})

test('doctor discovers a local Codex model provider, deduplicates ports, and falls back to Claude',async t=>{
  const {options,home}=fixture(t)
  const unrelated=await localProxy(t,'other-service'), codex=await localProxy(t), claude=await localProxy(t)
  for (const agent of ['.codex','.claude']) mkdirSync(join(home,agent))
  const toml=join(home,'.codex/config.toml'), settings=join(home,'.claude/settings.json')
  const codexConfig=[
    '[model_providers.remote]','base_url="https://never_print.invalid/v1"',
    '[model_providers.other]','base_url="'+unrelated.url+'/v1"',
    '[model_providers.duplicate]',"base_url = '"+unrelated.url.replace('127.0.0.1','localhost')+"/api/v1'",
    '[model_providers."never_print"]  # primary','api_key = "never_print"',
    '  base_url = "'+codex.url+'/api/v1"  # never_print',
  ]
  writeFileSync(toml,codexConfig.join('\r\n'))
  writeFileSync(settings,JSON.stringify({env:{ANTHROPIC_BASE_URL:claude.url,ANTHROPIC_API_KEY:'never_print'}}))
  const first=await proxyCheck(options)
  assert.equal(first.status,'PASS')
  assert.match(first.source,/\.codex\/config\.toml/)
  assert.deepEqual([unrelated.calls(),codex.calls(),claude.calls()],[1,1,0])
  writeFileSync(toml,codexConfig.slice(0,6).join('\n'))
  for (const obj of [{env:{ANTHROPIC_BASE_URL:claude.url}},{ANTHROPIC_BASE_URL:claude.url+'/v1/'}]) {
    writeFileSync(settings,JSON.stringify(obj))
    const result=await proxyCheck(options)
    assert.equal(result.status,'PASS')
    assert.match(result.source,/\.claude\/settings\.json/)
  }
  assert.equal(claude.calls(),2)
})

test('doctor ignores project URLs, comments, multiline examples, unsafe hosts, credentials and malformed settings',async t=>{
  const {options,home,cwd}=fixture(t)
  const {url,calls}=await localProxy(t)
  for (const root of [home,cwd]) for (const dir of ['.codex','.claude']) mkdirSync(join(root,dir))
  const local='[model_providers.local]\nbase_url = "'+url+'"'
  writeFileSync(join(cwd,'.codex/config.toml'),local)
  writeFileSync(join(cwd,'.claude/settings.json'),JSON.stringify({env:{ANTHROPIC_BASE_URL:url}}))
  const toml=join(home,'.codex/config.toml'), settings=join(home,'.claude/settings.json')
  writeFileSync(toml,[
    'notes = """',local,'"""',"other = '''",local,"'''",
    '# '+local.replace('\n',' '),'[model_providers.nested.headers]','base_url = "'+url+'"',
    '[model_providers.nested]','# base_url = "'+url+'"','[other]','base_url = "'+url+'"',
    ...[url+'?auth_token=never_print',url+'/v1#never_print',url+'@never_print.invalid',
      url.replace('127.0.0.1','127.0.0.1.never_print.invalid'),url.replace('127.0.0.1','never_print@127.0.0.1'),
      url.replace('http:','https:'),url+'/arbitrary',url+'\\"never_print'].map((u,i)=>
      '[model_providers.bad'+i+']\nbase_url="'+u+'"')
  ].join('\n'))
  writeFileSync(settings,'{"env":{"ANTHROPIC_BASE_URL":"'+url+'"},"auth_token":"never_print"')
  assert.equal((await proxyCheck(options)).status,'WARN')
  rmSync(toml)
  symlinkSync(join(cwd,'.codex/config.toml'),toml)
  writeFileSync(settings,JSON.stringify({env:{ANTHROPIC_BASE_URL:[url]},other:{ANTHROPIC_BASE_URL:url}}))
  assert.equal((await proxyCheck(options)).status,'WARN')
  assert.equal(calls(),0)
})

test('doctor warns on invalid or unreadable settings and hook files without echoing their contents',t=>{
  const {home,check}=fixture(t)
  mkdirSync(join(home,'.codex'))
  const hooks=join(home,'.codex/hooks.json'), settings=join(home,'.codex/config.toml')
  writeFileSync(settings,'[model_providers.local]\nbase_url = "never_print')
  for (const data of ['', '{"hooks":null}', '{"hooks":{"PreToolUse":[{"hooks":42}]}}']) {
    writeFileSync(hooks,data)
    const r=check()
    assert.equal(r.status,'WARN')
    assert.equal(byName(r)['codex.hook'].status,'WARN')
    assert.equal(byName(r).proxy.status,'WARN')
    assert.doesNotMatch(JSON.stringify(r),/never_print/)
  }
  writeFileSync(hooks,'{}')
  chmodSync(hooks,0)
  assert.equal(byName(check())['codex.hook'].status,'WARN')
})

test('doctor warns on exposed usage or blob files and directories without changing permissions',t=>{
  const {home,env,log,check}=fixture(t)
  const dir=env.VIF_BLOB_DIR=join(home,'blobs'),file=join(dir,'0123456789abcdef.txt')
  mkdirSync(dir,{mode:0o700})
  writeFileSync(file,'test')
  writeFileSync(log,'')
  for (const path of [file,log]) chmodSync(path,0o644)
  const r=check()
  assert.equal(r.status,'WARN')
  assert.equal(byName(r).blobs.status,'WARN')
  assert.equal(byName(r).usage.status,'WARN')
  for (const path of [file,log]) {
    assert.equal(statSync(path).mode&0o777,0o644)
    chmodSync(path,0o600)
  }
  assert.equal(check().status,'PASS')
  chmodSync(dir,0o755)
  assert.equal(byName(check()).blobs.status,'WARN')
  assert.equal(statSync(dir).mode&0o777,0o755)
})

test('doctor identifies unsafe directories, broken init markers and redirected usage logs without changing them',t=>{
  const {cwd,env,log,run}=fixture(t)
  env.VIF_BLOB_DIR=join(cwd,'invalid')
  writeFileSync(env.VIF_BLOB_DIR,'not a directory')
  writeFileSync(join(cwd,'AGENTS.md'),'<!-- BEGIN vif -->\nmissing end marker')
  symlinkSync(binary,log)
  assert.throws(()=>run('doctor','--json'),error=>{
    const r=JSON.parse(error.stdout), checks=byName(r)
    assert.equal(error.status,1)
    assert.equal(r.ok,false)
    assert.equal(checks['codex.instructions'].status,'WARN')
    assert.equal(checks.blobs.status,'WARN')
    assert.equal(checks.usage.status,'FAIL')
    for (const c of r.checks) if (['WARN','FAIL'].includes(c.status)) assert.match(c.fix,/^[^\n]+$/)
    return true
  })
  assert.throws(()=>run('doctor','--days','1'),/Expected doctor/)
})

const day=86400000
const now=Date.now()
const event=(overrides={})=>({tool:'code_query',op:'read',ts_ms:now,ok:true,elapsed_us:120,
  input_bytes:1000,output_bytes:400,cache_hit:false,truncated:false,...overrides})
const proxy=(overrides={})=>event({kind:'proxy',tool:'proxy',op:'compress',replaced:2,tool_outputs:3,
  cache_hits:1,cache_hit:true,truncated:true,...overrides})
const write=(log,...rows)=>writeFileSync(log,rows.map(r=>JSON.stringify(r)+'\n').join(''))

test('doctor reports the same estimated savings as stats with a separate byte reduction and no raw data',t=>{
  const {log,stats,check,run}=fixture(t)
  write(log,event({prompt:'never_print'}),proxy({tools_raw_bytes:2000,tools_sent_bytes:500,
    output_shaper_mode:'terse',output_shaper_holdout:false,output_tokens:20}),
    proxy({output_shaper_mode:'terse',output_shaper_holdout:true,output_tokens:50}))
  chmodSync(log,0o600)
  const {usage}=byName(check())
  assert.equal(usage.status,'PASS')
  assert.equal(usage.bytes,statSync(log).size)
  assert.equal(usage.estimated_tokens_saved,stats().savings.combined_estimated_tokens)
  assert.equal(usage.proxy_turns,2)
  assert.equal(usage.byte_reduction_pct,66)
  assert.match(run('doctor'),/855 tokens saved · 66\.0% fewer bytes · 2 proxy turns/)
  assert.doesNotMatch(run('doctor','--json'),/never_print|\x1b/)
  write(log,event({input_bytes:0,output_bytes:80}))
  assert.equal(byName(check()).usage.byte_reduction_pct,undefined)
  assert.match(run('doctor'),/20 extra tokens · 0 proxy turns/)
  write(log,{prompt:'never_print'})
  assert.equal(byName(check()).usage.estimated_tokens_saved,undefined)
})

test('doctor aligns labels and colors only terminal output unless NO_COLOR is set',t=>{
  const {options,env,run}=fixture(t)
  env.VIF_NO_DAEMON='1'
  const plain=run('doctor')
  assert.doesNotMatch(plain,/\x1b/)
  const cols=plain.trimEnd().split('\n').map(line=>line.match(/^(PASS|INFO)  \S+ +/)[0].length)
  assert.equal(new Set(cols).size,1)
  if (!existsSync('/usr/bin/python3')) return
  // Drain concurrently. A small terminal queue can fill before doctor exits.
  const tty=()=>execFileSync('/usr/bin/python3',['-B','-c',`
import os,pty,select,subprocess,sys
m,s=pty.openpty()
proc=subprocess.Popen(sys.argv[1:],stdout=s)
# Darwin can discard unread bytes when the last slave closes. Keep ours
# until the child has exited and the master has no more data to read.
while True:
    exited=proc.poll() is not None
    if not select.select([m],[],[],0 if exited else .025)[0]:
        if exited: break
        continue
    data=os.read(m,8192)
    if not data: break
    sys.stdout.buffer.write(data)
os.close(s)
os.close(m)
sys.exit(proc.wait())
`,
    binary,'doctor'],options).replaceAll('\r\n','\n')
  const colored=tty()
  assert.match(colored,/\x1b\[32mPASS\x1b\[0m/)
  assert.match(colored,/\x1b\[36mINFO\x1b\[0m/)
  assert.equal(colored.replaceAll(/\x1b\[\d+m/g,''),plain)
  env.NO_COLOR='1'
  assert.equal(tty(),plain)
})

test('stats separates real reported tokens and cost from byte estimates, tracks drift and partial provider coverage', t=>{
  const {log,run,stats}=fixture(t)
  write(log,event(),event({tool:'run',op:'git-diff',elapsed_us:240}),
    proxy({input_tokens:200,cached_tokens:100,output_tokens:11,cost:0.02,prefix_drift:'tools_changed'}),
    proxy({prompt_tokens:800,prompt_tokens_details:{cached_tokens:700},completion_tokens:49,cost:0.01,prefix_drift:'tools_changed'}),
    proxy({input_tokens:600,cost:0,elapsed_us:400,prefix_drift:'early_message_mutated'}),
    proxy({ok:false,elapsed_us:1000,output_bytes:0,prefix_drift:'never_print\x1b[2J'}))
  const {cli,proxy:p,history,by_cmd}=stats('--history','2','--by-cmd')
  assert.equal(cli.calls,2)
  assert.equal(cli.p50_ms,0.18)
  assert.equal(cli.p95_ms,0.24)
  assert.equal(cli.estimated_tokens_saved,300)
  assert.equal(by_cmd['run:git-diff'].calls,1)
  assert.equal(by_cmd['code_query:read'].input_bytes,1000)
  assert.equal(history.length,2)
  assert.equal(history[1].ok,false)
  assert.equal(p.requests,4)
  assert.equal(p.errors,1)
  assert.equal(p.p50_overhead_us,260)
  assert.equal(p.input_tokens,1600)
  assert.equal(p.cached_tokens,800)
  assert.equal(p.output_tokens,60)
  assert.equal(p.kv_hit_pct,80)
  assert.equal(p.cost,0.03)
  assert.deepEqual(p.reported,{input:3,cached:2,output:2,cost:3})
  assert.equal(p.bytes_pruned,1800)
  assert.deepEqual(p.prefix_drift,{tools_changed:2,early_message_mutated:1})
  const out=run('stats','--by-cmd')
  assert.match(out,/Provider-reported tokens/)
  assert.match(out,/KV hit 80\.0%/)
  assert.match(out,/Cost \$0\.030 \(3\/4\)/)
  // Two complete provider reports (1060 tokens, $0.03) price 750 potential
  // tokens. Neither the partial input-only row nor the failure sets the rate.
  assert.match(out,/Est\. saved ~\$0\.021\b/)
  assert.match(out,/2\/4 requests priced/)
  assert.match(out,/tools_changed 2/)
  assert.doesNotMatch(out,/never_print|\x1b/)
  assert.doesNotMatch(run('stats','--json'),/never_print/)
})

test('stats keeps schema byte pairs separate from tool outputs and excludes failed requests',t=>{
  const {log,run,stats}=fixture(t)
  write(log,proxy(),proxy({tools_raw_bytes:950000,tools_sent_bytes:150000}),
    proxy({tools_raw_bytes:200,tools_sent_bytes:200}),proxy({tools_raw_bytes:100}),
    proxy({tools_raw_bytes:100,tools_sent_bytes:-2}),
    proxy({ok:false,tools_raw_bytes:99999,tools_sent_bytes:0}))
  const {proxy:p,daily}=stats('--daily')
  assert.deepEqual([p.tools_raw_bytes,p.tools_sent_bytes,p.tools_saved_bytes,p.tools_samples],
    [950200,150200,800000,2])
  assert.equal(p.bytes_pruned,5*600)
  assert.equal(p.estimated_tokens_saved,750)
  assert.deepEqual(daily[0].proxy,p)
  assert.match(run('stats'),/Tool schemas +950200 → 150200 B +800000 B saved +2\/5 measured/)
  write(log,proxy())
  assert.equal(stats().proxy.tools_saved_bytes,null)
  assert.doesNotMatch(run('stats'),/Tool schemas/)
})

test('stats counts recall separately and compares provider-reported output per successful request', t=>{
  const {log,run,stats}=fixture(t)
  const shaped=fields=>proxy({output_shaper_mode:'terse',output_shaper_holdout:false,...fields})
  write(log,proxy({output_tokens:999}),shaped({recalled_blobs:2,recalled_bytes:1200,output_tokens:0}),
    shaped({completion_tokens:9}),shaped({output_tokens:30}),shaped({output_shaper_holdout:true,output_tokens:12}),
    shaped({output_shaper_mode:'concise',output_shaper_holdout:true,output_tokens:17}),
    shaped({output_shaper_holdout:true}),shaped({output_shaper_mode:'off',output_tokens:999}),
    shaped({output_shaper_holdout:'unknown',output_tokens:999,recalled_blobs:-1,recalled_bytes:300}),
    shaped({ok:false,output_tokens:999,recalled_blobs:1,recalled_bytes:100}))
  const {proxy:p,daily}=stats('--daily')
  assert.deepEqual(p.output_shaper_tokens,{
    shaped:{count:3,median:9,mean:13},holdout:{count:2,median:14.5,mean:14.5}})
  assert.equal(p.recalled_blobs,3)
  assert.equal(p.recalled_bytes,1300)
  assert.equal(p.bytes_pruned,9*600)
  assert.deepEqual(daily[0].proxy,p)
  const out=run('stats')
  assert.match(out,/Recall +3 blobs +1300 B/)
  assert.match(out,/Gross savings exclude recall/)
  assert.match(out,/Shaped +n=3 +median 9\.0 +mean 13\.0/)
  assert.match(out,/Holdout +n=2 +median 14\.5 +mean 14\.5/)
  write(log,proxy({output_tokens:5}))
  assert.doesNotMatch(run('stats'),/Recall|Shaped|Holdout/)
})

test('stats reports four signed layers once and prices only a hypothetical combined saving', t=>{
  const {log,run,stats,env}=fixture(t)
  const shaped=fields=>proxy({output_shaper_mode:'terse',output_shaper_holdout:false,...fields})
  write(log,event(),
    shaped({input_tokens:90,output_tokens:10,cost:.10,tools_raw_bytes:800,tools_sent_bytes:400}),
    shaped({input_tokens:70,output_tokens:30,cost:.10,tools_raw_bytes:800,tools_sent_bytes:400}),
    shaped({output_shaper_holdout:true,prompt_tokens:120,completion_tokens:80,cost:.20}),
    shaped({ok:false,input_tokens:1000,output_tokens:999,cost:5,tools_raw_bytes:9999,tools_sent_bytes:0}))
  const {savings,daily}=stats('--daily')
  // Holdout mean 80 minus shaped mean 20, across two shaped requests.
  assert.deepEqual(savings,{bytes_per_token:4,cli_tokens:150,proxy_tool_output_tokens:450,
    proxy_schema_tokens:200,output_shaper_tokens:120,combined_estimated_tokens:920,
    priced_requests:3,blended_usd_per_million_tokens:1000,estimated_usd_if_billed:.92})
  assert.deepEqual(daily[0].savings,savings)
  const out=run('stats')
  assert.match(out,/CLI scans 150 +Proxy outputs 450 +Schemas 200 +Output shaper 120/)
  assert.match(out,/Combined 920/)
  assert.match(out,/Est\. saved ~\$0\.92 +if all tokens were billed/)
  assert.match(out,/\$1000\.00\/M blended input \+ output/)
  env.COLUMNS='42'
  assert.ok(run('stats').split('\n').every(s=>[...s].length<=42))

  write(log,shaped({input_bytes:400,input_tokens:10,output_tokens:20,cost:.03,tools_raw_bytes:4,tools_sent_bytes:8}),
            shaped({input_bytes:400,output_shaper_holdout:true,output_tokens:0}))
  const loss=stats().savings
  assert.equal(loss.cli_tokens,null)
  assert.equal(loss.proxy_schema_tokens,-1)
  assert.equal(loss.output_shaper_tokens,-20)
  assert.equal(loss.combined_estimated_tokens,-21)
  assert.match(run('stats'),/Est\. extra ~\$0\.021/)
  write(log,shaped({input_tokens:100,output_tokens:10}),proxy({cost:1}))
  const partial=stats().savings
  assert.equal(partial.output_shaper_tokens,null)
  assert.equal(partial.proxy_schema_tokens,null)
  assert.equal(partial.combined_estimated_tokens,300)
  assert.equal(partial.estimated_usd_if_billed,null)
  assert.equal(partial.blended_usd_per_million_tokens,null)
  assert.match(run('stats'),/Shaper needs both groups/)
})

test('stats rounds USD by magnitude and computes savings from unrounded reported data', t=>{
  const {log,run,stats}=fixture(t)
  for (const [cost,usd] of [[3.09580117,'$3.10'],[.1,'$0.10'],[.06191,'$0.062'],[.01,'$0.010'],
    [.00422,'$0.0042'],[.000021,'$0.0000'],[0,'$0.00']]) {
    write(log,proxy({cost,input_tokens:150,output_tokens:0}))
    const out=run('stats','--daily')
    assert.deepEqual(out.match(/Cost \$[\d.]+/g),Array(2).fill('Cost '+usd))
    assert.deepEqual(out.match(/Est\. saved ~\$[\d.]+/g)??[],cost?Array(2).fill('Est. saved ~'+usd):[])
    assert.equal(stats().proxy.cost,cost)
  }
  // One byte pruned represents a quarter of a token, even if displayed as zero.
  write(log,proxy({cost:3.09580117,input_tokens:100,output_tokens:0,output_bytes:999}))
  assert.match(run('stats'),/Est\. saved ~\$0\.0077\b/)
  for (const row of [{input_tokens:10,output_tokens:1},{cost:1},{cost:1,input_tokens:0,output_tokens:1},
    {cost:1,input_tokens:10},{cost:1,output_tokens:10},
    {cost:1,input_tokens:10,output_tokens:1,output_bytes:1000},{cost:1,input_tokens:10,output_tokens:1,ok:false}]) {
    write(log,proxy(row))
    assert.doesNotMatch(run('stats','--daily'),/Est\. saved/)
  }
})

test('stats filters by UTC calendar day, groups command summaries and leaves missing usage unknown', t=>{
  const {log,run,stats}=fixture(t)
  write(log,event({ts_ms:now-4*day}),event({ts_ms:now-day,tool:'filter',op:'docker-logs'}),
    event({tool:'bypass',op:'passthrough'}),proxy())
  const result=stats('--days','2','--daily','--by-cmd','--history','0')
  assert.deepEqual(result.daily.map(r=>r.date),[now-day,now].map(n=>new Date(n).toISOString().slice(0,10)))
  assert.equal(result.cli.calls,2)
  assert.deepEqual(result.history,[])
  assert.equal(result.daily[0].proxy.requests,0)
  assert.equal(result.daily[1].proxy.requests,1)
  assert.equal(result.by_cmd['filter:docker-logs'].calls,1)
  assert.equal(result.by_cmd['bypass:passthrough'].calls,1)
  for (const name of ['input_tokens','cached_tokens','output_tokens','cost','kv_hit_pct'])
    assert.equal(result.proxy[name],null)
  assert.equal(stats('--days','1').cli.calls,1)
  assert.equal(stats().cli.calls,3)
  assert.match(run('stats','--daily'),/Daily · UTC/)
  assert.throws(()=>stats('--days','0'),/Invalid --days/)
  assert.throws(()=>stats('--history','-1'),/Invalid --history/)
})
