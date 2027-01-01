import {test} from 'node:test'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {createSecureServer} from 'node:http2'
import {createServer as createHttpsServer} from 'node:https'
import {spawnSync, execFile} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import assert from 'node:assert/strict'
import {binary, cliTimeout, server} from './mcp.mjs'
import {fixtureServer,tasks} from '../eval/fixtures.mjs'

function pdf() {
  const text='BT /F1 12 Tf 30 60 Td (vif reference) Tj ET'
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  let doc='%PDF-1.4\n', index='xref\n0 6\n0000000000 65535 f \n'
  for (const [i,object] of objects.entries()) {
    index += String(doc.length).padStart(10,'0')+' 00000 n \n'
    doc += `${i+1} 0 obj\n${object}\nendobj\n`
  }
  return doc+index+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+doc.length+'\n%%EOF\n'
}

const transport = [
  'First, select the address. ' + 'Network scope. '.repeat(32) + 'Start here.',
  'Next, configure the transport. ' + 'Use the "safe" mode. '.repeat(36) + 'Keep both options.',
  'Transport negotiation. ' + 'Retry with backoff. '.repeat(23) + 'Continue.',
  'Finally, close the channel. ' + 'Wait for cleanup. '.repeat(26) + 'Done.'
]

async function fixture(t, outside) {
  const seen=[]
  const index='<a href="/via">Read the guide</a>'
  const redirectBody='moved ➜'
  const html='<html><head><title>Guide</title></head><body><nav>Junk</nav><main><p hidden>Junk</p><h1>Guide</h1><p id="api">See <a href="/docs">API</a></p><script>hiddenCode()</script></main></body></html>'
  const srv=createServer((req,res)=>{
    seen.push({path:req.url,socket:req.socket,etag:req.headers['if-none-match']})
    const send=(type,body)=>{res.setHeader('Content-Type',type);res.end(body)}
    if(req.url.startsWith('/long?')) return send('text/plain','long URL data')
    switch(req.url) {
      case '/index':return send('text/html',index)
      case '/via':res.writeHead(302,{Location:'/docs'});return res.end(redirectBody)
      case '/docs':
        res.setHeader('ETag','"rev1"')
        if(req.headers['if-none-match']==='"rev1"') {res.writeHead(304);res.end();return}
        return send('text/html',html)
      case '/redirect': res.writeHead(302,{Location:'/docs'});return res.end()
      case '/escape': res.writeHead(302,{Location:outside+'/docs'});return res.end()
      case '/catalog':return send('text/html',
        '<main><h1>Index</h1><p>Code 100</p></main>'+
        '<nav><a href="/page-a#one">First</a><a href="./page-a#two">Same</a>'+
        '<a href="#same">Here</a><a href="/docs">Ignore by pattern</a>'+
        '<a hidden href="/page-hidden">Hidden</a><a href="/page-b">Second</a></nav>'+
        '<a href="/page-c">Ignore by CSS</a>')
      case '/page-a':
      case '/page-b': {
        const name=req.url.slice(-1)
        setTimeout(()=>send('text/html','<main><h1>Page '+name+'</h1><p>Other</p><p>Code '+
          (seen.some(x=>x.path==='/page-a')&&seen.some(x=>x.path==='/page-b')?'200':'serial')+
          '</p><a href="/page-c">Next</a></main><footer>Code 666</footer>'),60)
        return
      }
      case '/unsafe':return send('text/html',
        '<a href="'+outside+'/docs">off-origin</a><a href="file:///etc/hosts">file</a>'+
        '<a href="https://example.org/">public</a><a href="/escape">bounce</a>'+
        '<a href="/redirect">same-origin redirect</a>')
      case '/log':return send('text/plain','[INFO] ready')
      case '/source':return send('text/plain','<widget>raw</widget>')
      case '/guide.html?v=1':return send('text/html','<a href="#api">API</a><a href="?v=2">Next</a>')
      case '/no': res.writeHead(302,{Location:'file:///etc/hosts'});return res.end()
      case '/js':return send('text/html','<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>')
      case '/json':return send('application/json','{"items":[{"v":"alpha"},{"v":"beta"}]}')
      case '/csv':return send('text/csv','id,name,note\r\n1,"Lee, Sam","a""b"\r\n')
      case '/pdf':return send('application/pdf',pdf())
      case '/manual':return send('text/html',
        '<main><h1>Guide</h1><h2>Obsolete</h2>'+'<p>unrelated prose</p>'.repeat(10000)+
        '<h2>Usage</h2><h3>Retries</h3><p>Rate limit 429</p><p>Backoff 30s</p>'+
        '<h3>Errors</h3><p>HTTP 503</p><p>unrelated</p></main><aside>Backoff 5s</aside>')
      case '/chrome':return send('text/html',
        '<header>Account</header><div>Sign up</div><main><header><h1>Guide</h1></header>'+
        '<div role="navigation">Contents</div><aside>Share</aside><nav>Sections</nav>'+
        '<article><p>Use this command</p><script>blackhole</script><style>blackhole</style>'+
        '<noscript>blackhole</noscript></article></main><footer>Copyright</footer>')
      case '/transport':return send('text/html',
        '<main><h1>Guide</h1><h2>Index</h2><p>Preface</p><h2>Transport</h2>'+
        transport.map(line=>'<p>'+line+'</p>').join('')+'<h2>Appendix</h2><p>Unrelated</p></main>')
      case '/chapters':return send('text/html',
        Array.from({length:12},(_,i)=>'<h2>Channel '+i+'</h2><p>'+'reconnect '.repeat(50)+'ok</p>').join('')+
        '<h2>Footer</h2><p>Unrelated</p>')
      case '/large-text':return send('text/plain','routine work\n'.repeat(8000)+'distinctive signal\n')
      case '/ranked':return send('text/html',
        '<main><h1>Guide</h1><h2>Archive</h2><p>Older storage formats.</p>'+
        '<h2>Migration</h2><p>obsolete instructions</p>'.repeat(2000)+
        '<section><h2>Runtime</h2><h3>Durable checkpoint</h3><p>Commit in order</p>'+
        '<ul><li>Retain markers</li></ul><table><tr><td>TTL</td><td>60</td></tr></table>'+
        '<pre><code>commit --atomic\n# keep this</code></pre></section>'+
        '<h2>Appendix</h2><p>Checkpoints can be durable.</p></main>')
      case '/md':return send('text/markdown',
        '# Intro\r\n'+'ignore\r\n'.repeat(20000)+'## Examples\r\n```sh\r\n# Comment\r\n```\r\nΔ 503\r\n')
      case '/rows':return send('text/csv','id,word\n'+'77,🌍\n'.repeat(100))
      case '/q':return send('text/plain','✦"\n'.repeat(8000))
      case '/backtrack':return send('text/plain','a'.repeat(200)+'!')
      case '/long':return send('text/plain','🌍'.repeat(9000))
      case '/left':
      case '/right': {
        const current=seen.at(-1)
        setTimeout(()=>send('text/plain',seen.filter(x=>x.path==='/left'||x.path==='/right').length===2?current.path:'serial'),80)
        return
      }
      default: res.writeHead(404);res.end('missing')
    }
  })
  srv.listen(0,'127.0.0.1')
  await once(srv,'listening')
  t.after(()=>srv.close())
  return {seen,base:'http://127.0.0.1:'+srv.address().port,index,redirectBody,html}
}

