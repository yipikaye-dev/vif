import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {Ledger, Monitor, parseOptions} from './live_ab.mjs'
import {startUI} from './ui.mjs'

const question = {prompt:'Where is the café_marker function?'}
const tokenOf = html => html.match(/<meta name="vif-token" content="([^"]*)">/)?.[1]

function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()),'vif-ui-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cwd = join(dir,'project')
  mkdirSync(cwd)
  return {dir,cwd,usagePath:join(dir,'logs/usage.jsonl'),abPath:join(dir,'logs/ab.jsonl')}
}

// Use a direct loopback request even when intentionally sending a foreign Host.
function send(url,path,headers={},body) {
  return new Promise((resolve,reject)=>{
    const req = request({host:'127.0.0.1',port:new URL(url).port,path,headers,agent:false,
      method:body === undefined ? 'GET' : 'POST'},res=>{
      let text = ''
      res.setEncoding('utf8')
      res.on('data',part=>{ text += part })
      res.on('error',reject)
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}))
    })
    req.setTimeout(3000,()=>req.destroy(Error('HTTP timeout')))
    req.on('error',reject)
    req.end(body)
  })
}

async function state(url) {
  const res = await send(url,'/api/state')
  assert.equal(res.status,200)
  assert.equal(res.headers['cache-control'],'no-store')
  return JSON.parse(res.text)
}

async function dashboard(t,run=()=>assert.fail('Unexpected model run')) {
  const files = fixture(t)
  const auth = join(files.dir,'auth.json')
  writeFileSync(auth,'{}')
  const ledger = new Ledger(files.abPath)
  const controller = new AbortController()
  const monitor = new Monitor(ledger,{auth,signal:controller.signal},undefined,run)
  const ui = await startUI({...files,port:0,monitor})
  t.after(async ()=>{ await ui.close(); ledger.close() })
  const {url} = ui
  assert.match(url,/^http:\/\/127\.0\.0\.1:[1-9]\d*$/)
  const page = await send(url,'/')
  assert.equal(page.status,200)
  const token = tokenOf(page.text)
  assert.match(token,/^[a-f0-9]{48}$/)
  const headers = {origin:url,'x-vif-token':token,'content-type':'application/json'}
  const post = (body=question,extra={})=>send(url,'/api/run',{...headers,...extra},JSON.stringify(body))
  return {...files,monitor,controller,url,page,headers,post}
}

test('loopback HTML, state and run requests enforce the host, origin and per-server token', async t=>{
  const {url,page,post,monitor,headers} = await dashboard(t)
  const other = await dashboard(t)
  assert.equal(page.headers['cache-control'],'no-store')
  assert.equal(page.headers['x-frame-options'],'DENY')
  assert.match(page.text,/<title>Standard Codex vs Vif · Query monitor<\/title>/)
  const nonce = page.headers['content-security-policy'].match(/script-src 'nonce-([^']+)'/)[1]
  assert.ok(page.text.includes('nonce="'+nonce+'"'))
  const reload = await send(url,'/')
  assert.equal(tokenOf(reload.text),headers['x-vif-token'])
  assert.ok(!reload.text.includes(nonce))
  const snapshot = await state(url)
  assert.equal(snapshot.canRun,true)
  assert.ok(!JSON.stringify(snapshot).includes(headers['x-vif-token']))
  for (const bad of [{host:'foreign.invalid'},{origin:other.url},{origin:'null'},{'sec-fetch-site':'cross-site'}]) {
    for (const path of ['/','/api/state']) assert.equal((await send(url,path,bad)).status,403)
    assert.equal((await post(question,bad)).status,403)
  }
  assert.equal((await send(url,url+'/api/state')).status,403)
  assert.equal((await send(url,'/api/run')).status,405)
  assert.equal((await send(url,'/api/state?raw=1')).status,404)
  for (const key of ['origin','x-vif-token']) {
    const missing = {...headers}
    delete missing[key]
    assert.equal((await send(url,'/api/run',missing,JSON.stringify(question))).status,403)
  }
  assert.equal((await post(question,{'x-vif-token':other.headers['x-vif-token']})).status,403)
  assert.equal(monitor.queue.length,0)
})

