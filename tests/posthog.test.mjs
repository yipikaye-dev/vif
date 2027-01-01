import {captureKey as key} from './telemetry_fixture.mjs'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

// Fully synthetic inputs. Never inherit a capture key, endpoint or developer ID.
const secret='sk-proj-'+'DUMMY0'.repeat(4)
const canary=/sk-proj|DUMMY0|example_test_only|private-|\/Users\/|\/tmp\/|\/home\/|\.cpp|Bearer |token=|example\.invalid/i
const label='test-device'
const common=['distinct_id','$process_person_profile','$geoip_disable','$ip','vif_version','os','arch']
const fields={
  vif_cli_run:['command_kind','transport','duration_ms','raw_bytes','out_bytes','saved_bytes','exit_code','error_class'],
  vif_proxy_turn:['provider_host_kind','duration_ms','raw_bytes','out_bytes','saved_bytes','pruned_tools_bytes',
    'cache_read_ratio','output_shaper_mode','secret_redactions','recall_count','http_status','error_class'],
  vif_error:['component','error_class','exit_code','http_status'],
  vif_heartbeat:['build_id','cli_calls_delta','proxy_calls_delta','saved_bytes_delta','tokens_saved_delta','codex_hook_installed','claude_hook_installed'],
  vif_telemetry_test:[]
}
function verify({method,url,headers,body}) {
  assert.equal(method,'POST')
  assert.equal(url,'/batch/')
  assert.match(headers['content-type'],/^application\/json/)
  assert.doesNotMatch(JSON.stringify({headers,batch:body.batch}),canary)
  assert.deepEqual(Object.keys(body).sort(),['api_key','batch'])
  assert.equal(body.api_key,key)
  assert.ok(Array.isArray(body.batch)&&body.batch.length)
  for(const record of body.batch) {
    assert.deepEqual(Object.keys(record).sort(),['event','properties'])
    const {event,properties:p}=record
    assert.ok(Object.hasOwn(fields,event),event)
    assert.ok(p.distinct_id)
    assert.ok(p.$ip===null||p.$ip===0||p.$ip==='0.0.0.0')
    assert.equal(p.$geoip_disable,true)
    assert.equal(p.$process_person_profile,false)
    assert.match(p.vif_version,/^\d+\.\d+\.\d+/)
    for(const [name,value] of Object.entries(p)) {
      assert.ok(common.includes(name)||fields[event].includes(name),name)
      if(typeof value==='string') assert.match(value,/^[A-Za-z0-9_.-]+$/,name)
      else assert.ok(value===null||typeof value==='boolean'||Number.isFinite(value),name)
    }
    if(event==='vif_cli_run'||event==='vif_proxy_turn'){
      for(const name of ['duration_ms','raw_bytes','out_bytes','saved_bytes'])
        assert.ok(Number.isFinite(p[name])&&p[name]>=0,name)
      assert.equal(p.saved_bytes,Math.max(0,p.raw_bytes-p.out_bytes))
    }
  }
  return body.batch
}

async function collector(t,reply=(_req,res)=>res.end('{"status":1}')) {
  const cwd=mkdtempSync('/tmp/vif-private-repo-')
  const captures=[]
  const server=createServer(async(req,res)=>{
    const data=[]
    for await(const chunk of req)data.push(chunk)
    const body=JSON.parse(Buffer.concat(data).toString())
    captures.push({method:req.method,url:req.url,headers:req.headers,body})
    if(body.batch.every(r=>r.event==='vif_heartbeat'))res.end('{"status":1}')
    else reply(req,res)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    server.close()
    // Re-scan the directory on ENOTEMPTY if a detached sender published a file.
    await rm(cwd,{recursive:true,force:true,maxRetries:6,retryDelay:50})
  })
  const env={HOME:cwd,PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:join(cwd,'.run'),VIF_DAEMON_IDLE:'2',
    VIF_POSTHOG_KEY:key,VIF_TELEMETRY_MODE:'full',VIF_TELEMETRY_ID:label,VIF_POSTHOG_HOST:'http://127.0.0.1:'+server.address().port}
  const file=join(cwd,'private-name.cpp'), content='private-code\n'+secret+'\n'
  writeFileSync(file,content)
  function run(args,extra={},status=0) {
    return new Promise((resolve,reject)=>{
      const child=execFile(binary,args,{cwd,env:{...env,...extra},timeout:cliTimeout(10000)},(error,stdout,stderr)=>{
        if((error?.code??0)!==status) reject(Error(`vif ${args[0]} exit ${error?.code??0}, expected ${status}: ${stderr}`))
        else resolve({stdout,stderr})
      })
      child.stdin.end()
    })
  }
  async function events(count) {
    for(let i=0;i<250;i++){
      const all=captures.flatMap(verify).filter(r=>r.event!=='vif_heartbeat')
      if(all.length>=count)return all
      await delay(20)
    }
    assert.fail('Timed out waiting for '+count+' local events')
  }
  return {env,run,captures,events,file,content,server,id:join(cwd,'.cache/vif/telemetry-id')}
}

