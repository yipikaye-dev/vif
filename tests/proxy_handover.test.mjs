// Exercise the actual installed pair on ephemeral loopback ports. No service manager.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {chmodSync,copyFileSync,mkdtempSync,realpathSync,renameSync,rmSync,statSync} from 'node:fs'
import {createServer,request} from 'node:http'
import {createConnection} from 'node:net'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {createInterface} from 'node:readline'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {binary} from './mcp.mjs'

async function fixture(t,managed=true) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'vif handover '))
  const env={HOME:home,PATH:'/usr/bin:/bin',TMPDIR:home,DO_NOT_TRACK:'1',VIF_NO_AUTO_UPDATE:'1'}
  if (managed) env.VIF_MANAGED_PROXY='1'
  // Replace the files, never rewrite a mapped executable. Identical builds
  // ensure the handover depends on executable identity, not a version bump.
  function replace() {
    for (const name of ['vifd','vif']) {
      const path=join(home,name)
      copyFileSync(join(dirname(binary),name),path+'.new')
      chmodSync(path+'.new',0o755)
      renameSync(path+'.new',path)
    }
  }
  replace()
  const held=[]
  const server=createServer((req,res)=>{
    req.resume()
    const id=held.push(res)
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: first-'+id+'\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const child=spawn(join(home,'vif'),['proxy','--listen','127.0.0.1:0',
    '--upstream','http://127.0.0.1:'+server.address().port,'--no-blobs','--drain-ms','10'],
    {cwd:home,env,stdio:['ignore','pipe','pipe']})
  const exited=once(child,'close')
  let diagnostics=''
  child.stderr.on('data',buf=>diagnostics+=buf)
  const ready=[]
  createInterface({input:child.stdout}).on('line',line=>ready.push(line))
  t.after(async()=>{
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    server.closeAllConnections()
    server.close()
    await exited
    rmSync(home,{recursive:true,force:true})
  })
  async function until(condition,description) {
    const deadline=Date.now()+5000
    do {
      assert.equal(child.exitCode,null,diagnostics)
      assert.equal(child.signalCode,null,diagnostics)
      if (await condition()) return
      await delay(10)
    } while (Date.now()<deadline)
    assert.fail(description+' '+diagnostics)
  }
  await until(()=>ready.length>0,'missing proxy readiness')
  const url=ready[0]
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/)
  async function send(path,payload) {
    const req=request(url+path,{method:payload?'POST':'GET',agent:false,signal:AbortSignal.timeout(7000)})
    const response=once(req,'response')
    req.end(payload)
    const [res]=await response
    assert.equal(res.statusCode,200)
    return res
  }
  async function health() {
    const res=await send('/_vif/health')
    let body=''
    for await (const chunk of res) body+=chunk
    const report=JSON.parse(body)
    assert.equal(report.managed,managed)
    assert.equal(report.ok,true)
    assert.equal(typeof report.build_id,'string')
    return report
  }
  async function stream() {
    const id=held.length+1
    const res=await send('/v1/responses','{"input":[],"stream":true}')
    const chunks=[]
    res.on('error',()=>{}) // A premature abort fails the completeness checks below.
    const first=once(res,'data')
    res.on('data',buf=>chunks.push(buf))
    await first
    return async()=>{
      assert.equal(res.destroyed,false,'stream '+id+' closed before final event')
      const done=once(res,'end')
      const tail='data: last-'+id+'\n\ndata: [DONE]\n\n'
      held[id-1].end(tail)
      await done
      assert.ok(res.complete)
      assert.equal(Buffer.concat(chunks).toString(),'data: first-'+id+'\n\n'+tail)
    }
  }
  async function roundTrip() {
    const finish=await stream()
    await finish()
  }
  async function restarted() {
    await until(()=>ready.length>1,'proxy did not re-exec')
    assert.deepEqual(ready,[url,url])
    const report=await health()
    assert.deepEqual([report.requests,report.active_streams,report.upgrade_pending],[0,0,false])
    await roundTrip()
    assert.equal((await health()).requests,1)
    child.kill('SIGTERM')
    assert.deepEqual(await exited,[0,null],diagnostics)
  }
  return {health,ready,stream,roundTrip,until,restarted,home,url,swap(){
    const inode=statSync(join(home,'vifd')).ino
    replace()
    assert.notEqual(statSync(join(home,'vifd')).ino,inode)
  }}
}

test('idle managed proxy inherits its listener across an executable swap without a wakeup request',
  {timeout:15000},async t=>{
    const p=await fixture(t)
    assert.equal((await p.health()).upgrade_pending,false)
    p.swap()
    await p.restarted()
  })

test('managed proxy serves new requests and preserves every SSE stream until the last one finishes',
  {timeout:20000},async t=>{
    const p=await fixture(t)
    const first=await p.stream(), second=await p.stream()
    assert.equal((await p.health()).active_streams,2)
    p.swap()
    await p.until(async()=>(await p.health()).upgrade_pending,'upgrade was not detected')
    // An upgrade must never apply the short SIGTERM drain deadline.
    await delay(80)
    const third=await p.stream()
    await second()
    await third()
    await p.until(async()=>(await p.health()).active_streams===1,'expected one remaining stream')
    assert.equal(p.ready.length,1)
    // A connection racing the final chunk can be accepted on either
    // side of exec. Its HTTP request must complete without a retry.
    await Promise.all([first(),p.health()])
    await p.restarted()
  })

test('handover waits for an accepted client still sending request headers',
  {timeout:15000},async t=>{
    const p=await fixture(t)
    const {host,port}=new URL(p.url)
    const socket=createConnection(Number(port),'127.0.0.1')
    t.after(()=>socket.destroy())
    await once(socket,'connect')
    socket.write('GET /_vif/health HTTP/1.1\r\nHost: '+host+'\r\n')
    await p.health() // accepted behind the partial request
    p.swap()
    await p.until(async()=>(await p.health()).upgrade_pending,'pending handover')
    assert.equal(p.ready.length,1)
    socket.write('\r\n')
    let data=''
    for await (const chunk of socket) data+=chunk
    assert.match(data,/^HTTP\/1\.1 200 /)
    assert.equal(JSON.parse(data.split('\r\n\r\n')[1]).upgrade_pending,true)
    await p.restarted()
  })

test('incompatible replacement keeps the prior listener alive until the pair is complete',
  {timeout:15000},async t=>{
    const p=await fixture(t)
    // A launcher in the engine slot has no listener handover marker.
    copyFileSync(join(p.home,'vif'),join(p.home,'wrong'))
    renameSync(join(p.home,'wrong'),join(p.home,'vifd'))
    await delay(500)
    assert.equal((await p.health()).upgrade_pending,true)
    await p.roundTrip()
    assert.equal(p.ready.length,1)
    p.swap()
    await p.restarted()
  })

test('foreground proxy keeps its process, listener and request history after replacement',
  {timeout:15000},async t=>{
    const p=await fixture(t,false)
    await p.roundTrip()
    p.swap()
    await delay(800)
    const report=await p.health()
    assert.equal(report.upgrade_pending,false)
    assert.equal(report.requests,1)
    await p.roundTrip()
    assert.equal((await p.health()).requests,2)
    assert.equal(p.ready.length,1)
  })