test('pool, conditional GET, per-call projection, parallel requests and ordered failures',async t=>{
  const {seen,base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const ask=async(paths,options={})=>(await s.query('web_query',{urls:paths.map(p=>base+p),...options})).results
  const [first]=await ask(['/docs'],{format:'markdown'})
  assert.match(first.data,/# Guide/)
  assert.doesNotMatch(first.data,/Junk|hiddenCode/)
  const [second]=await ask(['/docs'],{selector:'#api'})
  assert.match(second.data,/API/)
  assert.doesNotMatch(second.data,/Guide/)
  assert.equal(seen[1].etag,'"rev1"')
  assert.equal(second.cache,'hit')
  assert.equal(seen[0].socket,seen[1].socket)
  const [links]=await ask(['/redirect'],{format:'links'})
  assert.ok(links.data.some(x=>x.url===base+'/docs' && x.text==='API'))
  const [anchors]=await ask(['/guide.html?v=1'],{format:'links'})
  assert.deepEqual(anchors.data.map(item=>item.url),[base+'/guide.html?v=1#api',base+'/guide.html?v=2'])
  const [a,b,c,d]=await ask(['/left','/missing','/right','/no'])
  assert.equal(a.data,'/left')
  assert.ok(b.error)
  assert.equal(c.data,'/right')
  assert.ok(d.error)
  const [js]=await ask(['/js'])
  assert.equal(js.needs_browser,true)
  const [json]=await ask(['/json'],{path:'$.items[*].v'})
  assert.deepEqual(json.data,['alpha','beta'])
  const [csv]=await ask(['/csv'],{columns:['name']})
  assert.deepEqual(csv.data,[{name:'Lee, Sam'}])
  const [log,source]=await ask(['/log','/source'])
  assert.equal(log.data,'[INFO] ready')
  assert.equal(source.data,'<widget>raw</widget>')
  const partial=await s.query('web_query',{urls:[base+'/long'],max_tokens:400})
  assert.ok(partial.truncated || partial.results[0].truncated)
  assert.doesNotMatch(JSON.stringify(partial),/�/)
})

test('opt-in web metrics count delivered bodies across URLs, redirects and 304 reuse',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-web-metrics-'))
  const log=join(dir,'metrics.jsonl')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {base,index,redirectBody,html}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port,{VIF_LOG:log})
  const ask=async(paths,options={})=>s.query('web_query',{urls:paths.map(path=>base+path),...options})
  const first=await ask(['/index','/log'],{follow_links:{max_pages:1}})
  assert.equal(first.results.length,3)
  assert.match(first.results[2].data,/# Guide/)
  const cached=await ask(['/docs'])
  assert.equal(cached.results[0].cache,'hit')
  assert.equal(cached.results[0].data,first.results[2].data)
  const small=await ask(['/long','/docs','/missing'],{max_bytes:256})
  assert.ok(small.truncated && small.results.length<3)
  const failed=await ask(['/json'],{path:'$.missing'})
  assert.match(failed.results[0].error,/path not found/)
  const records=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(records.map(row=>row.input_bytes),[
    Buffer.byteLength(index+'[INFO] ready'+redirectBody+html),0,
    Buffer.byteLength('🌍'.repeat(9000)+'missing'),
    Buffer.byteLength('{"items":[{"v":"alpha"},{"v":"beta"}]}')
  ])
  assert.deepEqual(records.map(row=>row.cache_hit),[false,true,true,false])
  assert.deepEqual(records.map(row=>row.truncated),[false,false,true,false])
  assert.deepEqual(records.map(row=>row.error_kind),[null,null,'web_url','web_url'])
  assert.ok(records.every(row=>row.tool==='web_query' && row.op==='fetch'))
  assert.doesNotMatch(JSON.stringify(records),/127\.0\.0\.1|Guide|missing|ready/)
})

test('PDF auto, explicit and filtered queries respect the build option',async t=>{
  const {base,seen}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  for (const options of [{},{format:'pdf'},{filter:'reference'},{format:'pdf',filter:'reference'}]) {
    const {results:[file]}=await s.query('web_query',{urls:[base+'/pdf'],...options})
    if(process.env.VIF_TEST_PDF==='1') assert.match(file.data,/vif reference/)
    else assert.equal(file.error,'vif was built without PDF support')
  }
  assert.equal(seen.length,process.env.VIF_TEST_PDF==='1'?4:2)
})

test('heterogeneous projections share the pool and preserve input order and errors',async t=>{
  const {base,seen}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  await s.query('web_query',{urls:[base+'/docs']})
  const requests=[
    {url:base+'/docs',selector:'#api',format:'text'},
    {url:base+'/left'},{url:base+'/right'},
    {url:base+'/json',path:'$.items[1].v'},
    {url:base+'/csv',columns:['id']},
    {url:base+'/missing'},
    {url:base+'/json',path:'$.items[0].v'},
    {url:base+'/json',path:'$.unknown'}
  ]
  const {results}=await s.query('web_query',{requests})
  assert.deepEqual(results.map(r=>r.url),requests.map(r=>r.url))
  assert.equal(results[0].cache,'hit')
  assert.equal(seen.filter(x=>x.path==='/docs')[1].socket,seen[0].socket)
  assert.deepEqual(results.slice(0,5).map(r=>r.data),['See API','/left','/right','beta',[{id:'1'}]])
  assert.match(results[5].error,/404/)
  assert.equal(results[6].data,'alpha')
  assert.match(results[7].error,/path not found/)
  const count=seen.length
  for(const args of [{requests:[]},{requests:[...requests,...requests,requests[0]]},{requests:[{}]},
      {requests,urls:[base+'/docs']},{requests,follow_links:{max_pages:17}},
      {requests,follow_links:{pattern:'('}},{requests:[{...requests[0],headers:{}}]}]){
    const {result}=await s.call('tools/call',{name:'web_query',arguments:args})
    assert.equal(result.isError,true)
  }
  assert.equal(seen.length,count)
})

test('follows one level concurrently with independent discovery and inherited projections',async t=>{
  const {base,seen}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const requests=[{url:base+'/catalog',format:'markdown',selector:'main',filter:'^Code'},
                  {url:base+'/json',path:'$.items[*].v'}]
  const follow_links={selector:'nav a',pattern:'/page-[a-z]+$',max_pages:2}
  const {results}=await s.query('web_query',{requests,follow_links})
  assert.deepEqual(results.map(r=>r.data),['# Index\nCode 100',['alpha','beta'],
    '# Page a\nCode 200','# Page b\nCode 200'])
  assert.deepEqual(results.map(r=>r.url),['/catalog','/json','/page-a','/page-b'].map(p=>base+p))
  assert.deepEqual(seen.map(x=>x.path).sort(),['/catalog','/json','/page-a','/page-b'])
  const limited=await s.query('web_query',{urls:[base+'/catalog'],follow_links:{max_pages:1}})
  assert.deepEqual(limited.results.map(r=>r.url),[base+'/catalog',base+'/page-a'])
  const clipped=await s.query('web_query',{requests,follow_links,max_bytes:256})
  assert.ok(clipped.truncated)
  assert.ok(clipped.results.length)
  assert.ok(Buffer.byteLength(JSON.stringify(clipped))<=256)
})

test('one web shortcut ranks all six linked guides and retains the linked JSON API',async t=>{
  const site=await fixtureServer()
  t.after(()=>site.close())
  const task=tasks(site.base,'http').http
  const index=site.base+'/index.html', query='current production'
  const env={...process.env,VIF_FIXTURE_PORT:task.fixturePort,VIF_WEB_CACHE:'0',VIF_LOG:undefined}
  const reset=()=>site.select({...task,delay:0})
  const complete=()=>assert.deepEqual(site.coverage(),{required:8,fetched:8,responses:8,latency_ms:0})
  const ask=async flags=>{
    reset()
    const {stdout}=await promisify(execFile)(binary,['web',index,...flags,'--query',query],{env,timeout:cliTimeout(10000)})
    complete()
    return stdout
  }
  const compact=await ask(['--follow'])
  assert.equal(await ask(['--follow','8']),compact)
  for(const value of Object.values(task.expected)) assert.ok(compact.includes(String(value)),String(value))
  assert.match(compact,/stable/)
  assert.doesNotMatch(compact,/Beta integrations|earlier releases/)

  const output=JSON.parse(await ask(['--follow','8','--json']))
  assert.equal(output.truncated,false)
  const guides=output.results.slice(1,7)
  assert.ok(guides.every(r=>r.format==='markdown' && r.data.includes('Current production limits')))
  assert.equal(output.results[7].format,'json')
  assert.equal(output.results[7].data.stable.version,task.expected.version)
  reset()
  const s=server(t,process.cwd(),task.fixturePort,{VIF_WEB_CACHE:'0'})
  const request={urls:[index],query,follow_links:{max_pages:8}}
  assert.deepEqual(await s.query('web_query',request),output)
  complete()
  assert.equal((await s.query('web_query',{...request,follow_links:{}})).results.length,5)
})

test('follow mode rejects off-origin links and every off-origin redirect before connecting',async t=>{
  const outside=await fixture(t)
  const {base,seen}=await fixture(t,outside.base)
  const s=server(t,process.cwd(),new URL(base).port)
  const {results}=await s.query('web_query',{urls:[base+'/unsafe'],follow_links:{}})
  assert.deepEqual(results.map(r=>r.url),['/unsafe','/escape','/redirect'].map(p=>base+p))
  assert.match(results[1].error,/origin/)
  assert.match(results[2].data,/Guide/)
  assert.deepEqual(seen.map(x=>x.path).sort(),['/docs','/escape','/redirect','/unsafe'])
  const seed=await s.query('web_query',{urls:[base+'/escape'],follow_links:{}})
  assert.match(seed.results[0].error,/origin/)
  assert.equal(outside.seen.length,0)
})

test('PCRE2 filters before clipping and retains only relevant section headings',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const urls=[base+'/manual']
  const filter='(?i)rate limit|backoff|HTTP (?=5)'
  const {results:[match],truncated}=await s.query('web_query',{
    urls,format:'markdown',filter,selector:'main',max_bytes:256
  })
  assert.equal(match.data,'# Guide\n## Usage\n### Retries\nRate limit 429\nBackoff 30s\n### Errors\nHTTP 503')
  assert.equal(truncated,false)
  const {results:[md,log,missing,js]}=await s.query('web_query',{
    urls:[base+'/md',base+'/log',base+'/source',base+'/js'],filter:'^Δ \\d+|ready$'
  })
  assert.equal(md.data,'# Intro\n## Examples\nΔ 503')
  assert.equal(log.data,'[INFO] ready')
  assert.equal(missing.data,'')
  assert.equal(js.needs_browser,true)
  const {results:[attack]}=await s.query('web_query',{urls:[base+'/backtrack'],filter:'^(a+)+$'})
  assert.match(attack.error,/regex.*limit/i)
  for(const options of [{filter:'('},{filter:'x'.repeat(2049)},{filter,format:'links'}]){
    const {result}=await s.call('tools/call',{name:'web_query',arguments:{urls,...options}})
    assert.equal(result.isError,true)
  }
})

