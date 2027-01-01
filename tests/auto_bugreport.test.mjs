import test from 'node:test'
import {captureKey as key} from './telemetry_fixture.mjs'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
        symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

const secret=['sk','DummyOnly'.repeat(5)].join('-')
const label='demo-device'
const auto='vif_bugreport_auto'
const trigger=['bugreport','--test-auto']
const preview=[...trigger,'--dry-run']
const canary=/private-|DummyOnly|example_test_only|CANARY|\/Users\/|\/tmp\/|\/home\/|\.cpp|Bearer |token=|invalid\.example|127\.0\.0\.1|\/bin\/sh/
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const permissions=file=>statSync(file).mode&0o777

async function until(message,condition) {
  const deadline=performance.now()+8000
  do {
    const result=await condition()
    if(result)return result
    await delay(20)
  } while(performance.now()<deadline)
  assert.fail('Timed out waiting for '+message)
}

// Each client gets a synthetic project, private HOME, scoped daemon socket
// and a loopback receiver. No inherited telemetry or provider configuration.
async function fixture(t,{remote=false,xdg=true,reply}={}) {
  const home=mkdtempSync('/tmp/vif-private-')
  const cwd=join(home,'private-project')
  const state=xdg?join(home,'state'):join(home,'.local/state')
  const dir=join(state,'vif/bugreports')
  const log=join(home,'private-log.jsonl')
  const file='private-source.cpp'
  mkdirSync(cwd)
  writeFileSync(join(cwd,file),'CODE_CANARY\n'+secret+'\n')
  const captures=[]
  const server=createServer(async(req,res)=>{
    const parts=[]
    for await(const chunk of req)parts.push(chunk)
    const body=JSON.parse(Buffer.concat(parts).toString())
    captures.push({url:req.url,method:req.method,headers:req.headers,body})
    if(reply)reply(body,res)
    else res.end('{"status":1}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const proxies=[]
  t.after(async()=>{
    // A capture reaches the server just before the worker records its
    // acknowledgement. Drain workers before removing their ledger.
    for(const proxy of proxies) await proxy.close()
    server.closeAllConnections()
    server.close()
    rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:20})
  })
  const env={HOME:home,PATH:'/usr/bin:/bin',VIF_AUTO_BUGREPORT:'1',VIF_TELEMETRY_MODE:'full',VIF_LOG:log,
    VIF_DAEMON_DIR:join(home,'socket'),VIF_DAEMON_IDLE:'2',
    VIF_POSTHOG_HOST:'http://127.0.0.1:'+server.address().port,VIF_TELEMETRY_ID:label}
  if(xdg)env.XDG_STATE_HOME=state
  if(remote)env.VIF_POSTHOG_KEY=key
  function run(args,code=0,extra={}) {
    return new Promise((resolve,reject)=>{
      const proc=execFile(binary,args,{cwd,env:{...env,...extra},timeout:cliTimeout(10000)},(err,stdout,stderr)=>{
        if(err?.signal || (err?.code??0)!==code)
          reject(Error('Unexpected '+args[0]+' status '+(err?.signal||err?.code||0)+', expected '+code))
        else resolve({stdout,stderr})
      })
      proc.stdin.end()
    })
  }
  const json=async(...args)=>JSON.parse((await run(...args)).stdout)
  const status=()=>json(['telemetry','status'])
  // The ledger is atomically published. Poll it locally, then verify the
  // public status command once instead of spawning hundreds of processes.
  async function counter(field,expected) {
    const path=join(dir,'.limits')
    await until(field+' = '+expected,()=>existsSync(path)&&read(path)[field]===expected)
    assert.equal((await status())['auto_reports_'+field],expected)
  }
  const fail=code=>run(['check','--','/bin/sh','-c','echo OUTPUT_CANARY >&2; exit '+code,
                         'ARG_CANARY',secret,join(cwd,file)],code)
  const files=()=>existsSync(dir)?readdirSync(dir).filter(f=>/^report-\d{20}\.json$/.test(f)).sort()
    .map(f=>join(dir,f)):[]
  const reports=()=>captures.flatMap(({body})=>body.batch.filter(e=>e.event===auto))
  const waitReports=n=>until(n+' auto events',()=>reports().length>=n&&reports())
  function verifyTraffic(){
    for(const {url,method,headers,body} of captures){
      assert.equal(method,'POST')
      assert.equal(url,'/batch/')
      assert.deepEqual(Object.keys(body).sort(),['api_key','batch'])
      assert.equal(body.api_key,key)
      const {host,...other}=headers
      assert.match(host,/^127\.0\.0\.1:\d+$/)
      assert.doesNotMatch(JSON.stringify([other,body.batch]),canary)
    }
  }
  return {proxies,env,dir,log,file,cwd,run,json,status,counter,fail,files,reports,waitReports,verifyTraffic,server,captures}
}

function verifyAuto(record) {
  assert.equal(record.event,auto)
  assert.deepEqual(Object.keys(record).sort(),['event','properties'])
  const p=record.properties
  assert.deepEqual(Object.keys(p).sort(),['distinct_id','$geoip_disable','$ip','$process_person_profile',
    'vif_version','build_id','os','arch','component','error_class','exit_code','http_status',
    'doctor_summary','stats_summary','recent_error_counts','suppressed_duplicates'].sort())
  assert.equal(p.distinct_id,label)
  assert.equal(p.$geoip_disable,true)
  assert.equal(p.$ip,'0.0.0.0')
  assert.equal(p.$process_person_profile,false)
  assert.match(p.vif_version,/^\d+\.\d+\.\d+/)
  assert.match(p.build_id,/^(?:[a-f0-9]{7,64}|unknown)$/)
  assert.match(p.os,/^(?:macos|linux)$/)
  assert.match(p.arch,/^(?:arm64|x86_64|other)$/)
  assert.match(p.error_class,/^[a-z0-9_]+$/)
  assert.deepEqual(Object.keys(p.doctor_summary).sort(),['fail','failed','pass','warn','warned'])
  const {pass,warn,fail,warned,failed}=p.doctor_summary
  assert.ok(pass>=2)
  assert.equal(warn,warned.length)
  assert.equal(fail,failed.length)
  for(const check of [...warned,...failed])
    assert.match(check,/^(?:vifd?|socket|usage|proxy|blobs|provider\.config|(?:codex|claude)\.(?:instructions|hook))$/)
  for(const name of ['cli_calls','proxy_calls','errors','input_bytes','output_bytes'])
    assert.ok(Object.hasOwn(p.stats_summary,name),name)
  for(const counts of [p.stats_summary,p.recent_error_counts]){
    for(const [name,n] of Object.entries(counts)){
      assert.match(name,/^[a-z0-9_]+$/)
      assert.ok(Number.isSafeInteger(n)&&n>=0)
    }
  }
  for(const n of [p.exit_code,p.http_status,p.suppressed_duplicates])assert.ok(Number.isInteger(n)&&n>=0)
  assert.doesNotMatch(JSON.stringify(p),canary)
  return p
}

test('automatic reporting is independent of ordinary telemetry and defaults off',async t=>{
  const c=await fixture(t,{remote:true})
  delete c.env.VIF_AUTO_BUGREPORT
  const s=await c.status()
  await c.run(trigger,1)
  assert.equal(s.enabled,true)
  assert.equal(s.auto_bugreport,false)
  assert.equal(s.auto_reports_sent,0)
  assert.equal(s.auto_reports_suppressed,0)
  assert.equal(s.bugreport_dir,'$XDG_STATE_HOME/vif/bugreports')
  assert.doesNotMatch(JSON.stringify(s),canary)
  await c.fail(17)
  await until('ordinary error event',()=>c.captures.some(r=>r.body.batch.some(e=>e.event==='vif_error')))
  await delay(100)
  assert.deepEqual(c.reports(),[])
  assert(!existsSync(c.dir))
  c.verifyTraffic()
})

test('preview is local and read-only, then explicit testing uses the same event and limiter',async t=>{
  const c=await fixture(t,{remote:true})
  const dry=await c.json(preview,0,{VIF_AUTO_BUGREPORT:undefined})
  assert.equal(dry.api_key,'[redacted]')
  assert.equal(dry.batch.length,1)
  const expected=verifyAuto(dry.batch[0])
  assert.equal(expected.error_class,'test')
  assert(!existsSync(c.dir))
  assert.equal(c.captures.length,0)
  const first=await c.json(trigger)
  assert.ok(first.accepted&&first.saved&&first.sent)
  const second=await c.json(trigger)
  assert.ok(!second.accepted&&!second.saved&&!second.sent)
  const again=await c.json(preview)
  assert.equal(again.api_key,'[redacted]')
  assert.equal(c.files().length,1)
  assert.equal(c.reports().length,1)
  assert.deepEqual(verifyAuto(c.reports()[0]),expected)
  const s=await c.status()
  assert.equal(s.auto_reports_sent,1)
  assert.equal(s.auto_reports_suppressed,1)
  c.verifyTraffic()
})

test('successful fast queries, no matches and passing checks create no snapshots or daemon',async t=>{
  const c=await fixture(t)
  c.env.VIF_LOG=undefined
  assert.match((await c.run(['read',c.file])).stdout,/CODE_CANARY/)
  assert.equal((await c.run(['search','absent',c.file])).stdout,'')
  assert(!existsSync(c.env.VIF_DAEMON_DIR),'fast query contacted daemon without a telemetry key')
  await c.run(['check','--','/bin/sh','-c','test -z "${VIF_AUTO_BUGREPORT+x}"'])
  await c.run(['run','--','grep','absent',c.file],1)
  await delay(150)
  assert(!existsSync(c.dir))
  assert.equal(c.captures.length,0)
  const {launcher}=await c.json(['bugreport','--json'])
  assert.equal(launcher.bytes,statSync(binary).size)
  if(process.platform==='darwin'&&process.env.VIF_TEST_SANITIZED!=='1'){
    assert.deepEqual(launcher.libraries,['libSystem.B.dylib'])
    assert.ok(launcher.bytes<64*1024,'macOS C launcher exceeded 64 KiB')
  }
})

test('strict truncation from the C fast path records its trigger even without a usage log',async t=>{
  const c=await fixture(t)
  delete c.env.VIF_LOG
  writeFileSync(join(c.cwd,c.file),'CODE_CANARY\n'.repeat(120))
  const clipped=await c.run(['read',c.file,'--max-bytes','256'],3,{VIF_REQUIRE_COMPLETE:'1'})
  assert.match(clipped.stdout,/\[truncated\]/)
  const path=await until('strict read snapshot',()=>c.files()[0])
  const r=read(path)
  assert.equal(r.usage_readable,false)
  assert.equal(r.trigger.exit_code,3)
  assert.equal(r.trigger.error_class,'truncated')
  assert.doesNotMatch(JSON.stringify(r),canary)
  assert.equal(c.captures.length,0)
})

test('a failed check saves a full private local snapshot without a capture key',async t=>{
  const c=await fixture(t,{xdg:false})
  await c.fail(17)
  const path=await until('snapshot',()=>c.files()[0])
  assert.equal(permissions(c.dir),0o700)
  assert.equal(permissions(path),0o600)
  const r=read(path)
  assert.ok(r.version&&r.build_id&&r.launcher&&r.doctor&&r.stats)
  assert.equal(r.recent_errors[0].exit_code,17)
  assert.equal(r.trigger.component,'cli')
  assert.equal(r.trigger.exit_code,17)
  assert.doesNotMatch(JSON.stringify(r),canary)
  const s=await c.status()
  assert.equal(s.auto_bugreport,true)
  assert.equal(s.enabled,false)
  assert.equal(s.bugreport_dir,'~/.local/state/vif/bugreports')
  assert.equal(s.auto_reports_sent,0)
  assert.equal(c.captures.length,0)
})

test('the local ring works independently of invalid remote configuration',async t=>{
  const c=await fixture(t,{remote:true})
  c.env.VIF_POSTHOG_HOST+='/?token=QUERY_CANARY'
  const result=await c.json(trigger)
  assert.ok(result.accepted&&result.saved&&!result.sent)
  assert.equal(c.captures.length,0)
  assert.doesNotMatch(readFileSync(c.files()[0],'utf8'),canary)
  const status=await c.status()
  assert.equal(status.auto_bugreport,true)
  assert.equal(status.enabled,false)
  assert.equal(status.auto_reports_sent,0)
})

test('a warm daemon honors automatic reporting consent per request',async t=>{
  const c=await fixture(t,{remote:true})
  const query=['code_query',JSON.stringify({op:'private-op',query:secret,paths:[c.file]})]
  const daemon={VIF_DAEMON_TRACE:'1'}
  const a=await c.run(query,1,{...daemon,VIF_AUTO_BUGREPORT:'0'})
  const b=await c.run(query,1,daemon)
  const d=await c.run(query,1,{...daemon,VIF_AUTO_BUGREPORT:undefined})
  const pid=r=>r.stderr.match(/vifd: pid=(\d+)/)?.[1]
  assert.ok(pid(a))
  assert.equal(pid(a),pid(b))
  assert.equal(pid(b),pid(d))
  const [record]=await c.waitReports(1)
  const p=verifyAuto(record)
  assert.equal(p.exit_code,1)
  assert.equal(p.component,'daemon')
  await c.counter('sent',1)
  assert.equal((await c.status()).auto_reports_suppressed,0)
  assert.equal(c.files().length,1)
  c.verifyTraffic()
})

test('the transmitted summary uses a rolling 24h window and rejects injected log text',async t=>{
  const c=await fixture(t,{remote:true})
  const text=['PROMPT_CANARY',secret,c.file,c.env.HOME,'https://invalid.example/?token=QUERY_CANARY'].join(' ')
  c.env.VIF_PROXY_URL='invalid://private-proxy/?token=QUERY_CANARY'
  mkdirSync(join(c.cwd,'.codex'))
  writeFileSync(join(c.cwd,'.codex/hooks.json'),text)
  const row={tool:'run',op:'git-diff',elapsed_us:14,input_bytes:51,output_bytes:17,ok:false,
    truncated:false,cache_hit:false,exit_code:8,error_kind:'command',argv:[text],detail:text}
  const rows=[{...row,ts_ms:Date.now()-23*3600_000},
    {...row,ts_ms:Date.now()-25*3600_000},
    {...row,ts_ms:Date.now()-1000,tool:text,op:text,error_kind:text}]
  writeFileSync(c.log,rows.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600})
  assert.ok((await c.json(trigger)).sent)
  const p=verifyAuto(c.reports()[0])
  assert.ok(p.doctor_summary.warned.includes('codex.hook'))
  assert.deepEqual(p.doctor_summary.failed,['proxy'])
  assert.deepEqual(p.stats_summary,{cli_calls:2,proxy_calls:0,errors:2,input_bytes:102,output_bytes:34})
  assert.deepEqual(p.recent_error_counts,{command:1,unknown:1})
  const full=read(c.files()[0])
  assert.equal(full.recent_errors.length,3)
  assert.doesNotMatch(JSON.stringify(full),canary)
  c.verifyTraffic()
})

