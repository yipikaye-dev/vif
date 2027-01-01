import assert from 'node:assert/strict'
import {test} from 'node:test'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readdirSync,rmSync} from 'node:fs'
import {createServer,get} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy} from '../eval/proxy_fixture.mjs'

function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'vif-wrap-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const env={HOME:home,PATH:process.env.PATH}
  const run=(args,extra={},fail=false)=>{
    const r=spawnSync(binary,['wrap',...args],{
      env:{...env,...extra},timeout:cliTimeout(10000),encoding:'utf8'})
    assert.ifError(r.error)
    if(fail) {
      assert.notEqual(r.status,0,args.join(' '))
      assert.equal(r.stdout,'')
      assert.ok(r.stderr.length)
      return r.stderr
    }
    assert.equal(r.status,0,r.stderr)
    assert.equal(r.stderr,'')
    return r.stdout
  }
  return {home,env,run}
}

async function listen(t,handler) {
  const server=createServer(handler)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return 'http://127.0.0.1:'+server.address().port
}

// Use node:http instead of a browser-like client: Origin/Fetch Metadata
// requests are deliberately rejected by the loopback proxy.
function health(url,headers) {
  return new Promise((resolve,reject)=>{
    const req=get(url+'/_vif/health',{headers,agent:false},res=>{
      let raw=''
      res.setEncoding('utf8')
      res.on('data',chunk=>raw+=chunk)
      res.on('end',()=>resolve({status:res.statusCode,raw}))
      res.on('error',reject)
    })
    req.on('error',reject)
    req.setTimeout(3000,()=>req.destroy(Error('health timeout')))
  })
}

test('wrap dry-run covers every preset and provider path without starting the agent or exposing its arguments',t=>{
  const {home,run}=setup(t)
  for(const preset of ['codex','claude','cursor','aider','opencode','cline','goose']) {
    const text=run([preset,'--dry-run','--port','4317','--','--key','private-argument'])
    assert.ok(text.includes('Agent '+(preset==='cursor'?'cursor-agent':preset)))
    assert.ok(text.includes('VIF_PROXY_URL=http://127.0.0.1:4317\n'))
    if(preset==='claude') {
      assert.ok(text.includes('ANTHROPIC_BASE_URL=http://127.0.0.1:4317\n'))
      assert.doesNotMatch(text,/OPENAI_BASE_URL=/)
    } else assert.ok(text.includes('OPENAI_BASE_URL=http://127.0.0.1:4317/v1\n'))
    assert.doesNotMatch(text,/private-argument/)
  }
  const custom=run(['--cmd','missing-agent','--upstream','https://openrouter.ai','--dry-run'],{VIF_OUTPUT_SHAPER:'terse'})
  assert.ok(custom.includes('OPENAI_BASE_URL=http://127.0.0.1:<auto>/api/v1'))
  assert.match(custom,/Output shaper terse/)
  // Docker Desktop's x86-64 emulator creates its own cache on exec.
  const entries=readdirSync(home)
  if(entries.includes('.cache')) assert.deepEqual(readdirSync(join(home,'.cache')),['rosetta'])
  assert.deepEqual(entries.filter(name=>name!=='.cache'),[])
})

test('wrap rejects ambiguous or unsafe provider and listener options',t=>{
  const {run}=setup(t)
  for(const args of [
    ['unknown-agent'],['--cmd'],['codex','--agent-option'],['codex','--output-shaper','loud'],
    ['codex','--port','65536'],['codex','--port','-1'],['codex','--port','1x'],
    ['codex','--proxy-url','http://127.0.0.1:3434','--port','3434'],
    ['codex','--proxy-url','https://example.test/v1'],['codex','--proxy-url','http://127.0.0.1:1234/other'],
    ['codex','--upstream','http://example.test'],['codex','--upstream','https://user:private@example.test'],
    ['codex','--upstream','https://example.test?key=private']
  ]) assert.doesNotMatch(run(['--dry-run',...args],{},true),/private/)
})