test('main content by default, include_chrome and CSS opt into visible navigation',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const url=base+'/chrome'
  const {results:[plain,full,explicit]}=await s.query('web_query',{
    include_chrome:true,requests:[{url,include_chrome:false},{url},{url,selector:'nav'}]
  })
  assert.equal(plain.data,'# Guide\nUse this command')
  for(const term of ['Account','Sign up','Contents','Share','Sections','Copyright'])
    assert.ok(full.data.includes(term))
  assert.doesNotMatch(full.data,/blackhole/)
  assert.equal(explicit.data,'Sections')
})

test('a ranked section preserves all paragraphs and whitespace around a late winning chunk',async t=>{
  const {base,seen}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const {results:[item],truncated}=await s.query('web_query',{urls:[base+'/transport'],query:'transport negotiation'})
  assert.equal(seen.length,1)
  assert.equal(item.data,['# Guide','## Transport',...transport].join('\n'))
  assert.equal(truncated,false)
  assert.ok(!item.truncated)
  assert.deepEqual(item.omitted_headings,['Index','Appendix'])
  // Count escapes but reserve nothing for a truncation flag or optional TOC
  // when the complete section fits exactly.
  const {omitted_headings,...withoutIndex}=item
  const max_bytes=Buffer.byteLength(JSON.stringify({results:[withoutIndex],truncated:false}))
  const exact=await s.query('web_query',{urls:[base+'/transport'],query:'transport negotiation',max_bytes})
  assert.equal(exact.results[0].data,item.data)
  assert.equal(exact.truncated,false)
})