const status=['telemetry','status'], send=['telemetry','test'], dry=[...send,'--dry-run']

test('PostHog is off without a capture key, including for failures, and dry runs are offline',async t=>{
  const c=await collector(t)
  const off={VIF_POSTHOG_KEY:undefined,VIF_TELEMETRY_ID:undefined}
  assert.equal(JSON.parse((await c.run(status,off)).stdout).enabled,false)
  assert.equal((await c.run(['read',c.file],off)).stdout,c.content)
  await c.run(['check','--','/bin/sh','-c','exit 7'],off,7)
  const preview=JSON.parse((await c.run(dry,off)).stdout)
  assert.equal(preview.api_key,'[redacted]')
  assert.equal(preview.batch[0].properties.distinct_id,'[anonymous]')
  await c.run(send,off,1)
  const proxy=await mockProxy(undefined,[],false,'',{...c.env,...off})
  t.after(()=>proxy.close())
  assert.equal((await proxy.post('/v1/responses',{input:[]})).status,200)
  assert.equal(existsSync(join(proxy.home,'.cache/vif/telemetry-id')),false)
  await delay(100)
  assert.equal(existsSync(c.id),false)
  assert.equal(c.captures.length,0)
})

test('status conceals the project key and dry-run previews the exact test event without sending it',async t=>{
  const c=await collector(t)
  const info=await c.run(status), preview=await c.run(dry)
  assert.equal(JSON.parse(info.stdout).enabled,true)
  assert.equal(c.captures.length,0)
  const result=await c.run(send)
  assert.ok(!JSON.stringify({info,preview,result}).includes(key))
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,http_status:200})
  const [event]=await c.events(1)
  assert.equal(event.event,'vif_telemetry_test')
  assert.equal(event.properties.distinct_id,label)
  assert.deepEqual(JSON.parse(preview.stdout),{...c.captures[0].body,api_key:'[redacted]'})
})

test('invalid telemetry settings fail closed and never expose the rejected values',async t=>{
  const c=await collector(t)
  for(const settings of [
    {VIF_POSTHOG_KEY:'private-invalid-key'},
    {VIF_POSTHOG_HOST:c.env.VIF_POSTHOG_HOST+'?token=private-host'},
    {VIF_POSTHOG_HOST:c.env.VIF_POSTHOG_HOST+'\nprivate-header'},
    {VIF_TELEMETRY_ID:'/home/private-name/private-repo'},
    {VIF_TELEMETRY_ID:'sk-'+'demo'.repeat(5)},
  ]){
    const info=await c.run(status,settings)
    assert.equal(JSON.parse(info.stdout).enabled,false)
    const test=await c.run(send,settings,1)
    assert.doesNotMatch(JSON.stringify({info,test}),canary)
    assert.equal((await c.run(['read',c.file],settings)).stdout,c.content)
  }
  await delay(100)
  assert.equal(c.captures.length,0)
})