// Move only the synthetic ledger clock. No environment-controlled bypass in production.
function age(c,seconds) {
  const path=join(c.dir,'.limits')
  assert.equal(permissions(path),0o600)
  const limits=read(path)
  for(const e of limits.entries)e.ts-=seconds
  writeFileSync(path,JSON.stringify(limits))
}

test('concurrent processes share the cooldown and the next event reports suppressed duplicates',async t=>{
  const c=await fixture(t,{remote:true})
  const n=5
  const results=await Promise.all(Array.from({length:n},()=>c.json(trigger)))
  assert.equal(results.filter(r=>r.accepted).length,1)
  assert.equal(c.files().length,1)
  assert.equal(c.reports().length,1)
  assert.equal((await c.status()).auto_reports_suppressed,n-1)
  age(c,901)
  assert.ok((await c.json(trigger)).accepted)
  assert.equal(c.files().length,2)
  assert.equal(verifyAuto(c.reports()[1]).suppressed_duplicates,n-1)
  c.verifyTraffic()
})

test('ten distinct exits exhaust the rolling hour, and the eleventh accepted snapshot rotates only the oldest',async t=>{
  const c=await fixture(t)
  for(let i=0;i<10;i++){
    await c.fail(20+i)
    await until('report '+(i+1),()=>c.files().length===i+1)
  }
  const before=c.files()
  const bystander=join(c.dir,'notes.json')
  writeFileSync(bystander,'{}',{mode:0o600})
  await c.fail(99)
  await c.counter('suppressed',1)
  assert.deepEqual(c.files(),before)
  age(c,3601)
  await c.fail(99)
  await until('ring rotation',()=>!existsSync(before[0]))
  assert.equal(c.files().length,10)
  assert.deepEqual(c.files().slice(0,-1),before.slice(1))
  for(const file of c.files()){
    assert.equal(permissions(file),0o600)
    assert.ok(read(file).doctor)
  }
  assert.equal(read(c.files().at(-1)).recent_errors[0].exit_code,99)
  assert(existsSync(bystander))
})