test('wrap owns an ephemeral proxy through agent exit, forwards argv and stdio, and preserves exit code',{timeout:20000},async t=>{
  const {env}=setup(t)
  let request
  const upstream=await listen(t,async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    request={path:req.url,body:JSON.parse(Buffer.concat(chunks))}
    res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}')
  })
  const agent=[
    'const {VIF_PROXY_URL:url,OPENAI_BASE_URL:api}=process.env',
    'const input=require("node:fs").readFileSync(0,"utf8")',
    'const body=JSON.stringify({input:[{type:"function_call_output",call_id:"sample",output:"working...\\n".repeat(2000)}]})',
    'const request=require("node:http").request(api+"/responses",{method:"POST",headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)}},res=>{',
    'let text="";res.on("data",chunk=>text+=chunk);res.on("end",()=>{',
    'console.log(JSON.stringify({url,api,input,args:process.argv.slice(1),status:res.statusCode,text}))',
    'console.error("agent stderr");process.exitCode=37',
    '})})',
    'request.end(body)'
  ].join('\n')
  const args=['a b','--agent-flag','literal $HOME; > tmp']
  const child=spawn(binary,['wrap','--cmd',process.execPath,'--upstream',upstream,
    '--port','0','--output-shaper','concise','--','-e',agent,'--',...args],{env,timeout:12000})
  t.after(()=>{if(child.exitCode===null && !child.signalCode) child.kill()})
  let out='',err=''
  child.stdout.on('data',chunk=>out+=chunk)
  child.stderr.on('data',chunk=>err+=chunk)
  const closed=once(child,'close')
  child.stdin.end('agent stdin\n')
  const [code,signal]=await closed
  assert.equal(code,37,err||signal)
  assert.equal(err,'agent stderr\n')
  const event=JSON.parse(out)
  assert.match(event.url,/^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(event.api,event.url+'/v1')
  assert.deepEqual(event.args,args)
  assert.equal(event.input,'agent stdin\n')
  assert.equal(event.status,200)
  assert.equal(event.text,'{"ok":true}')
  assert.equal(request.path,'/v1/responses')
  assert.ok(request.body.input.some(item=>item.type==='function_call_output' && item.output.includes('[vif proxy:')))
  await assert.rejects(health(event.url),{code:'ECONNREFUSED'})
})

test('wrap reuses a verified Vif listener by URL, environment or matching port and leaves it running',async t=>{
  const {run}=setup(t)
  let upstream
  const p=await mockProxy((req,res)=>{upstream='http://'+req.headers.host;res.end('{}')})
  t.after(()=>p.close())
  assert.equal((await p.post('/v1/responses',{input:[]})).status,200)
  const status=await health(p.url)
  assert.equal(status.status,200)
  assert.equal(JSON.parse(status.raw).service,'vif-proxy')
  assert.equal((await health(p.url,{Origin:'https://example.test'})).status,403)
  const agent=['--cmd',process.execPath,'--','-p','process.env.VIF_PROXY_URL']
  const port=new URL(p.url).port
  for(const [options,env] of [
    [['--proxy-url',p.url+'/v1'],{}],
    [[],{VIF_PROXY_URL:p.url}],
    [['--port',port,'--upstream',upstream],{}]
  ]) assert.equal(run([...options,...agent],env),p.url+'\n')
  assert.match(run(['--proxy-url',p.url,'--upstream','https://example.test',...agent],{},true),/upstream/i)
  assert.match(run(['--proxy-url',p.url,'--output-shaper','terse',...agent],{},true),/shaper/i)
  assert.equal((await p.post('/v1/responses',{input:[]})).status,200)
})

test('wrap refuses an unrelated loopback listener without launching an agent or shutting the listener down',async t=>{
  const {env}=setup(t)
  const url=await listen(t,(_req,res)=>res.end('{"service":"different"}'))
  const child=spawn(binary,['wrap','--proxy-url',url,'--cmd',process.execPath,'--','-p','"agent ran"'],{env,timeout:cliTimeout(8000)})
  let stdout='',stderr=''
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  const [code]=await once(child,'close')
  assert.ok(code>0)
  assert.equal(stdout,'')
  assert.match(stderr,/healthy Vif proxy/i)
  assert.equal((await health(url)).status,200)
})

test('wrap starts on a vacant requested loopback URL and cleans up on termination', {timeout:15000},async t=>{
  const {env}=setup(t)
  const reserve=createServer()
  reserve.listen(0,'127.0.0.1')
  await once(reserve,'listening')
  const url='http://127.0.0.1:'+reserve.address().port
  const closed=once(reserve,'close')
  reserve.close()
  await closed
  const child=spawn(binary,['wrap','--cmd',process.execPath,'--upstream','http://127.0.0.1:1',
    '--proxy-url',url,'--','-e','console.log(process.env.OPENAI_BASE_URL); setInterval(()=>{},1000)'],
    {env,timeout:10000})
  t.after(()=>{if(child.exitCode===null && !child.signalCode) child.kill()})
  const done=once(child,'close')
  const line=await Promise.race([once(child.stdout,'data'),done.then(()=>{throw Error('agent exited early')})])
  assert.equal(String(line[0]).trim(),url+'/v1')
  assert.equal((await health(url)).status,200)
  child.kill('SIGTERM')
  assert.equal((await done)[0],143)
  await assert.rejects(health(url),{code:'ECONNREFUSED'})
})