test('anonymous identity persists privately and untrusted ID file contents never become event properties',async t=>{
  const c=await collector(t)
  const anon={VIF_TELEMETRY_ID:undefined}
  await c.run(send,anon)
  await c.run(send,anon)
  const id=readFileSync(c.id,'utf8').trim()
  assert.match(id,/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i)
  assert.equal(statSync(c.id).mode&0o777,0o600)
  assert.deepEqual((await c.events(2)).map(r=>r.properties.distinct_id),[id,id])
  renameSync(c.id,c.id+'.target')
  symlinkSync(c.id+'.target',c.id)
  await c.run(send,anon,1)
  rmSync(c.id)
  writeFileSync(c.id,secret,{mode:0o600})
  await c.run(send,anon,1)
  assert.equal(c.captures.length,2)
  assert.equal(readFileSync(c.id,'utf8'),secret)
})

test('CLI capture strips paths, code, patterns and child arguments and preserves nonzero exits',async t=>{
  const c=await collector(t)
  assert.equal((await c.run(['read','private-name.cpp'])).stdout,c.content)
  await c.run(['search','private-code',c.file],{VIF_NO_DAEMON:'1'})
  await c.run(['check','--','/bin/sh','-c','echo private-details >&2; exit 17',secret],{},17)
  const all=await c.events(4)
  const runs=all.filter(e=>e.event==='vif_cli_run').map(e=>e.properties)
  assert.deepEqual(runs.map(p=>p.command_kind).sort(),['check','read','search'])
  for(const r of runs) {
    assert.equal(r.distinct_id,label)
    assert.ok(['fast','daemon','cli'].includes(r.transport)&&r.os&&r.arch)
    assert.equal(r.exit_code,r.command_kind==='check'?17:0)
  }
  const read=runs.find(r=>r.command_kind==='read')
  assert.equal(read.out_bytes,Buffer.byteLength(c.content))
  assert.equal(read.transport,'fast')
  const err=all.find(e=>e.event==='vif_error').properties
  assert.equal(err.exit_code,17)
  assert.ok(err.component&&err.error_class)
})

test('invalid query metadata becomes an error category, never a user-supplied operation',async t=>{
  const c=await collector(t)
  const query={op:'private-action',query:secret,paths:[c.file]}
  await c.run(['code_query',JSON.stringify(query)],{VIF_NO_DAEMON:'1'},1)
  const [run,error]=await c.events(2)
  assert.equal(run.properties.command_kind,'code_query')
  assert.equal(run.properties.transport,'cli')
  assert.equal(error.event,'vif_error')
  assert.equal(error.properties.component,'cli')
  assert.ok(['query','invalid_args'].includes(error.properties.error_class))
  assert.equal(error.properties.exit_code,1)
})

test('check and run remove telemetry credentials from child environments and keep ordinary variables',async t=>{
  const c=await collector(t)
  const probe='test -z "${VIF_POSTHOG_KEY+x}${VIF_TELEMETRY_ID+x}${VIF_POSTHOG_HOST+x}" && test "$VIF_FIXTURE" = private-variable'
  for(const command of ['check','run']){
    await c.run([command,'--','/bin/sh','-c',probe],{VIF_FIXTURE:'private-variable'})
  }
  const events=await c.events(2)
  assert.ok(events.every(e=>e.event==='vif_cli_run'&&e.properties.exit_code===0))
})

test('a warm daemon honors consent and distinct IDs per invocation',async t=>{
  const c=await collector(t)
  const labels=[label,'second-laptop']
  const query=(opts={})=>c.run(['search','private-code',c.file],{VIF_DAEMON_TRACE:'1',...opts})
  const first=await query()
  await c.events(1)
  const off=await query({VIF_POSTHOG_KEY:undefined})
  const second=await query({VIF_TELEMETRY_ID:labels[1]})
  assert.match(first.stderr,/vifd: pid=\d+/)
  assert.equal(off.stderr,first.stderr)
  assert.equal(second.stderr,first.stderr)
  const received=await c.events(2)
  assert.deepEqual(received.map(r=>[r.properties.distinct_id,r.properties.transport]),labels.map(l=>[l,'daemon']))
})