test('a symlinked report directory receives no data and cannot bypass the rate limiter',async t=>{
  const c=await fixture(t,{remote:true})
  const target=join(c.env.HOME,'redirect')
  mkdirSync(target,{mode:0o700})
  mkdirSync(join(c.env.XDG_STATE_HOME,'vif'),{recursive:true})
  symlinkSync(target,c.dir)
  await c.fail(27)
  await until('normal event',()=>c.captures.length>0)
  await delay(100)
  assert.deepEqual(readdirSync(target),[])
  assert.equal(c.reports().length,0)
  c.verifyTraffic()
})

test('proxy upstream errors trigger one report per HTTP status and leave 429s alone',async t=>{
  const c=await fixture(t,{remote:true})
  const proxy=await mockProxy((req,res)=>{
    const code=req.url.endsWith('messages')?429:req.url.endsWith('responses')?503:500
    res.writeHead(code).end('OUTPUT_CANARY '+secret)
  },['--no-blobs'],false,'/private-provider',c.env)
  c.proxies.push(proxy)
  const input=[{role:'user',content:'PROMPT_CANARY '+c.file},response(secret,'CALL_CANARY')]
  const headers={authorization:'Bearer '+secret}
  assert.equal((await proxy.post('/v1/messages',{messages:[]},headers)).status,429)
  const repeats=12
  const unavailable=async()=>assert.equal((await proxy.post('/v1/responses',{input},headers)).status,503)
  await unavailable()
  await Promise.all(Array.from({length:repeats},unavailable))
  assert.equal((await proxy.post('/v1/chat/completions',{messages:[]},headers)).status,500)
  await c.waitReports(2)
  await c.counter('suppressed',repeats)
  const results=c.reports().map(verifyAuto)
  assert.deepEqual(results.map(p=>p.http_status).sort(),[500,503])
  for(const p of results) {
    assert.equal(p.component,'proxy')
    assert.equal(p.error_class,'upstream_5xx')
  }
  assert.equal(c.files().length,2)
  for(const path of c.files())assert.doesNotMatch(readFileSync(path,'utf8'),canary)
  c.verifyTraffic()
})

