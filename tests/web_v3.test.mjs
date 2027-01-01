import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync,
        writeFileSync, readFileSync, unlinkSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'
import {gzipSync} from 'node:zlib'
import {binary, cliTimeout, server} from './mcp.mjs'

const run=promisify(execFile)
const accept='text/markdown, text/html;q=0.9, application/json;q=0.8, */*;q=0.5'
const modified='Wed, 21 Oct 2015 07:28:00 GMT'
const fresh={'Cache-Control':'public, max-age=120'}
function reply(res,body,headers={},status=200) {
  res.writeHead(status,{'Content-Type':'text/html', ...headers})
  res.end(body)
}
async function fixture(t,handle) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'vif-v3-'))
  const cache=join(root,'cache')
  const seen=[]
  const http=createServer((req,res)=>{
    seen.push({path:req.url,method:req.method,headers:req.headers})
    handle(req,res,seen)
  })
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(()=>{http.close();rmSync(root,{recursive:true,force:true})})
  const port=http.address().port
  const base='http://127.0.0.1:'+port
  const args=(path,extra)=>({urls:[base+path],...extra})
  const processEnv={...process.env,VIF_FIXTURE_PORT:String(port),VIF_WEB_CACHE:'0',VIF_LOG:undefined}
  async function cli(path,extra={},dir=cache,useEnv=false) {
    const flags=dir && !useEnv ? ['--cache-dir',dir]:[]
    const env=useEnv ? {...processEnv,VIF_WEB_CACHE:dir} : processEnv
    const {stdout}=await run(binary,['web_query',...flags,JSON.stringify(args(path,extra))],{env,timeout:20000})
    return JSON.parse(stdout).results[0]
  }
  // CLI-only fixtures can finish before an unused MCP has opened the root.
  let session
  const mcp=()=>session??=server(t,root,port,{VIF_WEB_CACHE:'0'})
  const ask=async (path,extra={})=>(await mcp().query('web_query',args(path,extra))).results[0]
  return {root,cache,seen,cli,ask,base,get s(){return mcp()}}
}

const shell='<div id="__next">Loading...</div><script>untrusted()</script>'
const next=data=>'<script type="application/json" id="__NEXT_DATA__">'+
  JSON.stringify({props:{pageProps:data},runtimeConfig:{apiKey:'not-public'}}).replaceAll('<','\\u003c')+'</script>'
const ld=data=>'<script type="application/ld+json">'+JSON.stringify(data)+'</script>'

test('local-only web requests use the release identity and an isolated default cache',async t=>{
  const {base,root,seen}=await fixture(t,(req,res)=>{
    if (req.url==='/redirect') return reply(res,'',{Location:'http://localhost.invalid/page'},302)
    reply(res,'<main>Local documentation</main>',fresh)
  })
  const env={...process.env,HOME:root,VIF_FIXTURE_PORT:undefined,VIF_FIXTURE_CA:undefined,
    VIF_ALLOW_LOCALHOST:'1',VIF_WEB_CACHE:'1',VIF_LOG:undefined}
  async function web(url,overrides={}) {
    const {stdout}=await run(binary,['web',url,'--json'],{env:{...env,...overrides},timeout:cliTimeout(10000)})
    return JSON.parse(stdout).results[0]
  }
  const url=base+'/docs'
  assert.equal((await web(url)).cache,'miss')
  assert.equal((await web(url)).cache,'hit')
  assert.equal(seen.length,1)
  const version=(await run(binary,['--version'])).stdout.trim()
  assert.equal(seen[0].headers['user-agent'],version.replace(' ','/'))
  assert.ok(readdirSync(join(root,'.cache','vif','web')).some(name=>/^vif-web-[0-9a-f]{16}\.cache$/.test(name)))
  assert.match((await web(url,{VIF_ALLOW_LOCALHOST:'0'})).error,/./)
  assert.match((await web(url,{VIF_FIXTURE_PORT:'0'})).error,/outside configured fixture/)
  assert.match((await web(base+'/redirect')).error,/outside localhost/)
  assert.match((await web('http://192.168.1.1/')).error,/outside localhost/)
  assert.equal(seen.length,2)
})