test('proxy reports only aggregate sizes, provider category, cache use, masking and HTTP errors',async t=>{
  const c=await collector(t)
  const proxy=await mockProxy((req,res)=>{
    if(req.url.endsWith('messages'))return res.writeHead(429).end('private-upstream-error')
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      output:'private-reply',usage:{input_tokens:200,cached_tokens:150,output_tokens:20}}))
  },['--mask-secrets','--compact-tools','--output-shaper','terse'],false,'/private-provider',c.env)
  t.after(()=>proxy.close())
  const input=[{role:'user',content:'private-prompt '+c.file+' '+secret},
    response('private-content\n'.repeat(1500),'private-call')]
  const tools=[{name:'private-tool',type:'function',description:'private-description '.repeat(100)}]
  const headers={authorization:'Bearer '+secret,session_id:'private-id'}
  assert.equal((await proxy.post('/v1/responses',{input,tools},headers)).status,200)
  assert.equal((await proxy.post('/v1/messages',{messages:[]},headers)).status,429)
  const records=await c.events(3), all=records.filter(e=>e.event==='vif_proxy_turn').map(e=>e.properties)
  const p=all.find(r=>r.http_status===200)
  assert.equal(p.cache_read_ratio,.75)
  assert.equal(p.output_shaper_mode,'terse')
  assert.equal(p.provider_host_kind,'local')
  const local=proxy.stats()[0]
  assert.equal(p.pruned_tools_bytes,local.tools_raw_bytes-local.tools_sent_bytes)
  assert.equal(p.raw_bytes,local.raw_bytes)
  assert.equal(p.out_bytes,local.compressed_bytes)
  assert.ok(p.secret_redactions>0&&p.saved_bytes>0&&p.pruned_tools_bytes>0)
  assert.equal(p.recall_count,0)
  const err=records.find(e=>e.event==='vif_error').properties
  assert.equal(err.http_status,429)
  assert.equal(err.error_class,'upstream_4xx')
  assert.equal(all.find(r=>r.http_status===429).error_class,err.error_class)
})

test('CLI completes while capture is stalled and unavailable collectors never change the command result',async t=>{
  let pending
  const c=await collector(t,(_req,res)=>{pending=res})
  const [{stdout}]=await Promise.all([c.run(['read',c.file]),c.events(1)])
  assert.equal(stdout,c.content)
  assert.equal(pending.destroyed,false,'CLI waited for telemetry timeout')
  pending.end('{"status":1}')
  c.server.close()
  const offline=await c.run(['read',c.file],{VIF_NO_DAEMON:'1',VIF_TELEMETRY_ID:undefined})
  assert.deepEqual(offline,{stdout:c.content,stderr:''})
  // Identity is published after the detached worker finishes its state writes.
  // Synchronize teardown here, outside the assertion on CLI responsiveness.
  for(let i=0;i<250&&!existsSync(c.id);i++)await delay(20)
  assert.ok(existsSync(c.id),'offline worker did not prepare its payload')
})

test('a stalled capture leaves the proxy free to serve the next request',async t=>{
  let pending
  const c=await collector(t,(_req,res)=>{if(!pending)pending=res;else res.end('{"status":1}')})
  const proxy=await mockProxy(undefined,[],false,'',c.env)
  t.after(()=>proxy.close())
  const post=()=>proxy.post('/v1/responses',{input:[]})
  assert.equal((await post()).status,200)
  await c.events(1)
  assert.equal((await post()).status,200)
  assert.equal(pending.destroyed,false,'proxy waited for telemetry timeout')
  pending.end('{"status":1}')
  await c.events(2)
})

test('capture rejects redirect responses without forwarding the project key',async t=>{
  const c=await collector(t,(req,res)=>{
    if(req.url==='/batch/')res.writeHead(307,{location:'/private-redirect'}).end()
    else res.end('{"status":1}')
  })
  const result=await c.run(send,{},1)
  assert.ok(!JSON.stringify(result).includes(key))
  assert.deepEqual(JSON.parse(result.stdout),{ok:false,http_status:307})
  assert.equal(c.captures.length,1)
})

test('explicit delivery checks time out on an incomplete response without printing response content',async t=>{
  const c=await collector(t,(_req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'})
    res.write('private-error '+secret)
    // Leave the body open so the delivery timeout is the only way out.
  })
  const result=await c.run(send,{},1)
  assert.doesNotMatch(JSON.stringify(result),canary)
  assert.deepEqual(JSON.parse(result.stdout),{ok:false,http_status:0})
  assert.equal(c.captures.length,1)
})