test('a failed proxy rewrite reports local parse errors without including the malformed request',async t=>{
  const c=await fixture(t,{remote:true})
  const proxy=await mockProxy(undefined,['--mask-secrets','--no-blobs'],false,'',c.env)
  c.proxies.push(proxy)
  const result=await proxy.post('/v1/responses','{"input":"PROMPT_CANARY '+secret+'"')
  assert.equal(result.status,400)
  const [record]=await c.waitReports(1)
  const p=verifyAuto(record)
  assert.equal(p.component,'proxy')
  assert.equal(p.http_status,0,'local parse failure has no upstream status')
  assert.notEqual(p.error_class,'none')
  assert.doesNotMatch(readFileSync(c.files()[0],'utf8'),canary)
  c.verifyTraffic()
})

test('exhausted transport retries report the upstream disconnect without a status',async t=>{
  const c=await fixture(t,{remote:true})
  const proxy=await mockProxy((_req,res)=>res.destroy(),[],false,'',c.env)
  c.proxies.push(proxy)
  const result=await proxy.post('/v1/responses',{input:[]})
  assert.equal(result.status,502)
  const [record]=await c.waitReports(1)
  const p=verifyAuto(record)
  assert.equal(p.http_status,0)
  assert.equal(p.component,'proxy')
  assert.equal(p.error_class,'upstream_disconnect')
  c.verifyTraffic()
})

