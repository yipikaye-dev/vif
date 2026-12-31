import {test} from 'node:test'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {gzipSync} from 'node:zlib'
import assert from 'node:assert/strict'
import {server} from './mcp.mjs'

async function fixture(t, handler) {
  const http = createServer(handler)
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const {port} = http.address()
  return {base: 'http://127.0.0.1:' + port, port}
}

test('validated projection and YAJL produce identical MCP bytes, including errors', async t => {
  let body
  const {base,port} = await fixture(t, (req,res) => {
    res.writeHead(200, {'content-type':'application/json','cache-control':'no-store'})
    const bytes = Buffer.from(body)
    res.write(bytes.subarray(0,17))
    res.end(bytes.subarray(17))
  })
  const fast = server(t,process.cwd(),port,{VIF_JSON_ENGINE:'auto'})
  const reference = server(t,process.cwd(),port,{VIF_JSON_ENGINE:'yajl'})
  async function compare(input,path='$.rows[*].id',max_bytes=4096) {
    body = input
    const params = {name:'web_query',arguments:{urls:[base+'/records'],path,max_bytes}}
    const raw = async s => {
      const {result} = await s.call('tools/call',params)
      assert.ok(!result.isError)
      return result.content[0].text
    }
    const [left,right] = await Promise.all([raw(fast),raw(reference)])
    assert.equal(left,right,'path '+path+' input '+String(input).slice(-120))
    assert.ok(Buffer.byteLength(left)<=max_bytes)
    return JSON.parse(left).results[0]
  }

  const wide = i => ({meta:{n:12345,ok:true},id:i,unused:['x'.repeat(54),null,-1.25e8]})
  const values = ['A','B','longer 🚀','',null,true,false,-0.23,1234567,'\t"\\\n',{a:[1,2]}]
  const rows = Array.from({length:60},(_,i)=>wide(values[i%values.length]))
  const doc = JSON.stringify({skip:[{id:'ignored'}],rows})
  assert.deepEqual((await compare(doc)).data,rows.map(r=>r.id))
  for (const path of ['$', '$.rows[3]', '$.rows[10].id.a[1]', '$.rows[*].meta.n',
    '$.rows[*].unused[*]', '$.rows[*].missing', '$.skip[0].id', '$.nope']) await compare(doc,path)
  assert.ok((await compare(doc,'$.rows[*].id',256)).truncated)
  assert.deepEqual((await compare('{"rows":[{"\\u0069d":"\\ud83d\\ude80"},{"id":1,"id":2}]}')).data,
    ['🚀',1,2])
  assert.match((await compare('{"key":{"id":1},"key":{"id":2}}','$.key.id')).error,/ambiguous/)
  const row = JSON.stringify(wide('hello'))
  const regular = '{"rows":['+row+','+row+','+row+']}'
  for (const n of [0,1,2,7,8,9,10,14,16,17,31,32,33,48,64,96,127,129,160,200,
                   regular.length-3,regular.length-2,regular.length-1]) {
    assert.ok((await compare(regular.slice(0,n))).error)
  }
  for (const bad of [row.replace('12345','02345'),row.replace('hello','a"bcd'),
    row.replace('hello','x\u0001xyz'),row.replace('true','truE'),row.replace('null','nulL'),
    row.replace('hello','\\u0xy'),row.slice(0,-1)+']','{"id":01}','{"id":-}','{"skip":[1,]}']) {
    const result = await compare('{"rows":['+row+','+bad+']}')
    assert.ok(result.error,JSON.stringify(result))
  }
  const badUtf8 = Buffer.from(regular)
  badUtf8[badUtf8.lastIndexOf('hello')]=0xff
  await compare(badUtf8)
  for (const depth of [92,93,94,95,96,97])
    await compare('{"rows":[{"id":1,"x":'+'['.repeat(depth)+'0'+']'.repeat(depth)+'}]}')
  const clipped = JSON.stringify({rows:Array.from({length:80},(_,i)=>wide(String(i).padStart(10,'0')))})
  for (const suffix of ['x',',','{}']) assert.ok((await compare(clipped+suffix,'$.rows[*].id',256)).error)
  // One changed byte in a previously learned key, number or string must not
  // silently change the selection or skip validation.
  for (let i=0;i<row.length;i+=3) {
    const edit=row.slice(0,i)+'x'+row.slice(i+1)
    await compare('{"rows":['+row+','+edit+']}')
  }
})