test('clear skips needs a local authenticated confirmation and preserves comparisons and active jobs', async t=>{
  const {url,headers,monitor}=await dashboard(t)
  const path='/api/clear-skipped'
  const clear=(body,extra={})=>send(url,path,{...headers,...extra},JSON.stringify(body))
  const arm={status:'completed',wall_ms:250,llm_turns:2,input_tokens:120,cached_input_tokens:20,
    uncached_input_tokens:100,vif_calls:0,shell_calls:2,web_calls:0}
  const row={id:'a'.repeat(32),ts_ms:100,mode:'watch',status:'done',base:arm,vif:{...arm,vif_calls:1}}
  monitor.ledger.append(row)
  monitor.ledger.append({...row,id:'b'.repeat(32),status:'skipped (write)'})
  monitor.ledger.append({...row,id:'c'.repeat(32),status:'pending'})
  assert.equal((await state(url)).live.summary.clearable,1)
  assert.equal((await send(url,path)).status,405)
  for(const extra of [{origin:'null'},{host:'foreign.invalid'},{'x-vif-token':'invalid'}])
    assert.equal((await clear({count:1},extra)).status,403)
  assert.equal((await clear({count:1},{'content-type':'text/plain'})).status,415)
  for(const body of [{},{count:0},{count:'1'},{count:1,path:'unsafe'}])
    assert.equal((await clear(body)).status,400)
  monitor.ledger.append({...row,id:'d'.repeat(32),status:'unused'})
  assert.equal((await clear({count:1})).status,409)
  assert.equal((await state(url)).live.summary.clearable,2)
  const result=await clear({count:2})
  assert.equal(result.status,200)
  assert.deepEqual(JSON.parse(result.text),{removed:2})
  const {live}=await state(url)
  assert.equal(live.summary.clearable,0)
  assert.equal(live.summary.pairs,1)
  assert.deepEqual(live.rows.map(r=>r.status).sort(),['done','pending'])
})

test('the dashboard serves HTML for bad links but the data API requires typed IDs',async t=>{
  const {url,headers,monitor}=await dashboard(t)
  for(const path of ['/','/api/state']) {
    for(const query of ['tab=live&id='+('a'.repeat(32)), 'tab=steps&id='+('b'.repeat(32)),
        'tab=live&id=c0ffee00','tab=live&id=C0FFEE00','tab=steps&id=a12345bcd',
        'id=cli-cold-2-repo&tab=bench','tab=usage&id=u-1h-'+('e'.repeat(20)),'tab=usage']){
      const link=path+'?'+query
      const res=await send(url,link)
      assert.equal(res.status,200,link)
      if(path==='/')assert.equal(tokenOf(res.text),headers['x-vif-token'])
      else assert.ok(!res.text.includes(headers['x-vif-token']))
      assert.equal((await send(url,link,{host:'external.invalid'})).status,403)
    }
    for(const query of ['id=unknown','tab=live&id=../../file','tab=steps&id=abc','tab=usage&token=abc',
      'tab=live&id=','tab=live&id=0123456','tab=live&id=bad?value','tab=live&id='+'f'.repeat(500),
      'tab=live&tab=bench','tab=usage&id=1&id=2','tab=__proto__','tab=bench&id=%3Cscript%3E']){
      const res=await send(url,path+'?'+query)
      assert.equal(res.status,path==='/'?200:404,query)
      if(path==='/'){
        assert.match(res.headers['content-type'],/^text\/html/)
        assert.equal(tokenOf(res.text),headers['x-vif-token'])
        assert.doesNotMatch(res.text,/Unknown route/)
      }
    }
  }
  assert.equal((await send(url,'/api/run?tab=live',headers,JSON.stringify(question))).status,404)
  assert.equal(monitor.queue.length,0)
})

