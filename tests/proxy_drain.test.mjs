import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer, get, request} from 'node:http'
import {connect} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {cliTimeout} from './mcp.mjs'
import {binary} from '../eval/proxy_fixture.mjs'

async function fixture(t, flags=[]) {
  const home=mkdtempSync(join(tmpdir(),'vif-drain-'))
  const env={HOME:home,PATH:process.env.PATH,VIF_NO_DAEMON:'1',VIF_LOG:join(home,'usage.jsonl')}
  let upstream
  const server=createServer((req,res)=>{
    req.resume()
    upstream=res
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: first\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const target='http://127.0.0.1:'+server.address().port+'/not-in-health'
  const child=spawn(binary,['proxy','--listen','127.0.0.1:0','--upstream',target,...flags],{env})
  let diagnostics=''
  child.stderr.on('data',chunk=>diagnostics+=chunk)
  const exited=once(child,'close')
  t.after(async()=>{
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    server.closeAllConnections()
    server.close()
    await exited
    rmSync(home,{recursive:true,force:true})
  })
  const url=(await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)}))[0].toString().trim()
  async function health(){
    const result=await once(get(url+'/_vif/health',{agent:false,headers:{authorization:'Bearer omitted'}}),'response')
    const [res]=result
    assert.equal(res.statusCode,200)
    let body=''
    for await (const chunk of res) body+=chunk
    assert.doesNotMatch(body,/not-in-health|Bearer|omitted|127\.0\.0\.1|vif-drain-|usage\.jsonl/)
    return JSON.parse(body)
  }
  async function stream(){
    const req=request(url+'/v1/responses',{agent:false,method:'POST'})
    req.end('{"stream":true,"input":[]}')
    const [res]=await once(req,'response')
    const chunks=[]
    res.on('data',data=>chunks.push(data))
    res.on('error',()=>{}) // Expected only for the forced cutoff test.
    await once(res,'data')
    return {res,upstream,body:()=>Buffer.concat(chunks).toString()}
  }
  return {url,home,env,child,exited,health,stream,diagnostics:()=>diagnostics}
}

test('health reports only live proxy metadata, ignores probes and agrees with doctor', {timeout:15000},async t=>{
  const p=await fixture(t,['--mask-secrets','--output-shaper','terse','--output-holdout','0.1','--blob-ttl-hours','17','--no-blobs'])
  const baseline=await p.health()
  const capture=(...args)=>execFileSync(binary,args,{env:p.env,cwd:p.home,encoding:'utf8'}).trim()
  assert.equal(baseline.version,capture('--version').split(' ')[1])
  assert.equal(baseline.build_id,capture('--build-id'))
  assert.deepEqual([baseline.ok,baseline.service,baseline.mask_secrets,baseline.output_shaper,baseline.output_holdout,
    baseline.blob_ttl_hours,baseline.no_blobs,baseline.active_streams,baseline.requests],
    [true,'vif-proxy',true,'terse',0.1,17,true,0,0])
  assert.ok(Number.isInteger(baseline.uptime_s) && baseline.uptime_s>=0)
  const {res,upstream}=await p.stream()
  const live=await p.health()
  assert.deepEqual([live.requests,live.active_streams],[1,1])
  const data=JSON.parse(capture('doctor','--json')) // no proxy configured
  assert.equal(data.checks.find(c=>c.name==='proxy').status,'INFO')
  p.env.VIF_PROXY_URL=p.url
  const check=JSON.parse(capture('doctor','--json')).checks.find(c=>c.name==='proxy')
  assert.deepEqual([check.status,check.health.requests,check.health.active_streams,check.health.build_id],
    ['PASS',1,1,baseline.build_id])
  upstream.end('data: [DONE]\n\n')
  await once(res,'end')
  // EOF precedes request accounting. Bound by elapsed time and back off so
  // repeated probes do not contend with the worker finishing the request.
  const deadline=performance.now()+3000
  let final=await p.health()
  for (let ms=5;final.active_streams && performance.now()<deadline;ms=Math.min(ms*2,100)) {
    await delay(ms)
    final=await p.health()
  }
  assert.deepEqual([final.requests,final.active_streams],[1,0])
})

test('SIGTERM closes listener and idle clients while two in-flight SSE streams drain and log', {timeout:15000},async t=>{
  const p=await fixture(t)
  const streams=[await p.stream(),await p.stream()]
  const idle=connect(+new URL(p.url).port,'127.0.0.1')
  idle.on('error',()=>{})
  idle.resume()
  t.after(()=>idle.destroy())
  await once(idle,'connect')
  idle.write('GET /_vif/')
  assert.equal((await p.health()).active_streams,2)
  p.child.kill('SIGTERM')
  let refused=false
  for (let i=0;i<100;++i) {
    // A socket queued before shutdown may be reset. Wait for a *new*
    // connection to be refused before releasing either upstream response.
    const probe=connect(+new URL(p.url).port,'127.0.0.1')
    probe.on('error',()=>{})
    try { await once(probe,'connect') } catch(e){ refused=e.code==='ECONNREFUSED' }
    finally { probe.destroy() }
    if (refused) break
    await delay(5)
  }
  assert.ok(refused,'listener was still accepting clients during shutdown')
  assert.equal(p.child.exitCode,null)
  for (const {res,upstream,body} of streams) {
    upstream.end('data: [DONE]\n\n')
    await once(res,'end')
    assert.equal(body(),'data: first\n\ndata: [DONE]\n\n')
  }
  assert.deepEqual(await p.exited,[0,null],p.diagnostics())
  assert.deepEqual(readFileSync(p.env.VIF_LOG,'utf8').trim().split('\n').map(x=>JSON.parse(x).ok),[true,true])
})

test('SIGINT bounds a stalled upstream with --drain-ms', {timeout:12000},async t=>{
  const p=await fixture(t,['--drain-ms','160'])
  const {res}=await p.stream()
  const start=performance.now()
  p.child.kill('SIGINT')
  assert.deepEqual(await p.exited,[0,null],p.diagnostics())
  const elapsed=performance.now()-start
  assert.ok(elapsed>=100 && elapsed<2500,'drain took '+elapsed+' ms')
  assert.equal(res.complete,false)
})

test('invalid --drain-ms is rejected before starting a listener',()=>{
  for (const value of ['-1','60001','1s','0.1']) {
    const result=spawnSync(binary,['proxy','--drain-ms',value,'--no-blobs'],{encoding:'utf8',timeout:cliTimeout(3000)})
    assert.equal(result.status,1)
    assert.match(result.stderr,/drain/)
  }
})