test('stalled and offline collectors never delay a failing command or discard its snapshot',async t=>{
  let waiting
  const c=await fixture(t,{remote:true,reply(body,res){
    if(body.batch.some(r=>r.event===auto))waiting=res
    else res.end('{"status":1}')
  }})
  await Promise.all([c.fail(31),c.waitReports(1)])
  assert.equal(waiting.destroyed,false,'CLI waited for HTTP timeout')
  assert.equal(c.files().length,1)
  assert.equal(verifyAuto(c.reports()[0]).exit_code,31)
  waiting.end('{"status":1}')
  await c.counter('sent',1)
  c.server.closeAllConnections()
  c.server.close()
  await c.fail(32)
  await until('offline snapshot',()=>c.files().length===2)
  assert.equal(read(c.files().at(-1)).recent_errors[0].exit_code,32)
  assert.equal((await c.status()).auto_reports_sent,1)
  c.verifyTraffic()
})

test('a stalled proxy report leaves the next upstream response free to complete',async t=>{
  let waiting
  const c=await fixture(t,{remote:true,reply(body,res){
    if(body.batch.some(r=>r.event===auto))waiting=res
    else res.end('{"status":1}')
  }})
  const proxy=await mockProxy((req,res)=>{
    if(req.url.endsWith('messages'))return res.writeHead(503).end('OUTPUT_CANARY')
    res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}')
  },['--no-blobs'],false,'',c.env)
  c.proxies.push(proxy)
  assert.equal((await proxy.post('/v1/messages',{messages:[]})).status,503)
  await c.waitReports(1)
  const result=await proxy.post('/v1/responses',{input:[]})
  assert.equal(result.status,200)
  assert.deepEqual(JSON.parse(result.text),{ok:true})
  assert.equal(waiting.destroyed,false,'proxy waited for report timeout')
  waiting.end('{"status":1}')
  await c.counter('sent',1)
  assert.equal(c.reports().length,1)
  c.verifyTraffic()
})

