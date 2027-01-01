import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawnSync} from 'node:child_process'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,
  rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {connect} from 'node:net'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'
import {promisify} from 'node:util'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t,idle=30) {
  // Keep room for a build-specific socket name under Darwin's 104-byte limit.
  const root=mkdtempSync('/tmp/vifd-test-')
  const dir=join(root,'.run')
  const env={PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:dir,VIF_DAEMON_IDLE:String(idle),VIF_DAEMON_TRACE:'1'}
  const pids=new Set()
  t.after(()=>{
    for(const pid of pids) try { process.kill(pid,'SIGTERM') } catch {}
    rmSync(root,{recursive:true,force:true})
  })
  writeFileSync(join(root,'app.js'),'function rateLimit(){ return 12 }\n')
  function run(args,extra={},input='',status=0) {
    const r=spawnSync(binary,args,{cwd:root,input,encoding:'utf8',timeout:cliTimeout(8000),env:{...env,...extra}})
    assert.equal(r.status,status,r.stderr || r.error?.message)
    const pid=Number(r.stderr.match(/^vifd: pid=(\d+)$/m)?.[1])
    if (pid) pids.add(pid)
    return {...r,pid}
  }
  const read=()=>run(['read','app.js'])
  const socket=()=>join(dir,readdirSync(dir).find(x=>x.endsWith('.sock')))
  return {root,dir,env,run,read,socket,pids}
}

test('client authenticates a private socket, honors direct mode, and recovers a stale socket', async t=>{
  const {dir,read,run,socket,pids}=fixture(t)
  const first=read()
  assert.ok(first.pid>1)
  assert.equal(statSync(dir).mode&0o777,0o700)
  assert.equal(statSync(socket()).mode&0o777,0o600)
  assert.equal(statSync(socket()).uid,process.getuid())
  const direct=run(['read','app.js'],{VIF_NO_DAEMON:'1'})
  assert.equal(direct.stderr,'')
  assert.equal(first.stdout,direct.stdout)
  assert.equal(read().pid,first.pid)
  process.kill(first.pid,'SIGKILL')
  pids.delete(first.pid)
  await wait(60)
  const fresh=read()
  assert.ok(fresh.pid>1 && fresh.pid!==first.pid)
  assert.equal(fresh.stdout,first.stdout)
})

test('cold start wakes the first client and timing diagnostics distinguish subsequent socket reuse',t=>{
  const {run,read}=fixture(t)
  const args=['read','app.js:1','app.js:1','--no-headers']
  const trace={VIF_DAEMON_TRACE:'timing'}
  const cold=run(args,trace)
  const {pid,stdout}=read()
  const warm=run(args,trace)
  assert.match(cold.stderr,/^vifd: launched=1 connect_us=\d+ request_us=\d+\n$/)
  assert.match(warm.stderr,/^vifd: launched=0 connect_us=\d+ request_us=\d+\n$/)
  assert.equal(read().pid,pid)
  assert.equal(cold.stdout,stdout.repeat(2))
  assert.equal(warm.stdout,cold.stdout)
})

test('no startup on bypass or insecure or linked socket directory; idle cleanup releases listener',async t=>{
  const {dir,root,read,run,socket}=fixture(t,1)
  assert.equal(run(['read','app.js'],{VIF_NO_DAEMON:'1'}).stderr,'')
  assert.equal(existsSync(dir),false)
  mkdirSync(dir)
  chmodSync(dir,0o755)
  assert.equal(read().stderr,'')
  assert.deepEqual(readdirSync(dir),[])
  chmodSync(dir,0o700)
  const alias=join(root,'alias')
  symlinkSync(dir,alias)
  assert.equal(run(['read','app.js'],{VIF_DAEMON_DIR:alias}).stderr,'')
  assert.ok(read().pid>1)
  const path=socket()
  for (let n=0;n<60 && existsSync(path);n++) await wait(50)
  assert(!existsSync(path))
})