test('proxy links open the Live tab with typed read-only IDs and independent cutoffs',async t=>{
  const {url,usagePath,monitor,headers}=await dashboard(t)
  const event={tool:'code_query',op:'read',ts_ms:10,elapsed_us:100,input_bytes:100,output_bytes:100,
    ok:true,truncated:false,cache_hit:false}
  writeFileSync(usagePath,[event,{...event,kind:'proxy',tool:'proxy',op:'compress',cache_hits:0,replaced:0}]
    .map(r=>JSON.stringify(r)+'\n').join(''))
  const [proxy,tool]=(await state(url)).usage.rows
  const query='?tab=live&id='+proxy.id
  const page=await send(url,'/'+query)
  assert.equal(page.status,200)
  assert.match(page.headers['content-type'],/^text\/html/)
  const lookup=async id=>{
    const res=await send(url,'/api/state?since=11&tab=live&id='+id)
    assert.equal(res.status,200)
    return JSON.parse(res.text)
  }
  const data=await lookup(proxy.id)
  assert.deepEqual(data.usage.proxyRows,[proxy])
  assert.deepEqual(data.usage.rows,[])
  assert.equal(data.usage.proxy,undefined)
  assert.equal(data.live.summary.total,0)
  assert.deepEqual((await lookup(tool.id)).usage.proxyRows,[])
  for(const q of [query.slice(0,-1),query+'a',query+'&id='+proxy.id,'?tab=steps&id='+proxy.id])
    assert.equal((await send(url,'/api/state'+q)).status,404)
  assert.equal((await send(url,'/api/rerun',headers,JSON.stringify({type:'turn',id:proxy.id}))).status,400)
  assert.equal(monitor.queue.length,0)
})

test('live short links resolve uniquely across the server ledger without enqueuing a run',async t=>{
  const {url,monitor}=await dashboard(t)
  const id='c0ffee00'+'1'.repeat(24),prefix='?tab=live&id=c0ffee00'
  const lookup=async query=>JSON.parse((await send(url,'/api/state'+query)).text).live
  assert.equal((await lookup(prefix)).resolvedId,undefined)
  monitor.ledger.append({id,ts_ms:10,mode:'watch',status:'skipped (write)'})
  assert.equal((await lookup(prefix)).resolvedId,id)
  monitor.ledger.append({id:'c0ffee00'+'2'.repeat(24),ts_ms:15,mode:'watch',status:'unused'})
  const conflict=await lookup(prefix)
  assert.equal(conflict.ambiguous,true)
  assert.equal(conflict.resolvedId,undefined)
  assert.equal((await lookup(prefix+'1')).resolvedId,id)
  assert.equal(monitor.queue.length,0)
})

test('since is a typed read-only parameter and keeps older short links outside totals',async t=>{
  const {url,monitor}=await dashboard(t)
  const id='c0ffee00'+'1'.repeat(24)
  monitor.ledger.append({id,ts_ms:10,mode:'watch',status:'skipped (write)'})
  const get=async query=>JSON.parse((await send(url,'/api/state?'+query)).text).live
  const range=await get('since=11')
  assert.equal(range.summary.total,0)
  assert.equal(range.summary.clearable,0)
  assert.deepEqual(range.rows,[])
  const link=await get('tab=live&id=c0ffee00&since=11')
  assert.equal(link.resolvedId,id)
  assert.equal(link.rows[0].id,id)
  assert.equal(link.summary.total,0)
  assert.equal((await get('since=10&tab=live')).summary.total,1)
  for (const value of ['','-1','NaN','1.5','1e7','123&since=1','1&raw=1','8640000000000001'])
    assert.equal((await send(url,'/api/state?since='+value)).status,404)
  assert.equal((await state(url)).live.summary.clearable,1)
  assert.equal(monitor.queue.length,0)
})

test('invalid media, malformed bodies, extra fields and unsafe folders cannot enqueue work', async t=>{
  const {url,cwd,dir,post,headers,monitor} = await dashboard(t)
  symlinkSync(dir,join(cwd,'alias'))
  for (const bad of [{'content-type':'text/plain'},{'content-encoding':'gzip'}])
    assert.equal((await post(question,bad)).status,415)
  const raw = body=>send(url,'/api/run',headers,body)
  assert.equal((await raw(' '.repeat(16385))).status,413)
  assert.equal((await raw('{"prompt":')).status,400)
  assert.equal((await raw(Buffer.concat([Buffer.from('{"prompt":"'),Buffer.from([0xff]),Buffer.from('"}')]))).status,400)
  for (const body of [null,[],{},...['  ',42,'x'.repeat(4097),'x\u0000y'].map(prompt=>({prompt})),
    ...[{command:'ls'},{model:'other'},{mode:'shell'},{mode:null},{env:{}},{extra:1}].map(k=>({...question,...k})),
    ...[null,'','missing','/','..','alias','../auth.json'].map(cwd=>({...question,cwd}))]) {
    const res = await post(body)
    assert.equal(res.status,400)
    assert.ok(!res.text.includes(dir))
    assert.doesNotMatch(res.text,/hidden|café_marker/)
  }
  assert.equal(monitor.queue.length,0)
  assert.equal(monitor.ledger.rows.size,0)
})