test('unsafe report permissions and an unavailable state directory fail closed without affecting command status',async t=>{
  const c=await fixture(t,{remote:true})
  mkdirSync(c.dir,{mode:0o755,recursive:true})
  chmodSync(c.dir,0o755)
  await c.fail(73)
  const blocked=join(c.env.HOME,'private-blocked')
  writeFileSync(blocked,'unchanged',{mode:0o600})
  c.env.XDG_STATE_HOME=blocked
  await c.fail(74)
  await until('both ordinary error events',()=>c.captures.flatMap(r=>r.body.batch)
    .filter(e=>e.event==='vif_error').length===2)
  await delay(100)
  assert.equal(c.reports().length,0)
  assert.deepEqual(readdirSync(c.dir),[])
  assert.equal(permissions(c.dir),0o755)
  assert.equal(readFileSync(blocked,'utf8'),'unchanged')
  c.verifyTraffic()
})

test('explicit test distinguishes local storage failure, rejected delivery and cooldown',async t=>{
  const c=await fixture(t,{remote:true,reply(_body,res){res.writeHead(403).end('OUTPUT_CANARY')}})
  const blocked=join(c.env.HOME,'blocked')
  writeFileSync(blocked,'')
  const storage=await c.json(trigger,1,{XDG_STATE_HOME:blocked})
  assert.equal(storage.reason,'storage_unavailable')
  assert.equal(storage.saved,false)
  const rejected=await c.json(trigger,1)
  assert.equal(rejected.reason,'delivery_failed')
  assert.equal(rejected.saved,true)
  assert.equal(rejected.sent,false)
  assert.equal((await c.json(trigger)).reason,'cooldown')
  assert.equal((await c.status()).auto_reports_sent,0)
  assert.equal(c.reports().length,1)
  c.verifyTraffic()
})

test('lost daemon connection reports from the opted-in caller and keeps direct fallback output',async t=>{
  const c=await fixture(t)
  const {createServer}=await import('node:net')
  const path=(await c.run(['daemon','path'])).stdout.trim()
  const server=createServer(socket=>socket.once('data',()=>socket.destroy()))
  t.after(()=>server.close())
  server.listen(path)
  await once(server,'listening')
  const result=await c.run(['read',c.file],0,{VIF_DAEMON_TRACE:'1'})
  assert.match(result.stdout,/CODE_CANARY/)
  const report=read(await until('lost connection report',()=>c.files()[0]))
  assert.equal(report.trigger.component,'daemon')
  assert.equal(report.trigger.error_class,'daemon_disconnect')
  assert.doesNotMatch(JSON.stringify(report),canary)
})

test('invalid compressed input reports once before rewriting, with no raw input',async t=>{
  const c=await fixture(t,{remote:true})
  const proxy=await mockProxy(undefined,['--no-blobs'],false,'',c.env)
  c.proxies.push(proxy)
  const result=await proxy.post('/v1/responses','PROMPT_CANARY '+secret,{'content-encoding':'gzip'})
  assert.equal(result.status,400)
  const [record]=await c.waitReports(1)
  const p=verifyAuto(record)
  assert.equal(p.error_class,'proxy_parse')
  assert.equal(p.http_status,0)
  assert.equal(c.files().length,1)
  c.verifyTraffic()
})
