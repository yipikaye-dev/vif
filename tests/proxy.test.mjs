import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as sleep} from 'node:timers/promises'
import {deflateSync,gzipSync} from 'node:zlib'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

const hash=raw=>createHash('sha256').update(raw).digest('hex').slice(0,16)+'.txt'
const raw='setup "α" \\\n'+'INFO load queue\n'.repeat(480)+'ERROR worker failed at src/queue.ts:27\n'+
  'INFO cleanup\n'.repeat(450)+'final café\n'
async function fixture(t,...args) {
  const proxy=await mockProxy(...args)
  t.after(()=>proxy.close())
  return proxy
}

for (const [path,key,create,output] of [
  ['/v1/responses','input',response,item=>item.output],
  ['/api/v1/responses','input',response,item=>item.output],
  ['/v1/chat/completions','messages',(content,id)=>({content,tool_call_id:id,role:'tool'}),m=>m.content],
  ['/api/v1/chat/completions','messages',(content,id)=>({content,tool_call_id:id,role:'tool'}),m=>m.content],
  ['/v1/messages?beta=true','messages',(content,id)=>({content:[{content,tool_use_id:id,type:'tool_result'}],role:'user'}),
    m=>m.content[0].content],
]) test('prefix remains byte-identical across appends and restarts for '+path,async t=>{
  const p=await fixture(t,undefined,['--max-bytes','640'])
  const first=create(raw,'id-1'),second=create(raw+'new','id-2')
  const start='{  "model": "mock", "metadata" : {"n": 1.000e+0}, "'+key+'" : ['
  const call=JSON.stringify(first).replaceAll('α','\\u03b1')
  const one=await p.post(path,start+call+']}')
  assert.equal(one.status,200)
  assert.ok(one.text.startsWith(start))
  const summary=output(JSON.parse(one.text)[key][0])
  assert.ok(Buffer.byteLength(summary)<=640)
  assert.match(summary,/ERROR worker failed/)
  assert.match(summary,/\[vif proxy: .* -> .* \| full: .*\]/)
  assert.ok(summary.includes(hash(raw)))
  const blob=join(p.blobs,hash(raw))
  assert.equal(readFileSync(blob,'utf8'),raw)
  assert.equal(statSync(blob).mode&0o777,0o600)
  assert.equal(statSync(p.blobs).mode&0o777,0o700)
  const prefix=one.text.slice(0,-2)
  const request=start+call+','+JSON.stringify(second)+']}'
  const two=await p.post(path,request,{},null,true)
  assert.ok(two.text.startsWith(prefix+','))
  assert.equal(p.stats().at(-1).prefix_bytes,Buffer.byteLength(start+call))
  assert.match(output(JSON.parse(two.text)[key][1]),new RegExp(hash(raw+'new')))
  assert.deepEqual(p.stats().map(s=>s.cache_hits),[0,1])
  await p.restart()
  const again=await p.post(path,request)
  assert.equal(again.text,two.text)
  assert.equal(p.stats().at(-1).cache_hits,2)
  const changed=await p.post(path,{[key]:[create(raw+'changed','id-1')]})
  assert.ok(changed.text.includes(hash(raw+'changed')))
  assert.equal(p.stats().at(-1).cache_hits,0)
  await p.post(path,{[key]:[create(raw,'id-3')]})
  assert.equal(p.stats().at(-1).cache_hits,0)
})

test('only tool text changes, including typed content arrays, independent of field order',async t=>{
  const p=await fixture(t)
  for(const [path,payload] of [
    ['/v1/responses',{input:[response([{text:raw,type:'input_text'},{type:'input_image',image_url:raw}])]}],
    ['/v1/chat/completions',{messages:[{content:[{type:'text',text:raw},{type:'image_url',text:raw}],role:'tool',tool_call_id:'chat'}]}],
    ['/v1/messages',{messages:[{content:[{content:[{text:raw,type:'text'},{type:'image',data:raw}],type:'tool_result',tool_use_id:'x'}],role:'user'}]}],
  ]) {
    const result=await p.post(path,payload)
    assert.equal(result.status,200)
    assert.ok(result.text.includes('[vif proxy:'))
    assert.ok(result.text.includes(JSON.stringify(raw)))
    assert.equal(p.stats().at(-1).replaced,1)
  }
  for(const payload of [
    {input:[response('short'),{type:'message',role:'user',content:raw},{output:raw,type:'function_call_output'}]},
    {input:[{type:'function_call',call_id:'c',output:raw}]},
    {messages:[{role:'user',tool_call_id:'id',content:raw}]},
    {messages:[{role:'assistant',content:[{type:'tool_result',tool_use_id:'id',content:raw}]}]},
    '{"input":[{"type":"function_call_output","call_id":"c","output":'+JSON.stringify(raw)+',"type":"message"}]}',
    '{"input":['+JSON.stringify(response(raw))+'],'
  ]) {
    const text=typeof payload==='string'?payload:JSON.stringify(payload,null,2)
    const res=await p.post(payload.messages?'/v1/messages':'/v1/responses',text)
    assert.equal(res.text,text)
  }
})