test('local prompt previews keep the actual text while submissions still require the page token', async t=>{
  const {url,post,monitor}=await dashboard(t)
  const prompt='Check  api_key=example\nwith dev@example.org and .env'
  assert.equal((await post({prompt},{'x-vif-token':'other'})).status,403)
  assert.equal((await post({prompt})).status,202)
  assert.equal(monitor.queue.length,1)
  assert.equal((await state(url)).live.rows[0].preview,'Check api_key=example with dev@example.org and .env')
})

test('CLI and MCP prompts use one offline FIFO and state tracks pending, running and persisted pairs', async t=>{
  const runs = []
  let release
  const gate = new Promise(resolve=>{ release = resolve })
  const {url,cwd,post,monitor,abPath} = await dashboard(t,async params=>{
    runs.push(params)
    await gate
    const vif = params.arm === 'vif'
    return {status:'completed',wall_ms:vif?500:1000,llm_turns:2,input_tokens:90,cached_input_tokens:30,
      uncached_input_tokens:60,vif_calls:Number(vif),shell_calls:Number(!vif),web_calls:0}
  })
  mkdirSync(join(cwd,'sub'))
  const first = await post()
  const second = await post({...question,cwd:'sub',mode:'mcp'},{'content-type':'application/json; charset=utf-8'})
  assert.deepEqual([first.status,second.status],[202,202])
  const {id,status} = JSON.parse(first.text)
  assert.equal(status,'pending')
  assert.notEqual(id,JSON.parse(second.text).id)
  assert.equal((await state(url)).live.summary.pending,2)
  assert.equal(runs.length,0)
  const draining = monitor.drain()
  try {
    const {live} = await state(url)
    assert.equal(runs.length,1)
    const current = live.rows.find(r=>r.id===id)
    assert.equal(current.status,'replaying')
    assert.equal(current.active,'base')
    assert.equal(current.base.status,'running')
    assert.equal(live.rows.find(r=>r.id!==id).status,'pending')
  } finally { release(); await draining }
  assert.deepEqual(runs.map(p=>[p.arm,p.transport,p.cwd]),[
    ['baseline','cli',cwd],['vif','cli',cwd],['vif','mcp',join(cwd,'sub')],['baseline','mcp',join(cwd,'sub')]])
  assert.ok(runs.every(p=>p.offline && p.prompt===question.prompt && p.model==='gpt-6-astra' && p.effort==='low'))
  const {live} = await state(url)
  assert.deepEqual(live.rows.map(r=>r.status),['done','done'])
  assert.equal(live.summary.pending,0)
  assert.equal(live.summary.pairs,2)
  assert.equal(live.summary.speedup,2)
  for (const text of [JSON.stringify(live),readFileSync(abPath,'utf8')]) {
    assert.ok(!text.includes(cwd))
    assert.match(text,/café_marker/)
  }
})

test('manual write runs validate scope, expose only the comparison and remove both clones', async t=>{
  const roots=[]
  const {url,cwd,post,monitor,abPath}=await dashboard(t,async params=>{
    assert.ok(params.offline && params.transport==='cli')
    assert.equal(params.writeRoot,params.cwd)
    assert.notEqual(params.cwd,cwd)
    roots.push(params.cwd)
    const target=join(params.cwd,'main.js')
    assert.equal(readFileSync(target,'utf8'),'before')
    writeFileSync(target,'after')
    const vif=params.arm==='vif'
    return {status:'completed',wall_ms:vif?500:1000,llm_turns:3,input_tokens:90,cached_input_tokens:30,
      uncached_input_tokens:60,vif_calls:Number(vif),edits:1,shell_calls:0,web_calls:0}
  })
  const body={prompt:'Fix the test in main.js',write:true,mode:'cli',cwd:'.'}
  assert.equal((await post(body)).status,400)
  writeFileSync(join(cwd,'package.json'),'{}')
  writeFileSync(join(cwd,'main.js'),'before')
  for(const invalid of [{write:1},{mode:'mcp'},{prompt:'git push origin main'},
      {prompt:'Write to ../outside.js'},{writeRoot:cwd}])
    assert.equal((await post({...body,...invalid})).status,400)
  assert.equal((await post(body)).status,202)
  await monitor.drain()
  const {live}=await state(url)
  const [row]=live.rows
  assert.equal(row.status,'done')
  assert.ok(row.write && row.diff_match && row.clone_ms>=0)
  assert.equal(row.snapshot,'current')
  assert.deepEqual([row.base.files_changed,row.vif.files_changed],[1,1])
  assert.deepEqual([live.summary.write_pairs,live.summary.matching_diffs],[1,1])
  assert.equal(new Set(roots).size,2)
  assert.equal(readFileSync(join(cwd,'main.js'),'utf8'),'before')
  for(const path of [...roots,cwd]) {
    assert.ok(!readFileSync(abPath,'utf8').includes(path))
    assert.ok(!JSON.stringify(live).includes(path))
  }
  assert.ok(roots.every(root=>!existsSync(root)))
})

