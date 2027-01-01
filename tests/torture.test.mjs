import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {createServer,request} from 'node:http'
import {connect} from 'node:net'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {VifClient} from '../sdk/node/vif-client.mjs'
import {binary, cliTimeout} from './mcp.mjs'

const width=16
const all=fn=>Promise.all(Array.from({length:width},(_,i)=>fn(i)))
const source=n=>'function rateLimit() { return '+n+' }\n'
const enginePath=join(dirname(binary),'vifd')

async function until(condition,message) {
  const end=Date.now()+10000
  while (!await condition()) {
    assert.ok(Date.now()<end,message)
    await wait(20)
  }
}

function fixture(t,copy=false) {
  const cwd=mkdtempSync('/tmp/vif-load-')
  const env={HOME:cwd,PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:join(cwd,'socket'),VIF_DAEMON_IDLE:'30'}
  const bin=copy?join(cwd,'vif'):binary,engine=copy?join(cwd,'vifd'):enginePath
  const services=[],clients=[]
  // The SDK checks its host process too. These tests use only a private local endpoint.
  const saved={}
  for(const key of ['VIF_NO_DAEMON','CODEX_SANDBOX']){
    if (key in process.env) saved[key]=process.env[key]
    delete process.env[key]
  }
  t.after(async()=>{
    Object.assign(process.env,saved)
    for(const {child} of services) if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    await Promise.all([...services.map(s=>s.closed),...clients.map(c=>c.close())])
    rmSync(cwd,{recursive:true,force:true})
  })
  if(copy) {
    copyFileSync(binary,bin)
    copyFileSync(enginePath,engine)
  }
  writeFileSync(join(cwd,'app.js'),source(0))
  const path=()=>execFileSync(bin,['daemon','path'],{cwd,env,timeout:cliTimeout(10000),encoding:'utf8'}).trim()
  function client() {
    const c=new VifClient({bin,env})
    clients.push(c)
    return c
  }
  function start(args) {
    const child=spawn(engine,args,{cwd,env,stdio:['ignore','pipe','pipe']})
    let errors=''
    child.stderr.on('data',b=>errors+=b)
    const closed=once(child,'close')
    services.push({child,closed})
    return {child,closed,errors:()=>errors,async stop(){
      if(child.exitCode===null && child.signalCode===null) child.kill()
      assert.deepEqual(await closed,args[0]==='proxy'?[0,null]:[null,'SIGTERM'],errors)
      assert.doesNotMatch(errors,/Sanitizer|runtime error:/)
    }}
  }
  async function daemon() {
    const socket=path(), daemon=start(['--daemon'])
    await until(async()=>{
      assert.ok(daemon.child.exitCode===null && daemon.child.signalCode===null,daemon.errors())
      try { await binaryRead(socket,cwd,0,daemon.child.pid); return true }
      catch(e) { if(!['ENOENT','ECONNREFUSED'].includes(e.code)) throw e }
    },'foreground daemon did not bind')
    return {...daemon,socket}
  }
  return {cwd,engine,start,daemon,path,client}
}

// Use native uint32_t just like the C launcher. Read a fresh binary frame on
// each connection and verify the serving PID, so a hidden CLI fallback fails.
async function binaryRead(path,cwd,index,pid) {
  const body=Buffer.from([cwd,'vif','read','app.js',''].join('\0'))
  const header=Buffer.from(new Uint32Array([body.length,3,0,0]).buffer)
  const s=connect(path)
  s.setTimeout(10000,()=>s.destroy(Error('Binary IPC stalled')))
  const pieces=[]
  try {
    s.write(header)
    s.write(body)
    for await(const chunk of s) pieces.push(chunk)
  } finally { s.destroy() }
  const buf=Buffer.concat(pieces)
  assert.ok(buf.length>=16,'Incomplete binary frame')
  const [server,status,bytes,err]=new Uint32Array(buf.buffer,buf.byteOffset,4)
  assert.deepEqual([server,status,bytes,err],[pid??server,0,Buffer.byteLength(source(index)),0])
  assert.equal(buf.subarray(16).toString(),source(index))
  return server
}

function descriptorCount(pid) {
  try {
    if(process.platform==='linux') return readdirSync('/proc/'+pid+'/fd').length
    if(process.platform==='darwin') {
      const output=execFileSync('/usr/sbin/lsof',['-nP','-p',String(pid),'-Ff'],{encoding:'utf8',timeout:3000,stdio:'pipe'})
      return output.match(/^f\d+$/gm)?.length
    }
  } catch {} // Some CI sandboxes disallow /proc or lsof.
}

async function verifyDescriptors(t,pid,before) {
  if(!before) return t.diagnostic('Descriptor counting unavailable for PID '+pid)
  await until(()=>{
    const now=descriptorCount(pid)
    return now>0 && now<=before
  },'FD count stayed above '+before+' for PID '+pid)
}