test('sparse shells recover bounded editorial data and reuse BM25 and filters',async t=>{
  const pages={
    '/next':shell+next({post:{title:'Client guide',body:'<h2>Legacy</h2><p>Old unrelated instructions</p>'+
      '<h2>Durable checkpoints</h2><p>Commit &amp; persist before shutdown.</p>'+
      '<script>secret_script()</script><style>.hidden {}</style>'},token:'not-public'}),
    '/ld':shell+ld({'@graph':[{'@type':'Article',headline:'Reference',articleBody:'An embedded <b>guide</b> for developers.'}]}),
    '/blocks':shell+next({article:{title:'Release notes',content:[{nodeType:'text',value:'A newly released tutorial.'}]}}),
    '/fallback':shell+'<noscript><p>Offline guide for older clients.</p></noscript>',
    '/og':'<meta property="og:title" content="Heading"><meta property="og:description" content="A useful OpenGraph description.">'+shell,
    '/meta':'<meta name="description" content="A description for documentation readers.">'+shell,
    '/empty':shell+'<noscript>Please enable JavaScript to continue</noscript>',
    '/invalid':shell+'<script type="application/ld+json">{"articleBody":"ignore this poisonous suffix"} bad</script>',
    '/oversize':shell+next({body:'Z'.repeat(270000)}),
    '/state':shell+next({session:{token:'not-public'},private:{text:'not-public'}}),
    '/visible':'<main>Visible body always wins for this documentation page.</main>'+next({text:'embedded replacement'})
  }
  const {ask}=await fixture(t,(req,res)=>reply(res,pages[req.url]))
  const full=await ask('/next')
  assert.equal(full.extracted_from,'hydration')
  assert.equal(full.needs_browser,undefined)
  assert.match(full.data,/## Durable checkpoints\nCommit & persist/)
  assert.doesNotMatch(full.data,/not-public|untrusted|hidden|secret_script|Loading/)
  const ranked=await ask('/next',{query:'durable checkpoints',max_bytes:512})
  assert.match(ranked.data,/persist before shutdown/)
  assert.doesNotMatch(ranked.data,/unrelated/)
  const filtered=await ask('/next',{filter:'persist'})
  assert.match(filtered.data,/Durable checkpoints/)
  assert.doesNotMatch(filtered.data,/unrelated/)
  for(const [path,source,word] of [['/ld','json_ld','embedded guide'],['/blocks','hydration','released'],
    ['/fallback','noscript','Offline guide'],['/og','metadata','OpenGraph'],['/meta','metadata','documentation']]) {
    const item=await ask(path)
    assert.equal(item.extracted_from,source,path)
    assert.ok(item.data.includes(word),JSON.stringify(item))
    assert.ok(!item.needs_browser)
  }
  for(const path of ['/empty','/invalid','/oversize','/state']) {
    const item=await ask(path)
    assert.equal(item.needs_browser,true,path)
    assert.equal(item.extracted_from,undefined)
    assert.doesNotMatch(item.data,/not-public|poisonous/)
  }
  assert.equal((await ask('/next',{selector:'.absent'})).data,'')
  assert.doesNotMatch((await ask('/visible')).data,/replacement/)
})

test('Markdown uses native sections, keeps literal markup and honors Vary on RAM and disk hits',async t=>{
  const doc='# Guide\n## Archive\nUnrelated.\n## Rollback\nCall <Widget> and retry safely.\n'
  const {ask,cli,seen}=await fixture(t,(req,res)=>{
    if(req.url==='/index') return reply(res,'<main><a href="/chapter">Read</a></main>')
    const native=req.headers.accept===accept
    reply(res,native?doc:'<main><b>HTML version</b></main>',
      {...fresh,Vary:'Accept','Content-Type':native?'text/markdown; charset=utf-8':'text/html'})
  })
  for(const fetch of [ask,cli]) {
    const item=await fetch('/guide',{query:'Rollback'})
    assert.equal(item.format,'markdown')
    assert.match(item.data,/## Rollback\nCall <Widget>/)
    assert.doesNotMatch(item.data,/Unrelated/)
    const again=await fetch('/guide',{format:'html',filter:'safely'})
    assert.equal(again.cache,'hit')
    assert.match(again.data,/## Rollback/)
    assert.doesNotMatch(again.data,/Archive/)
    const html=await fetch('/guide',{selector:'b'})
    assert.equal(html.data,'HTML version')
    assert.equal(html.cache,'miss')
  }
  assert.deepEqual(seen.map(r=>r.headers.accept),[accept,'*/*',accept,'*/*'])
  await ask('/index',{follow_links:{max_pages:2}})
  assert.equal(seen.at(-2).headers.accept,'*/*')
  assert.equal(seen.at(-1).headers.accept,accept)
})

test('streaming stops prefixes and complete first matches without caching partial bodies',async t=>{
  const meg=1024*1024
  const late='FINAL_UNIQUE_MARKER'
  const parts={
    '/text':['text/plain','hello 🌐\n'.repeat(2000),late],
    '/html':['text/html','<main><p>'+'visible words '.repeat(2000)+'</p>',late+'</main>'],
    '/json':['application/json','{"record":{"id":"complete","tags":[1,2]},"rest":"','"}'],
    '/id':['text/html','<div id="target"><p>normal <em>element</em></p></div><p>','</p>'],
    '/later':['text/html','<article>'+'irrelevant '.repeat(2000),'</article><main>Correct late main</main>']
  }
  const aborted=new Set()
  const {cli,seen}=await fixture(t,(req,res)=>{
    const [type,start,end]=parts[req.url],tail='x'.repeat(4*meg)
    const size=Buffer.byteLength(start)+tail.length+end.length
    res.writeHead(200,{'Content-Type':type,'Content-Length':size,...fresh})
    res.write(start)
    const timer=setTimeout(()=>res.end(tail+end),120)
    res.on('close',()=>{clearTimeout(timer);if(!res.writableEnded)aborted.add(req.url)})
  })
  for(const [path,options] of [['/text',{}],['/html',{}],['/json',{path:'$.record',first_match:true}],
                              ['/id',{selector:'#target',first_match:true}]]) {
    for(let i=0;i<2;i++) {
      const item=await cli(path,{...options,max_bytes:512})
      assert.equal(item.cache,'miss',path)
      assert.equal(item.early_stop,true,JSON.stringify(item))
      if(path==='/json') assert.deepEqual(item.data,{id:'complete',tags:[1,2]})
      else if(path==='/id') assert.equal(item.data,'normal element')
      else assert.ok(item.truncated && item.data.length>20)
    }
    assert.equal(seen.filter(s=>s.path===path).length,2)
    assert.ok(aborted.has(path),path)
  }
  const full=await cli('/text',{filter:late,max_bytes:512})
  assert.equal(full.early_stop,undefined)
  assert.equal(full.cache,'miss')
  assert.equal((await cli('/text',{max_bytes:512})).cache,'hit')
  assert.equal((await cli('/later',{max_bytes:512})).data,'Correct late main')
})

test('default JSON validates the tail, first_match waits for completed values and closed #ids',async t=>{
  const {ask,s,base}=await fixture(t,(req,res)=>{
    if(req.url==='/duplicate') return reply(res,'{"id":1,"id":2}',{'Content-Type':'application/json'})
    if(req.url==='/cut') return reply(res,'{"id":123, "rest":',{'Content-Type':'application/json'})
    if(req.url==='/id') {
      res.writeHead(200,{'Content-Type':'text/html'})
      res.write('<div id="target"><p>start</p><p>still open')
      return setTimeout(()=>res.end('</p>complete</div><div id="target">second</div>'),30)
    }
    res.writeHead(200,{'Content-Type':'application/json'})
    res.write('{"id":123')
    setTimeout(()=>res.end('456,"rest":true}'),30)
  })
  assert.match((await ask('/duplicate',{path:'$.id'})).error,/ambiguous/)
  assert.match((await ask('/cut',{path:'$.id'})).error,/invalid JSON/)
  assert.equal((await ask('/number',{path:'$.id',first_match:true})).data,123456)
  assert.equal((await ask('/duplicate',{path:'$.id',first_match:true})).data,1)
  const id=await ask('/id',{selector:'#target',first_match:true})
  assert.match(id.data,/complete/)
  assert.doesNotMatch(id.data,/second/)
  for(const args of [{path:'$.rows[*]'}, {selector:'p'}, {path:'$.id',query:'late'}, {selector:'#a',follow_links:{}}]) {
    const msg=await s.call('tools/call',{name:'web_query',arguments:{urls:[base+'/cut'],first_match:true,...args}})
    assert.ok(msg.result.isError)
  }
})

test('independent CLI processes reuse only fresh bodies with safe permissions',async t=>{
  const now=new Date().toUTCString(), expires=new Date(Date.now()+120000).toUTCString()
  const policies={
    '/fresh':fresh, '/expires':{Date:now,Expires:expires},'/expired':{Expires:modified},
    '/stale':{...fresh,Age:'121'}, '/no-cache':{'Cache-Control':'no-cache, max-age=99'},
    '/private':{'Cache-Control':'max-age=120, private',ETag:'"secret"'},
    '/no-store':{'Cache-Control':'no-store',ETag:'"secret"'},
    '/vary':{...fresh,Vary:'*',ETag:'"secret"'}, '/zero':{'Cache-Control':'max-age=0',Expires:expires}
  }
  const {cli,cache,seen}=await fixture(t,(req,res)=>reply(res,'<main><h1>Title</h1><p>Body</p></main>',policies[req.url]))
  for(const path of Object.keys(policies)) {
    assert.equal((await cli(path)).cache,'miss')
    const item=await cli(path,{selector:'p'},cache,true)
    assert.equal(item.data,'Body')
    const hit=['/fresh','/expires'].includes(path)
    assert.equal(item.cache,hit?'hit':'miss',path)
    assert.equal(seen.filter(r=>r.path===path).length,hit?1:2,path)
  }
  assert.equal((await cli('/fresh',{},null)).cache,'miss')
  assert.ok(!seen.some(r=>r.headers['if-none-match']))
  assert.equal(statSync(cache).mode&0o777,0o700)
  assert.equal(readdirSync(cache).filter(f=>f.endsWith('.cache')).length,2)
  for(const f of readdirSync(cache)) assert.equal(statSync(join(cache,f)).mode&0o777,0o600)
})

test('CLI disk hits reproject the body and log only newly transferred bytes across processes',async t=>{
  const body='<main><p id="secret-a">Private first</p><p id="secret-b">Private café 🌐</p></main>'
  const {root,base,cache,seen}=await fixture(t,(_,res)=>reply(res,body,fresh))
  const log=join(root,'usage.jsonl')
  const env={...process.env,VIF_FIXTURE_PORT:new URL(base).port,VIF_WEB_CACHE:'0',VIF_LOG:undefined}
  const url=base+'/private-guide'
  const first=await run(binary,['web_query','--cache-dir',cache,'--log',log,
    JSON.stringify({urls:[url],selector:'#secret-a'})],{env,timeout:20000})
  const second=await run(binary,['web',url,'--selector','#secret-b','--json'],{
    env:{...env,VIF_WEB_CACHE:cache,VIF_LOG:log},timeout:20000
  })
  assert.deepEqual(seen.map(r=>[r.method,r.path]),[['GET','/private-guide']])
  const raw=readFileSync(log,'utf8')
  assert.doesNotMatch(raw,/private|secret|café|🌐|https?:|127\.0\.0\.1|vif-v3-/i)
  const events=raw.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(events.length,2)
  for(const [i,{stdout}] of [first,second].entries()) {
    const [item]=JSON.parse(stdout).results
    assert.equal(item.cache,i?'hit':'miss')
    assert.equal(item.data,i?'Private café 🌐':'Private first')
    const event=events[i]
    assert.equal(event.tool,'web_query')
    assert.equal(event.op,'fetch')
    assert.equal(event.ok,true)
    assert.equal(event.error_kind,null)
    assert.equal(event.cache_hit,i===1)
    assert.equal(event.input_bytes,i?0:Buffer.byteLength(body))
    assert.equal(event.output_bytes,Buffer.byteLength(stdout.trimEnd()))
  }
})

test('disk revalidation handles 304, no-store revocation, Last-Modified and validation HEAD',async t=>{
  const gz=gzipSync('<p>Original</p>')
  const headers={'Content-Type':'text/html','Content-Encoding':'gzip','Content-Length':gz.length,
    'Last-Modified':modified,ETag:'"v1-gzip"',Vary:'Accept-Encoding'}
  const {cli,seen}=await fixture(t,(req,res,hits)=>{
    const first=hits.filter(r=>r.path===req.url).length===1
    if(['/head','/changed'].includes(req.url)) {
      if(first) return reply(res,gz,{...headers,Age:'60'})
      if(req.method==='HEAD') return reply(res,'',{...headers,ETag:req.url==='/head'?headers.ETag:'"new"'})
      return reply(res,'<p>New version</p>',fresh)
    }
    if(first) return reply(res,'<p>Original</p>',{'Cache-Control':'no-cache, max-age=120',
      ...(req.url==='/modified'?{'Last-Modified':modified}:{ETag:'"v1"'})})
    if(req.headers['if-none-match'] || req.headers['if-modified-since'])
      return reply(res,'',req.url==='/evict'?{'Cache-Control':'no-store'}:fresh,304)
    return reply(res,'<p>Fresh</p>',fresh)
  })
  for(const path of ['/304','/evict','/modified','/head','/changed']) {
    assert.equal((await cli(path)).cache,'miss')
    const item=await cli(path)
    const refreshed=await cli(path)
    const requests=seen.filter(r=>r.path===path)
    const head=path==='/head'||path==='/changed'
    assert.equal(requests[1].method,head?'HEAD':'GET',path)
    const key=path==='/modified'?'if-modified-since':'if-none-match'
    assert.equal(requests[1].headers[key],path==='/modified'?modified:head?headers.ETag:'"v1"',path)
    if(path==='/changed') {
      assert.equal(item.data,'New version')
      assert.equal(item.cache,'miss')
      assert.equal(requests[2].headers['if-none-match'],undefined)
    } else {
      assert.equal(item.data,'Original',path)
      assert.equal(item.status,head?200:304)
      assert.equal(item.cache,'hit',path)
    }
    assert.equal(refreshed.cache,path==='/evict'?'miss':'hit')
    assert.equal(requests.length,['/evict','/changed'].includes(path)?3:2)
  }
})

test('cache paths refuse symlinks, tolerate corrupt entries and preserve unrelated files',async t=>{
  const {cli,cache,root}=await fixture(t,(req,res)=>reply(res,'<p>Body</p>',fresh))
  await cli('/entry')
  const entry=join(cache,readdirSync(cache).find(f=>f.endsWith('.cache')))
  writeFileSync(entry,'truncated')
  assert.equal((await cli('/entry')).cache,'miss')
  assert.equal((await cli('/entry')).cache,'hit')
  const sentinel=join(root,'unrelated')
  writeFileSync(sentinel,'unchanged',{mode:0o600})
  unlinkSync(entry)
  symlinkSync(sentinel,entry)
  assert.equal((await cli('/entry')).cache,'miss')
  assert.equal(readFileSync(sentinel,'utf8'),'unchanged')
  assert.equal(realpathSync(entry),sentinel)
  const link=join(root,'link')
  symlinkSync(cache,link)
  await cli('/alias',{},link)
  assert.equal((await cli('/alias',{},link)).cache,'miss')
  await cli('/sub',{},join(link,'dir'))
  assert.ok(!readdirSync(cache).includes('dir'))
})

test('32 MiB eviction retains recently read entries and discards the oldest body',async t=>{
  const blob='{"id":1}'+' '.repeat(7*1024*1024)
  const {cli,cache}=await fixture(t,(req,res)=>reply(res,blob,{...fresh,'Content-Type':'application/json'}))
  const ask=path=>cli(path,{path:'$.id'})
  for(const path of ['/one','/two','/three','/four']) assert.equal((await ask(path)).data,1)
  assert.equal((await ask('/one')).cache,'hit')
  assert.equal((await ask('/five')).data,1)
  const files=readdirSync(cache).filter(f=>f.endsWith('.cache'))
  assert.equal(files.length,4)
  assert.ok(files.reduce((total,f)=>total+statSync(join(cache,f)).size,0)<=32*1024*1024)
  assert.equal((await ask('/one')).cache,'hit')
  assert.equal((await ask('/two')).cache,'miss')
})

test('web shortcut, JSON CLI and opt-in MCP share one cache without exposing paths in the schema',async t=>{
  const {base,root,cli,cache,seen}=await fixture(t,(req,res)=>{
    if (req.url==='/data') return reply(res,'{"id":123,"id":456}',{'Content-Type':'application/json'})
    reply(res,'<main><h1>Guide</h1><p>Serve from the disk cache.</p></main>',fresh)
  })
  const port=new URL(base).port
  const env={...process.env,VIF_FIXTURE_PORT:port,VIF_WEB_CACHE:'0'}
  const web=async (...args)=>JSON.parse((await run(binary,['web',...args,'--json'],{env})).stdout).results[0]
  assert.equal((await web(base+'/doc','--cache-dir',cache)).cache,'miss')
  assert.equal((await cli('/doc')).cache,'hit')
  const mcp=server(t,root,port,{VIF_WEB_CACHE:'0'},['--cache-dir',cache])
  const {results:[item]}=await mcp.query('web_query',{urls:[base+'/doc'],selector:'h1'})
  assert.equal(item.cache,'hit')
  assert.equal(item.data,'# Guide')
  assert.equal(seen.length,1)
  assert.equal((await web(base+'/data','--path','$.id','--first-match')).data,123)
  const schema=(await mcp.call('tools/list')).result.tools.find(t=>t.name==='web_query').inputSchema
  assert.equal(schema.properties.first_match.type,'boolean')
  assert.ok(!schema.properties.cache_dir)
  const bad=await mcp.call('tools/call',{name:'web_query',arguments:{urls:[base+'/doc'],cache_dir:cache}})
  assert.ok(bad.result.isError)
})