test('slow discovery opens 16 slots, keeps order, confines links and shares one output budget', async t => {
  const held=[], seen=[]
  let release, peak=0
  const {base,port}=await fixture(t,(req,res)=>{
    seen.push(req.url)
    if (req.url==='/index') {
      res.setHeader('Content-Type','text/html')
      const links=Array.from({length:18},(_,i)=>'<a href="/p'+i+'">page</a>').join('')
      return setTimeout(()=>res.end('<a href="http://localhost:1/private">x</a>'+links),35)
    }
    held.push([req.url,res])
    peak=Math.max(peak,held.length)
    const flush=()=>{
      clearTimeout(release)
      for (const [path,response] of held.splice(0).reverse()) response.end(path)
    }
    if (held.length===1) release=setTimeout(flush,1500)
    if (held.length===16) flush()
  })
  const s=server(t,process.cwd(),port)
  const schema=(await s.call('tools/list')).result.tools.find(tool=>tool.name==='web_query').inputSchema
  assert.equal(schema.properties.requests.maxItems,16)
  assert.equal(schema.properties.follow_links.properties.max_pages.maximum,16)
  const args={urls:[base+'/index'],follow_links:{max_pages:16}}
  const result=await s.query('web_query',args)
  assert.equal(peak,16)
  assert.equal(result.truncated,true)
  assert.equal(result.results.length,17)
  assert.deepEqual(result.results.slice(1).map(r=>r.data),Array.from({length:16},(_,i)=>'/p'+i))
  assert.equal(seen.length,17)
  const tiny=await s.query('web_query',{...args,max_bytes:512,max_tokens:64})
  assert.ok(tiny.truncated && Buffer.byteLength(JSON.stringify(tiny))<=256)
  assert.equal(seen.length,34)
  for (const invalid of [{urls:Array(17).fill(base)}, {...args,follow_links:{max_pages:17}}]) {
    assert.ok((await s.call('tools/call',{name:'web_query',arguments:invalid})).result.isError)
  }
  assert.equal(seen.length,34)
})

test('429 pauses this origin across calls, halves concurrency and never retries a failed request', async t=>{
  let blocked=0,active=0,peak=0,first=0
  const hits=[]
  const {base,port}=await fixture(t,(req,res)=>{
    hits.push(req.url)
    if(req.url==='/limit') {
      blocked=performance.now()
      res.writeHead(429,{'Retry-After':'1'})
      return res.end('busy')
    }
    first ||= performance.now()
    peak=Math.max(peak,++active)
    setTimeout(()=>{active--;res.end(req.url)},35)
  })
  const s=server(t,process.cwd(),port)
  const busy=await s.query('web_query',{urls:[base+'/limit']})
  assert.equal(busy.results[0].error,'HTTP 429')
  const requests=Array.from({length:16},(_,i)=>({url:base+'/item-'+i}))
  const result=await s.query('web_query',{requests})
  assert.ok(first-blocked>=950,'respected Retry-After')
  assert.ok(peak>=2 && peak<=4,'reduced concurrency: '+peak)
  assert.equal(hits.length,17)
  assert.deepEqual(result.results.map(r=>r.url),requests.map(r=>r.url))
})

test('503 on a compressed validation HEAD does not turn into a GET or cause a long sleep',async t=>{
  const methods=[]
  const {base,port}=await fixture(t,(req,res)=>{
    methods.push(req.method)
    if (methods.length>1) {
      res.writeHead(503,{'Retry-After':'120'})
      return res.end()
    }
    const bytes=gzipSync('<p>cached</p>')
    const date=new Date().toUTCString()
    res.writeHead(200,{'Content-Encoding':'gzip','Content-Length':bytes.length,
      'content-type':'text/html','Date':date,'Last-Modified':date,ETag:'"cached"'})
    res.end(bytes)
  })
  const s=server(t,process.cwd(),port)
  const ask=path=>s.query('web_query',{urls:[base+path]})
  assert.equal((await ask('/cached')).results[0].data,'cached')
  assert.equal((await ask('/cached')).results[0].error,'HTTP 503')
  assert.match((await ask('/queued')).results[0].error,/throttled/)
  assert.deepEqual(methods,['GET','HEAD'])
})

test('503 holds queued URLs in the current batch while in-flight requests finish', async t=>{
  const seen = new Set()
  let limited=0, firstQueued=0
  const {base,port}=await fixture(t,(req,res)=>{
    assert.ok(!seen.has(req.url),'no retries')
    seen.add(req.url)
    if (req.url==='/0') {
      limited=performance.now()
      res.writeHead(503,{'Retry-After':'1'})
      return res.end('busy')
    }
    if (Number(req.url.slice(1))>=8) firstQueued ||= performance.now()
    setTimeout(()=>res.end(req.url),60)
  })
  const s=server(t,process.cwd(),port)
  const urls=Array.from({length:12},(_,i)=>base+'/'+i)
  const {results}=await s.query('web_query',{urls})
  assert.equal(seen.size,12)
  assert.equal(results[0].error,'HTTP 503')
  assert.ok(results.slice(1).every(r=>r.status===200))
  assert.ok(limited && firstQueued-limited>=950,'queued work waited for Retry-After')
})

test('the 64 MiB fetch budget applies to decoded bytes across responses', async t=>{
  // Nine individually valid, highly compressible 7.25 MiB JSON responses.
  const data=gzipSync('{"id":1}'+' '.repeat(7*1024*1024+256*1024-8))
  const {base,port}=await fixture(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json','Content-Encoding':'gzip',
      'Content-Length':data.length,'Cache-Control':'no-store'})
    res.end(data)
  })
  const s=server(t,process.cwd(),port)
  const urls=Array.from({length:9},(_,i)=>base+'/'+i)
  const {results}=await s.query('web_query',{urls,path:'$.id'})
  assert.equal(results.length,9)
  assert.ok(results.some(r=>r.error==='batch exceeds 64 MiB'))
  assert.ok(results.some(r=>r.data===1))
  assert.ok(results.every(r=>r.data===1 || r.error==='batch exceeds 64 MiB'))
})