// Hold each odd SSE response until the downstream peer has closed after the
// first event. Complete the other streams normally, checking session isolation.
async function proxy(t,{cwd,start}) {
  const held=new Map(),log=join(cwd,'usage.jsonl')
  const provider=createServer((req,res)=>{
    let raw=''
    req.on('data',b=>raw+=b)
    req.on('end',()=>{
      const {id}=JSON.parse(raw)
      res.writeHead(200,{'content-type':'text/event-stream',connection:'close'})
      if (id%2) held.set(id,res)
      res.write('data: '+id+'\n\n')
      if (!(id%2)) res.end('data: [DONE]\n\n')
    })
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  t.after(()=>{provider.closeAllConnections();provider.close()})
  const p=start(['proxy','--listen','127.0.0.1:0','--upstream','http://127.0.0.1:'+provider.address().port,
    '--blob-dir',join(cwd,'blobs'),'--log',log,'--mask-secrets'])
  const url=String((await once(p.child.stdout,'data',{signal:AbortSignal.timeout(10000)}))[0]).trim()
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/)
  async function call(id) {
    const body=JSON.stringify({id,stream:true,input:[{type:'function_call_output',call_id:'call-'+id,
      output:'INFO ready\n'.repeat(1000)+'ERROR '+id}]})
    const req=request(url+'/v1/responses',{agent:false,method:'POST',signal:AbortSignal.timeout(15000)})
    const reply=once(req,'response')
    req.end(body)
    const [res]=await reply
    assert.equal(res.statusCode,200)
    if(id%2){
      const first=await once(res,'data')
      assert.equal(first[0].toString(),'data: '+id+'\n\n')
      const closed=once(res,'close')
      res.destroy()
      await closed
      held.get(id).end('data: '+'x'.repeat(512<<10)+'\n\n')
      held.delete(id)
    } else {
      let data=''
      for await(const chunk of res) data+=chunk
      assert.equal(data,'data: '+id+'\n\ndata: [DONE]\n\n')
    }
  }
  async function wave(n) {
    await all(i=>call(n*width+i))
    const rows=()=>existsSync(log)?readFileSync(log,'utf8').split('\n').slice(0,-1):[]
    await until(()=>rows().length>=(n+1)*width,'Proxy did not finish requests')
    const latest=rows().slice(n*width).map(JSON.parse)
    assert.equal(latest.length,width)
    assert.equal(held.size,0)
    assert.ok(latest.every(r=>r.ok || r.error_kind==='client_abort'))
    assert.ok(latest.some(r=>r.error_kind==='client_abort'))
    assert.ok(latest.filter(r=>r.ok).length>=width/2)
  }
  return {...p,wave}
}

test('16 VIF1 and 16 binary clients across a daemon restart, concurrent proxy stream aborts and FD recovery',
  {timeout:90000},async t=>{
  const f=fixture(t)
  const p=await proxy(t,f)
  const peers=await all(i=>{
    const cwd=join(f.cwd,'project '+i)
    mkdirSync(cwd)
    writeFileSync(join(cwd,'app.js'),source(i))
    return {cwd,client:f.client()}
  })
  let proxyFDs
  for(let phase=0;phase<2;phase++) {
    const d=await f.daemon(),pid=d.child.pid
    const before=descriptorCount(pid)
    // Reuse exactly the same SDK clients across the restart. Every SDK
    // operation forbids fallback to a process, including the first reconnect.
    const options=i=>({cwd:peers[i].cwd,fallback:false,signal:AbortSignal.timeout(15000)})
    await all(i=>peers[i].client.read('app.js',options(i)))
    for(let round=0;round<2;round++){
      await Promise.all([
        all(async i=>{
          const c=peers[i].client
          for(let n=0;n<12;n++) {
            const cmd=n%3
            const result=await c.exec(cmd===0?['read','app.js']:cmd===1?
              ['search','rateLimit','app.js']:['pack','rateLimit'],options(i))
            assert.equal(result.status,0,result.stderr.toString())
            assert.equal(result.stderr.length,0)
            if(cmd===2) assert.ok(result.stdout.toString().includes(source(i).trim()))
            else assert.equal(result.stdout.toString(),(cmd===1?'1:':'')+source(i))
          }
        }),
        all(async i=>{
          for(let n=0;n<8;n++) await binaryRead(d.socket,peers[i].cwd,i,pid)
        }),
        p.wave(phase*2+round)
      ])
      // Establish the curl pool's steady FD baseline after all four workers ran.
      if(!phase && !round) proxyFDs=descriptorCount(p.child.pid)
      else await verifyDescriptors(t,p.child.pid,proxyFDs)
    }
    if(phase) await all(i=>peers[i].client.close())
    await verifyDescriptors(t,pid,before && before+(phase?0:width))
    await d.stop()
  }
  await p.stop()
})

test('replacing the installed engine retires the old endpoint and hands a live SDK connection to the new daemon',
  {timeout:30000},async t=>{
  const {cwd,engine,path,client,daemon}=fixture(t,true)
  const old=await daemon()
  const c=client()
  const read=()=>c.read('app.js',{cwd,fallback:false,signal:AbortSignal.timeout(10000)})
  assert.equal((await read()).stdout.toString(),source(0))
  copyFileSync(enginePath,engine+'.next')
  renameSync(engine+'.next',engine)
  const next=path()
  assert.notEqual(next,old.socket)
  // No stop/start calls. The existing client must discover a different socket.
  assert.equal((await read()).stdout.toString(),source(0))
  assert.ok(existsSync(next))
  assert.notEqual(await binaryRead(next,cwd,0),old.child.pid)
  assert.deepEqual(await old.closed,[0,null],old.errors())
  assert.ok(!existsSync(old.socket))
  await c.close()
  // Retire the SDK-autostarted replacement using the same handover mechanism.
  renameSync(engine,engine+'.retired')
  await until(()=>!existsSync(next),'Replacement daemon did not release its socket')
})