test('SSE keepalive and first frame reach the client before the upstream sends its final frame',async t=>{
  const keepalive=': waiting\n\n'
  const first='event: output\ndata: {"text":"café"}\n\n'
  let upstream,timeout,expired=false,seen=''
  const p=await fixture(t,(_,res)=>{
    upstream=res
    res.writeHead(200,{'Content-Type':'text/event-stream','X-Request-Id':'stream'})
    res.write(keepalive)
    timeout=setTimeout(()=>{expired=true;res.end()},3000)
  })
  t.after(()=>clearTimeout(timeout))
  const result=await p.post('/v1/responses',{stream:true,input:[response(raw)]},{},chunk=>{
    seen+=chunk
    if(seen===keepalive)upstream.write(first)
    if(seen===keepalive+first){clearTimeout(timeout);upstream.end('data: [DONE]\n\n')}
  })
  assert.equal(expired,false)
  assert.equal(result.headers['content-type'],'text/event-stream')
  assert.equal(result.text,keepalive+first+'data: [DONE]\n\n')
})

test('compressed and chunked histories keep the same prefix, provider state and error response',async t=>{
  const seen=[]
  const p=await fixture(t,(req,res,body)=>{
    seen.push({headers:req.headers,url:req.url,body})
    res.writeHead(503,{'Content-Type':'application/json','X-Codex-Turn-State':'turn-b',
      'X-Request-Id':'req-1','Retry-After':'4','Set-Cookie':'private=1'}).end('{"error":"busy"}')
  },[],true,'/api/v1')
  const history=JSON.stringify({input:[response(raw.repeat(8))]})
  for(const [encoding,wire] of [['identity',history],['gzip',gzipSync(history)],['deflate',deflateSync(history)]]) {
    const path=encoding==='identity'?'/api/v1/responses':'/v1/responses'
    const r=await p.post(path,wire,{'content-encoding':encoding,'accept-encoding':'br, gzip',
      'x-codex-turn-state':'turn-a','idempotency-key':'key-1'},null,true)
    assert.equal(r.status,503)
    assert.equal(r.text,'{"error":"busy"}')
    assert.equal(r.headers['retry-after'],'4')
    assert.equal(r.headers['x-request-id'],'req-1')
    assert.equal(r.headers['x-codex-turn-state'],'turn-b')
    assert.equal(r.headers['set-cookie'],undefined)
    const {body,headers,url}=seen.at(-1)
    assert.equal(url,'/api/v1/responses')
    assert.equal(headers['content-encoding'],undefined)
    assert.equal(headers['transfer-encoding'],undefined)
    assert.equal(headers['accept-encoding'],'identity')
    assert.equal(headers['x-codex-turn-state'],'turn-a')
    assert.equal(headers['idempotency-key'],'key-1')
    assert.equal(Number(headers['content-length']),Buffer.byteLength(body))
    assert.equal(body,seen[0].body)
    assert.match(body,/\[vif proxy:/)
  }
  assert.deepEqual(p.stats().map(s=>s.cache_hits),[0,1,1])
  for(const row of p.stats())assert.deepEqual([row.ok,row.http_status,row.error_kind],[false,503,'upstream_5xx'])
})

test('large chunk framing stays separate from the header limit and ignores trailers',async t=>{
  let upstream
  const p=await fixture(t,(req,res,body)=>{
    upstream={headers:req.headers,body}
    res.end('ok')
  })
  const payload=JSON.stringify({input:[response('noise '.repeat(3000))]})
  const status=await new Promise((ok,fail)=>{
    const req=request(p.url+'/v1/responses',{method:'POST',agent:false,
      headers:{'content-type':'application/json','authorization':'Bearer test-123'}},res=>{
      res.resume()
      res.on('end',()=>ok(res.statusCode))
      res.on('error',fail)
    })
    req.on('error',fail)
    req.setTimeout(10000,()=>req.destroy(Error('Proxy request timeout')))
    // 18,000 one-byte chunks have over 64 KiB of framing by themselves.
    for(const c of payload) req.write(c)
    req.addTrailers({'x-api-key':'ignored'})
    req.end()
  })
  assert.equal(status,200)
  assert.equal(upstream.headers.authorization,'Bearer test-123')
  assert.equal(upstream.headers['x-api-key'],undefined)
  assert.match(upstream.body,/\[vif proxy:/)
})

test('optional zstd handles both streaming and known-size Codex frames',async t=>{
  const p=await fixture(t,undefined,['--min-bytes','1024'])
  // Same generated body, encoded with ZSTD_c_contentSizeFlag off/on. The
  // test also runs on Node 18 where node:zlib lacks a zstd encoder.
  const raw='steady '.repeat(500)+'error message'
  const plain=await p.post('/v1/responses',{input:[response(raw)]})
  const frames=[
    'KLUv/QAQrQIAkoQQF5ClOoxi8UysyoeuVu3P7trAKplTd7kHkYhfgLa2gcEUYzve0e32PLkQ5A+ftFMFITUlKW6TXPH8rteHQ77dSnwYBQCiVfHnp9MtQmIe5rDUEw==',
    'KLUv/WADDa0CAJKEEBeQpTqMYvFMrMqHrlbtz+7awCqZU3e5B5GIX4C2toHBFGM73tHt9jy5EOQPn7RTBSE1JSluk1zx/K7Xh0O+3Up8GAUAolXx56fTLUJiHuaw1BM=',
  ]
  const encoded=body=>p.post('/v1/responses',body,{'content-encoding':'zstd'})
  for(const frame of frames){
    const wire=Buffer.from(frame,'base64')
    const r=await encoded(wire)
    if(r.status===415){
      assert.notEqual(process.env.VIF_TEST_ZSTD,'1')
      assert.equal(p.stats().length,1)
      return
    }
    assert.equal(r.status,200)
    assert.equal(r.text,plain.text)
    assert.equal((await encoded(wire.subarray(0,-1))).status,400)
  }
  assert.deepEqual(p.stats().map(s=>s.cache_hits),[0,1,1])
})

test('rejects unknown, corrupt, truncated and oversized compressed requests before forwarding',async t=>{
  let received=0
  const p=await fixture(t,(_,res)=>{received++;res.end()})
  const encoded=(coding,wire)=>p.post('/v1/responses',wire,{'content-encoding':coding})
  assert.equal((await encoded('unknown','{}')).status,415)
  assert.equal((await encoded('gzip','{}')).status,400)
  assert.equal((await encoded('deflate',deflateSync(raw).subarray(0,-2))).status,400)
  const bomb=gzipSync(Buffer.alloc(32*1024*1024+1),{level:1})
  assert.equal((await encoded('gzip',bomb)).status,413)
  assert.equal(received,0)
})

test('default protects intentional reads and diffs, bounds ordinary summaries including their pointer',async t=>{
  const p=await fixture(t)
  const read=Array.from({length:55},(_,i)=>'heading '+i+' '+'.'.repeat(90)+'\n').join('')
  const diff='diff --git a/one b/one\n@@ -1 +1 @@\n-'.padEnd(8191,'-')
  const big=Array.from({length:1000},(_,i)=>'line-'+i+'-'+'.'.repeat(40)+'\n').join('')
  let seq=0
  const send=async (text,cmd)=>{
    const call_id='cmd'+seq++
    const input=cmd?[{type:'function_call',name:'exec_command',arguments:JSON.stringify({cmd}),call_id}]:[]
    input.push(response(text,call_id))
    return JSON.parse((await p.post('/api/v1/responses',{input})).text).input.at(-1).output
  }
  for (const text of [read,diff]) {
    assert.equal(await send(text,text===diff?'git diff':'sed -n 1,55p README.md'),text)
    assert.equal(existsSync(join(p.blobs,hash(text))),false)
  }
  for (const text of ['run\n'.repeat(512),big]) {
    const result=await send(text)
    assert.ok(Buffer.byteLength(result)<=3072)
    assert.match(result,/\[vif proxy:/)
    assert.equal(readFileSync(join(p.blobs,hash(text)),'utf8'),text)
  }
  assert.deepEqual(p.stats().map(s=>s.replaced),[0,0,1,1])
})

test('default Responses compression retains stdout before a Python error across repeated histories',async t=>{
  const p=await fixture(t)
  const lines=Array.from({length:79},(_,i)=>'row_'+i+' '+'.'.repeat(70)+'\n').join('')
  const stack=Array.from({length:30},(_,i)=>
    '  File "/opt/python/lib/python3.12/urllib/request.py", line '+(901+i)+', in open_'+i+'\n    return self._call_chain(request, **kwargs)\n').join('')
  const text='Chunk ID: cr\nWall time: 0.3 seconds\nProcess exited with code 1\nOutput:\n'+lines+
    'Traceback (most recent call last):\n  File "fetch.py", line 18, in <module>\n    fetch()\n'+stack+
    'urllib.error.URLError: <urlopen error timed out>\n'
  const run=async()=>JSON.parse((await p.post('/api/v1/responses',{input:[response(text)]})).text).input[0].output
  const first=await run()
  assert.ok(Buffer.byteLength(first)<=8192 && first.includes(lines))
  assert.match(first,/fetch\.py[\s\S]*28 library frames folded[\s\S]*URLError[\s\S]*\[vif proxy:/)
  assert.equal(await run(),first)
  assert.equal(p.stats().at(-1).cache_hits,1)
})

test('threshold counts UTF-8 bytes and the memory LRU key includes the call ID',async t=>{
  const p=await fixture(t,undefined,['--blob-budget','2048','--min-bytes','1024','--max-bytes','400'])
  const payload='é'.repeat(512)
  const under=payload.slice(1)+'X'
  const initial={input:[response(under,'a'),response(payload,'b')]}
  const first=await p.post('/v1/responses',initial)
  const data=JSON.parse(first.text)
  assert.equal(data.input[0].output,under)
  assert.ok(Buffer.byteLength(data.input[1].output)<=400)
  assert.equal(readFileSync(join(p.blobs,hash(payload)),'utf8'),payload)
  // The tiny disk budget evicts old restart memos as well.
  const many={input:Array.from({length:1025},(_,i)=>response(payload,'other-'+i))}
  const res=await p.post('/v1/responses',many)
  assert.equal(res.status,200)
  const later=await p.post('/v1/responses',initial)
  assert.equal(later.text,first.text)
  assert.deepEqual(p.stats().map(r=>r.cache_hits),[0,0,0])
})

test('omitted blob-dir persists originals only, --log overrides VIF_LOG, and stats sees proxy:compress',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-log-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'explicit.jsonl')
  const proxy=await fixture(t,undefined,['--log',path],false)
  const res=await proxy.post('/v1/responses',{input:[response(raw)]})
  assert.equal(res.status,200)
  assert.equal(existsSync(join(proxy.home,'usage.jsonl')),false)
  const store=join(proxy.home,'.cache','vif','proxy')
  assert.deepEqual(readdirSync(store).filter(n=>!n.startsWith('.')),[hash(raw)])
  const report=spawnSync(binary,['stats',path],{encoding:'utf8'})
  assert.equal(report.status,0)
  assert.match(report.stdout,/proxy:compress/)
})

test('authorization stays in memory and telemetry contains only aggregate metadata',async t=>{
  const credentials={authorization:'Bearer fake-auth-978', 'x-api-key':'fake-x-645','api-key':'fake-api-192'}
  const seen=[]
  const p=await fixture(t,(req,res,body)=>{
    seen.push({headers:req.headers,url:req.url,body})
    res.writeHead(429,{'retry-after':'3'}).end('try later')
  })
  const prompt='private Prompt example 61261'
  const payload={input:[{role:'user',content:prompt},response(raw,'private_call'),
    response(raw+'fake-auth-978'),response('fake-api-192'+raw),response('fake-x-645'+raw),response('password=test'+raw)]}
  const r=await p.post('/v1/responses?x=secret-query',payload,credentials)
  assert.equal(r.status,429)
  assert.equal(r.text,'try later')
  assert.equal(r.headers['retry-after'],'3')
  assert.equal(seen[0].url,'/v1/responses?x=secret-query')
  for(const [k,v] of Object.entries(credentials))assert.equal(seen[0].headers[k],v)
  const data=JSON.parse(seen[0].body)
  assert.equal(data.input[0].content,prompt)
  assert.deepEqual(data.input.slice(2),payload.input.slice(2))
  const [stats]=p.stats()
  assert.equal(stats.kind,'proxy')
  assert.equal(stats.replaced,1)
  assert.equal(stats.raw_bytes,payload.input.slice(1).reduce((a,b)=>a+Buffer.byteLength(b.output),0))
  assert.ok(stats.compressed_bytes<stats.raw_bytes && stats.overhead_ms>=0)
  await p.restart()
  await p.post('/v1/responses',payload,{authorization:'Bearer other-key'})
  assert.equal(seen[1].body,seen[0].body)
  const disk=JSON.stringify(stats)+p.diagnostics()+readdirSync(p.blobs).map(f=>readFileSync(join(p.blobs,f),'utf8')).join('')
  for(const fragment of [prompt,'secret-query','private_call','fake-auth','fake-api','fake-x','password=test','authorization','x-api-key'])
    assert.equal(disk.includes(fragment),false)
})

test('excessive nesting cannot cause a previously shortened prefix to be forwarded in full',async t=>{
  let sent=0
  const p=await fixture(t,(_,res)=>{sent++;res.end()})
  const prior=JSON.stringify(response(raw))
  await p.post('/v1/responses','{"input":['+prior+']}')
  const r=await p.post('/v1/responses','{"input":['+prior+'],"extra":'+'['.repeat(110)+'0'+']'.repeat(110)+'}')
  assert.equal(r.status,413)
  assert.equal(sent,1)
  const local=p.stats().at(-1)
  assert.deepEqual([local.ok,local.http_status,local.error_kind],[false,null,'proxy'])
})

test('LRU budget evicts cold blobs and recreates them on a memo hit without changing output',async t=>{
  const p=await fixture(t,undefined,['--blob-budget','5200','--min-bytes','1024','--max-bytes','350'])
  const a='a\n'.repeat(1000),b='b\n'.repeat(1000),c='c\n'.repeat(1000)
  const run=async raw=>(await p.post('/v1/responses',{input:[response(raw)]})).text
  const original=await run(a)
  const older=await run(b)
  assert.equal(await run(a),original)
  await run(c)
  assert.equal(existsSync(join(p.blobs,hash(a))),true)
  assert.equal(existsSync(join(p.blobs,hash(b))),false)
  assert.equal(await run(b),older)
  assert.equal(p.stats().at(-1).cache_hit,true)
  assert.ok(readdirSync(p.blobs).reduce((sum,f)=>sum+statSync(join(p.blobs,f)).size,0)<=5200)
})

function ageCache(dir,hours) {
  const past=new Date(Date.now()-hours*3600000)
  const files=readdirSync(dir).filter(f=>/\.(memo|txt)$/.test(f)).map(f=>join(dir,f))
  for(const file of files)utimesSync(file,past,past)
  return files
}

function assertNoStore(home) {
  // Rosetta creates its own cache under Linux x86_64 emulation.
  const contents=readdirSync(home)
  if (contents.includes('.cache')) assert.deepEqual(readdirSync(join(home,'.cache')),['rosetta'])
  assert.deepEqual(contents.filter(name=>name!=='.cache'),['usage.jsonl'])
}

test('default 24-hour startup expiry removes only verified old blobs and restart summaries',async t=>{
  const p=await fixture(t)
  await p.post('/v1/responses',{input:[response(raw)]})
  const foreign=join(p.blobs,'0000000000000000.txt')
  writeFileSync(foreign,'not proxy data',{mode:0o600})
  const old=ageCache(p.blobs,25).filter(f=>f!==foreign)
  assert.equal(old.length,2)
  // A different request must not refresh the old history.
  const fresh=raw+'fresh'
  await p.post('/v1/responses',{input:[response(fresh,'fresh')]})
  await p.restart()
  assert.ok(old.every(f=>!existsSync(f)))
  assert.equal(readFileSync(foreign,'utf8'),'not proxy data')
  assert.equal(readFileSync(join(p.blobs,hash(fresh)),'utf8'),fresh)
  assert.equal(readdirSync(p.blobs).filter(f=>f.endsWith('.memo')).length,1)
})

test('idle expiry and replay restore the actual blob without changing frozen prefix bytes',async t=>{
  const p=await fixture(t,undefined,['--blob-ttl-hours','1'])
  const body={input:[response(raw)]}
  const first=await p.post('/v1/responses',body)
  const files=ageCache(p.blobs,2)
  assert.equal(files.length,2)
  for(let n=0;n<60 && files.some(existsSync);n++)await sleep(100)
  assert.ok(files.every(f=>!existsSync(f)))
  assert.equal((await p.post('/v1/responses',body)).text,first.text)
  assert.equal(readFileSync(join(p.blobs,hash(raw)),'utf8'),raw)
  assert.ok(files.every(existsSync))
})

test('zero-hour TTL overrides the environment and disables automatic cleanup',async t=>{
  const p=await fixture(t,undefined,['--blob-ttl-hours','0'],true,'',{VIF_BLOB_TTL_HOURS:'1'})
  await p.post('/v1/responses',{input:[response(raw)]})
  const files=ageCache(p.blobs,1000)
  await p.restart()
  assert.equal(files.length,2)
  assert.ok(files.every(existsSync))
})

test('environment retention settings work for default and explicit blob directories',async t=>{
  const p=await fixture(t,undefined,[],true,'',{VIF_BLOB_TTL_HOURS:'1'})
  await p.post('/v1/responses',{input:[response(raw)]})
  const files=ageCache(p.blobs,2)
  await p.restart()
  assert.equal(files.length,2)
  assert.ok(files.every(f=>!existsSync(f)))
  const q=await fixture(t,undefined,[],false,'',{VIF_NO_BLOBS:'1'})
  const result=await q.post('/v1/responses',{input:[response(raw)]})
  assert.match(result.text,/\[vif proxy:/)
  assert.doesNotMatch(result.text,/vif blob|full:/)
  assertNoStore(q.home)
})

test('--no-blobs has no disk cache or preview hashes and preserves compressed prefixes in memory',async t=>{
  const p=await fixture(t,undefined,['--no-blobs','--max-bytes','600'])
  const input=[response(raw)]
  const first=await p.post('/v1/responses',{input})
  assert.equal(first.status,200)
  const summary=JSON.parse(first.text).input[0].output
  assert.ok(Buffer.byteLength(summary)<=600)
  assert.match(summary,/ERROR worker failed/)
  assert.doesNotMatch(summary,/vif blob|full:/)
  const second=await p.post('/v1/responses',{input:[...input,response(raw+'new','new')]})
  assert.ok(second.text.startsWith(first.text.slice(0,-2)+','))
  assert.ok(p.stats().at(-1).prefix_bytes>0)
  const echo=raw+'hidden-transport-value'
  for (const headers of [{authorization:'Bearer hidden-transport-value'},{}]) {
    const reply=await p.post('/v1/responses',{input:[response(echo)]},headers)
    assert.equal(JSON.parse(reply.text).input[0].output,echo)
  }
  assert.doesNotMatch(JSON.stringify(p.stats())+p.diagnostics(),/raw_sha256|memo_sha256|ERROR worker|hidden-transport-value/)
  assertNoStore(p.home)
})

test('rejects unsafe setup, cross-origin requests and redirects without leaking credentials',async t=>{
  let calls=0
  const p=await fixture(t,(_,res)=>{
    ++calls
    res.writeHead(307,{location:'http://127.0.0.1/redirect'}).end('redirect')
  })
  for(const h of [{host:'other.test'},{origin:'https://other.test'}])
    assert.equal((await p.post('/v1/responses',{},h)).status,403)
  assert.equal((await p.post('/v1/unknown',{})).status,404)
  assert.equal((await p.post('/v1/responses',{})).status,307)
  assert.equal(calls,1)
  const real=join(p.home,'real'),link=join(p.home,'link')
  mkdirSync(real,{mode:0o700})
  writeFileSync(join(real,'unrelated'),'mine')
  symlinkSync(real,link)
  for(const opts of [['--listen','0.0.0.0:0'],['--upstream','http://other.test'],['--upstream','https://secret@other.test'],
                     ['--blob-dir',link],['--blob-dir',real],['--min-bytes','-4'],
                     ['--blob-ttl-hours','-1'],['--blob-ttl-hours','1h'],['--blob-ttl-hours','']]) {
    // Under TSan the first libcurl teardown can exceed two seconds on macOS.
    const timeout=cliTimeout(2000)
    const result=spawnSync(binary,['proxy',...opts],{encoding:'utf8',timeout,env:{HOME:p.home}})
    assert.ifError(result.error)
    assert.equal(result.status,1)
    assert.doesNotMatch(result.stderr,/Sanitizer|runtime error:/)
    assert.doesNotMatch(result.stdout+result.stderr,/secret/)
  }
  assert.equal(readFileSync(join(real,'unrelated'),'utf8'),'mine')
})

test('Codex shell metadata preserves the leading OpenAPI operation across repeated histories',async t=>{
  const {fixtures:{incident}}=await import('../eval/proxy_workloads.mjs')
  const p=await fixture(t)
  const header='Chunk ID: 123456\nWall time: 0.123 seconds\nProcess exited with code 0\nOriginal token count: 1000\nOutput:\n'
  const fields=Object.values(incident.files).map((raw,i)=>response(header+raw,'tool-'+i))
  const send=async input=>JSON.parse((await p.post('/api/v1/responses',{input})).text).input
  const first=await send(fields.slice(0,1)), both=await send(fields)
  assert.match(first[0].output,/tx719/)
  assert.equal(both[0].output,first[0].output)
  assert.ok(both[1].output.startsWith(header))
  const schema=JSON.parse(both[1].output.slice(header.length).split('\n[vif proxy:')[0])
  assert.equal(schema.paths.items['/jobs'].post.responses['429'].headers['Retry-After'].schema.default,37)
  assert.deepEqual(p.stats().map(r=>[r.tool_outputs,r.replaced,r.cache_hits]),[[1,1,0],[2,2,1]])
})

test('large Responses POST retries one pre-header disconnect on a fresh connection',async t=>{
  const seen=[]
  const p=await fixture(t,(req,res,body)=>{
    seen.push({socket:req.socket,body,key:req.headers['idempotency-key']})
    if(seen.length===1) return res.destroy()
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: [DONE]\n\n')
  })
  const data={model:'mock',input:[{role:'user',content:'detail '.repeat(100000)}]}
  const result=await p.post('/api/v1/responses',data,{'idempotency-key':'local-test-key'})
  assert.equal(result.status,200)
  assert.equal(result.text,'data: [DONE]\n\n')
  assert.equal(seen.length,2)
  assert.notEqual(seen[0].socket,seen[1].socket)
  assert.equal(seen[0].body,seen[1].body)
  assert.deepEqual(seen.map(s=>s.key),['local-test-key','local-test-key'])
  const [event,...extra]=p.stats()
  assert.equal(extra.length,0)
  assert.deepEqual([event.ok,event.http_status,event.error_kind],[true,200,null])
  assert.equal(event.post_bytes,Buffer.byteLength(seen[0].body))
  assert.ok(event.post_bytes>680000)
  assert.ok([52,55,56].includes(event.curl_code))
  assert.equal(event.retry_curl_code,event.curl_code)
  assert.doesNotMatch(JSON.stringify(event),/detail |local-test-key/)
})

test('a provisional upstream response rules out retries even without a final status',async t=>{
  let calls=0
  const p=await fixture(t,(req,res)=>{
    calls++
    res.socket.write('HTTP/1.1 103 Early Hints\r\n\r\n',()=>res.destroy())
  })
  assert.equal((await p.post('/v1/responses',{})).status,502)
  assert.equal(calls,1)
  assert.ok(p.stats()[0].curl_code>0)
  assert.equal(p.stats()[0].retry_curl_code,undefined)
})

test('delta and full scans agree on interleaved histories, pending calls, duplicates and compaction',async t=>{
  const p=await fixture(t,undefined,['--max-bytes','950'])
  const reference=await fixture(t,undefined,['--max-bytes','950'])
  // Equal-length directory names keep the link's budget identical.
  assert.equal(Buffer.byteLength(reference.blobs),Buffer.byteLength(p.blobs))
  let sequence=0
  const path='/api/v1/responses'
  const start=id=>[
    {role:'user',content:'Inspect status '+id},
    response(raw,id+'-first'),
    {type:'function_call',name:'ctest',arguments:'{}',call_id:id+'-pending'}
  ]
  const alpha=start('α'), beta=start('beta')
  async function check(input,delta){
    const body=JSON.stringify({model:'fixture',input,metadata:{question:'} ] \\"'},stream:true},null,2)
    const direct=await p.post(path,body)
    const stats=p.stats().at(-1)
    assert.equal(Boolean(stats.prefix_bytes),delta)
    // A separate process with independent memos can catch incorrect
    // first-observation decisions too. Force it to scan the entire body.
    const full=await reference.post(path,body,{authorization:'Bearer fixture-control-'+ ++sequence})
    const control=reference.stats().at(-1)
    assert.equal(control.prefix_bytes,undefined)
    assert.ok(direct.text===full.text.replaceAll(reference.blobs,p.blobs))
    for(const k of ['raw_bytes','compressed_bytes','tool_outputs','replaced','cache_hits'])
      assert.equal(stats[k],control[k])
    return JSON.parse(direct.text).input
  }
  await check(alpha,false)
  await check(beta,false)
  alpha.push(response('PASS row\n'.repeat(400),'α-pending'))
  assert.match((await check(alpha,true)).at(-1).output,/full:/)
  beta.push(response(raw,'beta-second'))
  assert.match((await check(beta,true)).at(-1).output,/duplicate of beta-first/)
  beta.splice(0,3,{role:'user',content:'history compacted'})
  assert.equal((await check(beta,false)).at(-1).output,raw)
  beta.push(response(raw+'changed','beta-second'))
  assert.match((await check(beta,true)).at(-1).output,/full:/)
})

test('delta rejects invalid tails, repeated root keys, deleted blobs and rotated credential echoes',async t=>{
  const p=await fixture(t)
  const path='/v1/responses'
  const first='{"role":"test","input":['+JSON.stringify(response(raw))
  const original=first+']}'
  const send=(payload,headers)=>p.post(path,payload,headers)
  for(const suffix of ['],"input":[]}','],"role":"duplicate"}','{"text":"missing comma"}]}',',]}',']trash']){
    await send(original)
    const broken=first+suffix
    assert.ok((await send(broken)).text===broken)
    assert.equal(p.stats().at(-1).prefix_bytes,undefined)
  }
  const valid=await send(original)
  rmSync(join(p.blobs,hash(raw)))
  assert.equal((await send(original)).text,valid.text)
  assert.equal(p.stats().at(-1).prefix_bytes,undefined)
  assert.equal(readFileSync(join(p.blobs,hash(raw)),'utf8'),raw)
  assert.equal((await send(original,{authorization:'Bearer worker'})).text,original)
  assert.equal((await send(original)).text,original)
})

test('four-prefix LRU bounds memory and discards the least recent conversation',async t=>{
  const p=await fixture(t)
  async function hit(n) {
    await p.post('/v1/responses',{input:[response('item-'+n)]})
    return !!p.stats().at(-1).prefix_bytes
  }
  for(let n=0;n<4;n++)assert.equal(await hit(n),false)
  assert.equal(await hit(0),true)
  assert.equal(await hit(4),false)
  assert.equal(await hit(0),true)
  assert.equal(await hit(1),false)
})

test('delta revalidates changed trailing settings and cannot mistake nested brackets for the history boundary',async t=>{
  const p=await fixture(t)
  const path='/api/v1/responses'
  const head='{"input":['+JSON.stringify(response(raw))
  const tools=JSON.stringify([{type:'function',name:'inspect',description:'some ] } text'.repeat(200)}])
  const suffix=',"tools":'+tools+',"stream":true}'
  const one=await p.post(path,head+']'+suffix)
  const extra=','+JSON.stringify({role:'user',content:'Next'})
  const two=await p.post(path,head+extra+']'+suffix)
  assert.ok(two.text===one.text.slice(0,-1-suffix.length)+extra+']'+suffix)
  assert.equal(p.stats().at(-1).suffix_bytes,Buffer.byteLength(tools)-2)
  const dynamic=head+extra+'],"dynamic":123'+suffix.replace('true','false')
  assert.ok((await p.post(path,dynamic)).text.endsWith('],"dynamic":123'+suffix.replace('true','false')))
  assert.equal(p.stats().at(-1).suffix_bytes,Buffer.byteLength(tools)-2)
  const nested=head+extra+',{"nested":'+tools+'}]}'
  assert.ok((await p.post(path,nested)).text.endsWith('{"nested":'+tools+'}]}'))
  assert.equal(p.stats().at(-1).suffix_bytes,undefined)
  await p.post(path,head+extra+']'+suffix)
  const changed=suffix.replace('inspect','lookup')
  const next=await p.post(path,head+extra+']'+changed)
  assert.ok(next.text.endsWith(changed))
  assert.equal(p.stats().at(-1).suffix_bytes,undefined)
  const incomplete=head+extra+',{"nested":[1]'+changed
  assert.ok((await p.post(path,incomplete)).text===incomplete)
  assert.equal(p.stats().at(-1).prefix_bytes,undefined)
  await p.post(path,head+']'+suffix)
  const duplicate=head+'],"tools":[]'+suffix
  // Unknown settings are left as-is. Recognized keys must still be checked.
  const bad=head+'],"input":[]'+suffix
  assert.ok((await p.post(path,bad)).text===bad)
  assert.equal(p.stats().at(-1).prefix_bytes,undefined)
  assert.ok((await p.post(path,duplicate)).text.endsWith('],"tools":[]'+suffix))
})