test('ranked output uses its byte allowance beyond eight chunks and clips oversized pages around matches',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const urls=[base+'/chapters'],query='reconnect'
  const full=await s.query('web_query',{urls,query})
  assert.equal(full.truncated,false)
  assert.equal(full.results[0].data.match(/## Channel /g).length,12)
  assert.doesNotMatch(full.results[0].data,/Unrelated/)
  const clipped=await s.query('web_query',{urls,query,max_bytes:2200})
  assert.equal(clipped.truncated,true)
  assert.ok(Buffer.byteLength(JSON.stringify(clipped))<=2200)
  const late=await s.query('web_query',{urls:[base+'/large-text'],query:'distinctive signal',max_bytes:640})
  assert.match(late.results[0].data,/distinctive signal/)
  assert.equal(late.truncated,true)
})

test('goal ranking retrieves late sections, code, lists, tables and omitted headings',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const urls=[base+'/ranked']
  const prefix=await s.query('web_query',{urls,max_bytes:640})
  assert.equal(prefix.truncated,true)
  assert.ok(prefix.results[0].omitted_headings.includes('Durable checkpoint'))
  const text=await s.query('web_query',{urls,format:'text',max_bytes:640})
  assert.equal(text.truncated,true)
  assert.ok(text.results[0].omitted_headings.includes('Durable checkpoint'))
  assert.match(text.results[0].data,/^Guide\n/)
  const query='durable checkpoint'
  const {results:[hit]}=await s.query('web_query',{urls,query,max_bytes:640})
  assert.match(hit.data,/^# Guide\n## Runtime\n### Durable checkpoint\nCommit in order/)
  assert.match(hit.data,/- Retain markers\nTTL 60/)
  assert.match(hit.data,/commit --atomic\n# keep this/)
  assert.doesNotMatch(hit.data,/obsolete instructions/)
  assert.ok(hit.omitted_headings.includes('Archive'))
  assert.ok(!hit.omitted_headings.includes('Durable checkpoint'))
  for(const max_bytes of [256,768,4096]){
    const result=await s.query('web_query',{urls:[base+'/manual'],query:'backoff',max_bytes})
    assert.match(result.results[0].data,/Backoff 30s/)
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=max_bytes)
  }
})

test('request-specific query overrides defaults and follows the same links before filtering',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  const requests=[{url:base+'/catalog',query:'Code'},{url:base+'/manual'},
                  {url:base+'/json',path:'$.items[0].v'}]
  const follow_links={selector:'nav a',pattern:'/page-[a-z]+$',max_pages:2}
  const {results}=await s.query('web_query',{requests,query:'Backoff',follow_links})
  assert.match(results[0].data,/Code 100/)
  assert.match(results[1].data,/Backoff 30s/)
  assert.equal(results[2].data,'alpha')
  assert.equal(results.length,5)
  for (const item of results.slice(3)) assert.match(item.data,/Code 200/)
  for(const bad of [{query:42},{query:'x'.repeat(2049)},{include_chrome:'yes'}]){
    const {result}=await s.call('tools/call',{name:'web_query',arguments:{urls:[base+'/docs'],...bad}})
    assert.equal(result.isError,true)
  }
})