test('queue limits and shutdown reject further submissions', async t=>{
  const {post,controller,monitor} = await dashboard(t)
  for (let i=0;i<8;i++) assert.equal((await post()).status,202)
  assert.equal((await post()).status,429)
  controller.abort()
  assert.equal((await post()).status,403)
  assert.equal(monitor.queue.length,8)
})

test('UI flags require an explicit mode and valid port', ()=>{
  assert.equal(parseOptions(['--ui']).port,4173)
  const args = parseOptions(['--watch','--ui','--port','12345','--open','--backfill','2'])
  assert.ok(args.ui && args.watch && args.open && args.port===12345 && args.backfill===2)
  for (const flags of [['--watch','--open'],['--watch','--port','4173'],['--ui','--prompt','x'],
    ['--ui','--backfill','3'],['--ui','--port','65536'],['--ui','--port','4173x']])
    assert.throws(()=>parseOptions(flags))
})

test('view-only CLI starts without executables or login, refuses runs and never creates the ledger', async t=>{
  const {dir,cwd,usagePath,abPath} = fixture(t)
  const cli = fileURLToPath(new URL('./live_ab.mjs',import.meta.url))
  const child = spawn(process.execPath,[cli,'--ui','--port','0'],{
    cwd,env:{HOME:dir,CODEX_HOME:join(dir,'absent'),PATH:'',VIF_AB_LOG:abPath,VIF_LOG:usagePath},
    stdio:['ignore','pipe','pipe'],timeout:10000,killSignal:'SIGKILL'})
  const exited = once(child,'exit')
  t.after(async ()=>{ if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL'); await exited })
  let error = ''
  child.stderr.on('data',chunk=>{ error += chunk })
  const lines = createInterface({input:child.stdout})
  const {value:banner} = await lines[Symbol.asyncIterator]().next()
  assert.ok(banner,error)
  assert.match(banner,/View only/)
  const url = banner.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
  assert.equal(tokenOf((await send(url,'/')).text),'')
  assert.equal((await state(url)).canRun,false)
  const res = await send(url,'/api/run',{origin:url,'content-type':'application/json','x-vif-token':''},JSON.stringify(question))
  assert.equal(res.status,403)
  assert.equal((await send(url,'/api/rerun',{origin:url,'content-type':'application/json'},'{}')).status,403)
  assert.equal((await send(url,'/api/clear-skipped',{origin:url,'content-type':'application/json'},'{"count":1}')).status,403)
  child.kill('SIGINT')
  assert.deepEqual(await exited,[0,null])
  assert.equal(error,'')
  assert.equal(existsSync(join(dir,'logs')),false)
  assert.equal(existsSync(join(dir,'absent')),false)
})

test('rerun POST is local and row-scoped, with two new arms and one result after reload',async t=>{
  const calls=[]
  const {url,headers,post,monitor,cwd}=await dashboard(t,async ({arm,prompt})=>{
    calls.push([arm,prompt])
    return {status:'completed',wall_ms:120,llm_turns:2,input_tokens:30,cached_input_tokens:20,
      uncached_input_tokens:10,vif_calls:Number(arm==='vif'),shell_calls:Number(arm!=='vif'),web_calls:0}
  })
  const {id}=JSON.parse((await post()).text)
  const body={type:'turn',id}
  const repeat=(args={},extra={})=>send(url,'/api/rerun',{...headers,...extra},JSON.stringify({...body,...args}))
  assert.equal((await repeat()).status,400)
  await monitor.drain()
  assert.equal((await state(url)).live.rows[0].rerun,'ready')
  for(const invalid of [{origin:'null'},{host:'external.invalid'},{'x-vif-token':'bad'}])
    assert.equal((await repeat({},invalid)).status,403)
  for(const invalid of [{id:'unknown'},{type:'step'},{write:true},{binary:'bad'},{cwd:'.',...question}])
    assert.equal((await repeat(invalid)).status,400)
  const queued=await repeat()
  assert.equal(queued.status,202)
  assert.equal(JSON.parse(queued.text).id,id)
  assert.equal((await repeat()).status,400)
  const pending=(await state(url)).live
  assert.equal(pending.summary.pending,1)
  assert.equal(pending.rows.length,1)
  await monitor.drain()
  const {live}=await state(url)
  assert.equal(live.summary.pairs,1)
  assert.equal(live.rows.length,1)
  assert.equal(live.rows[0].rerun_ms,JSON.parse(queued.text).rerun_ms)
  assert.deepEqual(calls.map(c=>c[0]),['baseline','vif','vif','baseline'])
  const prior='a'.repeat(32)
  monitor.ledger.append({...monitor.ledger.rows.get(id),id:prior})
  assert.equal((await state(url)).live.rows.find(r=>r.id===prior).rerun,'prompt')
  assert.equal((await repeat({id:prior})).status,400)
  assert.equal((await repeat({id:prior,cwd,prompt:'Different prompt'})).status,400)
  assert.equal((await repeat({id:prior,cwd,...question})).status,202)
  await monitor.drain()
  assert.equal((await state(url)).live.rows.find(r=>r.id===prior).replacement,true)
  assert.ok(calls.length===6 && calls.every(c=>c[1]===question.prompt))
})

test('proxy preview is opt-in, bound to a known row, same origin, and verified private files',async t=>{
  const {mockProxy,response}=await import('./proxy_fixture.mjs')
  const p=await mockProxy(undefined,['--max-bytes','1300'])
  t.after(()=>p.close())
  const usagePath=join(p.home,'usage.jsonl')
  const {url,close}=await startUI({port:0,usagePath,abPath:join(p.home,'ab.jsonl'),blobDir:p.blobs})
  t.after(close)
  const raw=JSON.stringify({threads:Array.from({length:80},(_,i)=>({
    title:i===40?'lemon-probe':'descriptor-'+i,excerpt:'sample '.repeat(60)}))})
  await p.post('/api/v1/responses',{input:[{role:'user',content:'find lemon-probe'},response(raw)]})
  const snapshot=await state(url)
  const {id,preview}=snapshot.usage.proxyRows[0]
  assert.equal(preview,true)
  assert.doesNotMatch(JSON.stringify(snapshot),/raw_sha256|memo_sha256|lemon-probe|descriptor-/)
  const html=(await send(url,'/')).text
  const token=html.match(/<meta name="vif-preview-token" content="([0-9a-f]+)">/)?.[1]
  assert.equal(token?.length,48)
  assert.equal(tokenOf(html),'')
  const headers={'x-vif-token':token,'content-type':'application/json',origin:url}
  const post=(body,extra={})=>send(url,'/api/preview',{...headers,...extra},JSON.stringify(body))
  assert.equal((await send(url,'/api/preview')).status,405)
  assert.equal((await post({id},{origin:'https://example.test'})).status,403)
  assert.equal((await post({id},{'x-vif-token':'wrong'})).status,403)
  assert.equal((await post({id,path:'/etc/passwd'})).status,400)
  assert.equal((await post({id:'../../outside'})).status,404)
  assert.equal((await post({id:id+'a'})).status,404)
  assert.equal((await send(url,'/api/run',headers,JSON.stringify(question))).status,403)
  const result=await post({id})
  assert.equal(result.status,200)
  assert.equal(result.headers['cache-control'],'no-store')
  const {path,kept,dropped}=JSON.parse(result.text)
  assert.match(kept,/lemon-probe/)
  assert.match(dropped,/descriptor-/)
  assert.doesNotMatch(dropped,/lemon-probe/)
  assert.ok(kept.length<=2048 && dropped.length<=2048)
  assert.equal(path,realpathSync(join(p.blobs,p.stats()[0].raw_sha256.slice(0,16)+'.txt')))
  writeFileSync(path,raw+'x')
  assert.equal((await post({id})).status,404)
  rmSync(path)
  const target=join(p.home,'outside')
  writeFileSync(target,raw,{mode:0o600})
  symlinkSync(target,path)
  assert.equal((await post({id})).status,404)
})