test('separate clients share only validated postings across edits, additions, ignores, replacements and deletions', t=>{
  const {root,run}=fixture(t)
  const ask=(op,...args)=>JSON.parse(run([op,'rateLimit','--json',...args]).stdout)
  for (const op of ['pack','locate']) {
    const path=join(root,'app.js')
    writeFileSync(path,'function rateLimit(){ return 12 }\n')
    const log=join(root,'.events-'+op)
    assert.equal(ask(op,'--log',log).indexed,1)
    assert.equal(ask(op,'--log',log).reused,1)
    const [a,b]=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(a.cache_hit,false)
    assert.equal(b.cache_hit,true)
    assert.equal(b.input_bytes,0)
    const time=statSync(path).mtime
    writeFileSync(path,'function rateLimit(){ return 99 }\n')
    utimesSync(path,time,time)
    assert.match(ask(op).results[0].text,/return 99/)
    writeFileSync(path+'.tmp','function rateLimit(){ return 83 }\n')
    renameSync(path+'.tmp',path)
    assert.match(ask(op).results[0].text,/return 83/)
    writeFileSync(join(root,'b.js'),'rateLimit()\n')
    assert.equal(ask(op).files,2)
    writeFileSync(join(root,'.gitignore'),'b.js\n')
    assert.equal(ask(op).files,1)
    rmSync(join(root,'.gitignore'))
    rmSync(join(root,'b.js'))
    assert.equal(ask(op).files,1)
    assert.equal(ask(op).reused,1)
  }
})

test('parallel requests keep cwd, relative log paths, terminal data and exit codes isolated', async t=>{
  const {root,env,read,run}=fixture(t)
  const {pid}=read()
  assert.ok(pid)
  await Promise.all(Array.from({length:20},async(_,n)=>{
    const cwd=join(root,'project '+n)
    mkdirSync(cwd)
    const body='client '+n+'\n'
    writeFileSync(join(cwd,'index.txt'),body)
    const v=await promisify(execFile)(binary,['read','index.txt'],{cwd,env:{...env,VIF_LOG:n%2?'usage':''}})
    assert.equal(v.stdout,body)
    assert.equal(v.stderr,'vifd: pid='+pid+'\n')
    assert.equal(existsSync(join(cwd,'usage')),!!(n%2))
  }))
  writeFileSync(join(root,'huge'),'a\n'.repeat(65536))
  assert.equal(run(['read','huge','--max-bytes','131072','--max-tokens','32768']).stdout.length,131072)
  assert.equal(run(['read','huge'],{VIF_REQUIRE_COMPLETE:'1'},'',3).pid,pid)
  assert.equal(run(['read','huge']).pid,pid)
  assert.match(run(['read','../escape'],{},'',1).stderr,/vif: /)
})

test('hook and JSON input, bypass, explicit root and malformed frames cannot leak into the next call', async t=>{
  const {read,run,socket,root}=fixture(t)
  const first=read()
  const hook=JSON.stringify({tool_name:'Bash',tool_input:{command:'cat app.js app.js'}})
  assert.equal(run(['route'],{VIF_ROUTE_BYPASS:'1'},hook).stdout,'')
  assert.match(run(['route'],{},hook).stdout,/vif read/)
  assert.equal(run(['route'],{},'x'.repeat(1024*1024+1)).stdout,'')
  assert.match(run(['code_query'],{},'x'.repeat(2*1024*1024+1),1).stderr,/Input exceeds/)
  const query=JSON.stringify({op:'read',ranges:[{path:'app.js'}]})
  assert.match(run(['code_query','--root','.'],{},query).stdout,/rateLimit/)
  assert.match(run(['code_query'],{},'invalid',1).stderr,/vif: /)
  assert.equal(run(['read',join(root,'app.js')]).stdout,first.stdout)
  for (const frame of [Buffer.alloc(16,255),Buffer.alloc(16),Buffer.alloc(7)]) {
    const peer=connect(socket())
    peer.resume()
    const closed=once(peer,'close')
    peer.end(frame)
    await closed
  }
  assert.equal(read().pid,first.pid)
})