test('serialized budget preserves partial results, complete rows and UTF-8',async t=>{
  const {base}=await fixture(t)
  const s=server(t,process.cwd(),new URL(base).port)
  for(const [options,limit] of [[{max_tokens:64},256],[{max_tokens:250},1000],[{max_tokens:256},1024],
    [{max_bytes:256},256],[{max_tokens:131072,max_bytes:256},256]]){
    const res=await s.query('web_query',{urls:[base+'/q'],...options})
    const encoded=JSON.stringify(res)
    assert.ok(res.truncated)
    assert.ok(res.results[0].data.startsWith('✦"'))
    assert.doesNotMatch(encoded,/�/)
    assert.ok(Buffer.byteLength(encoded)<=limit)
    assert.ok(Buffer.byteLength(encoded)>limit-20)
    const rows=await s.query('web_query',{urls:[base+'/rows'],...options})
    assert.ok(rows.truncated)
    assert.ok(rows.results[0].data.length>0)
    for (const row of rows.results[0].data) assert.deepEqual(row,{id:'77',word:'🌍'})
  }
  const urls=[base+'/long?'+ 'a'.repeat(300),base+'/q']
  const small=await s.query('web_query',{urls,max_bytes:360})
  assert.equal(small.results[0].url_index,0)
  assert.equal(small.results[0].data,'long URL data')
  assert.ok(small.results[1].data.startsWith('✦"'))
  assert.ok(small.truncated)
})

test('fixture mode confines direct and redirected requests to a single origin',async t=>{
  const outside=await fixture(t)
  const {base}=await fixture(t,outside.base)
  const s=server(t,process.cwd(),new URL(base).port)
  const urls=[base+'/escape',outside.base+'/docs','https://example.org/']
  const {results}=await s.query('web_query',{urls})
  assert.equal(results.length,urls.length)
  for (const item of results) assert.match(item.error,/outside configured fixture/)
  const off=server(t,process.cwd(),0)
  const disabled=await off.query('web_query',{urls:[outside.base+'/docs']})
  assert.match(disabled.results[0].error,/outside configured fixture/)
  assert.equal(outside.seen.length,0)
})

test('private destinations and unsupported protocols fail closed',async t=>{
  const {seen,base}=await fixture(t)
  const s=server(t,process.cwd())
  for (const url of [base+'/docs','file:///etc/hosts',base.replace('http://','http://user@')+'/docs']) {
    const {result}=await s.call('tools/call',{name:'web_query',arguments:{urls:[url]}})
    assert.ok(result.isError || JSON.parse(result.content[0].text).results[0].error)
  }
  assert.equal(seen.length,0)
})

test('HTTPS batches negotiate one multiplexed connection and retain HTTP/1.1 fallback',async t=>{
  const required=process.env.VIF_REQUIRE_HTTP2==='1'
  const dir=mkdtempSync(join(tmpdir(),'vif-https-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  // An ephemeral, loopback-only certificate avoids network and system trust changes.
  writeFileSync(join(dir,'cert.cnf'),`[req]
prompt=no
distinguished_name=dn
x509_extensions=ext
[dn]
CN=127.0.0.1
[ext]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:TRUE
extendedKeyUsage=serverAuth
`)
  const generated=spawnSync('openssl',['req','-newkey','rsa:2048','-nodes','-x509','-days','1',
    '-config','cert.cnf','-keyout','key.pem','-out','cert.pem'],{cwd:dir,encoding:'utf8'})
  if(!required && generated.error?.code==='ENOENT') return t.skip('Local TLS test requires openssl')
  assert.equal(generated.status,0,generated.stderr)
  const ca=join(dir,'cert.pem')
  const tls={key:readFileSync(join(dir,'key.pem')),cert:readFileSync(ca)}
  for(const h2 of [true,false]){
    const srv=h2 ? createSecureServer({...tls,allowHTTP1:true}) : createHttpsServer(tls)
    const versions=[],paths=[]
    let connections=0,active=0,peak=0
    srv.on('secureConnection',()=>connections++)
    srv.on('request',(req,res)=>{
      versions.push(req.httpVersion)
      paths.push(req.url)
      peak=Math.max(peak,++active)
      setTimeout(()=>{
        active--
        if(req.url==='/index'){
          res.setHeader('content-type','text/html')
          res.end('<a href="/a">A</a><a href="/b">B</a>')
        }else res.end(req.url)
      },50)
    })
    srv.listen(0,'127.0.0.1')
    await once(srv,'listening')
    t.after(()=>srv.close())
    const port=srv.address().port,base='https://127.0.0.1:'+port
    const args={urls:[base+'/index',base+'/other'],follow_links:{max_pages:2}}
    const {stdout}=await promisify(execFile)(binary,['web_query',JSON.stringify(args)],{
      env:{...process.env,VIF_FIXTURE_PORT:String(port),VIF_FIXTURE_CA:ca},timeout:cliTimeout(10000)
    })
    const {results}=JSON.parse(stdout)
    if(!required && results.length && results.every(row=>row.error==='libcurl lacks HTTPS support'))
      return t.skip('Linked libcurl lacks HTTPS support')
    assert.deepEqual(results.map(row=>row.error).filter(Boolean),[])
    assert.deepEqual(results.slice(1).map(row=>row.data),['/other','/a','/b'])
    assert.deepEqual(paths.sort(),['/a','/b','/index','/other'])
    assert.equal(peak,2)
    if(h2 && versions.includes('2.0')){
      assert.ok(versions.every(v=>v==='2.0'))
      assert.equal(connections,1,'batch and follow-ups should share a single TLS session')
    }else{
      if(h2 && required) assert.fail('Standalone release must negotiate HTTP/2')
      if(h2) t.diagnostic('Linked libcurl negotiated HTTP/1.1 only')
      assert.ok(versions.every(v=>v==='1.1'))
      assert.ok(connections>=2)
    }
  }
})
