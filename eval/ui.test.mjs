// Exercise the actual browser program in Node. No DOM package, network or model.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {createState} from './ui_data.mjs'

const page = readFileSync(new URL('./ui.html',import.meta.url),'utf8')
const program = page.match(/<script nonce="__NONCE__">([\s\S]*?)<\/script>/)[1]
const tick = ()=>new Promise(resolve=>setImmediate(resolve))
async function browser(data,search='',localStorage) {
  const elements = new Map(), handlers = {}, requests = [],scrolled=[],copied=[]
  const get = id=>{
    if (!elements.has(id)) elements.set(id,{id,innerHTML:'',open:!['repeatDialog','clearDialog'].includes(id),
      focus(){},showModal(){this.open=true},close(){this.open=false},
      addEventListener(key,callback){handlers[id+':'+key]=handlers[key]=callback}})
    return elements.get(id)
  }
  const document={getElementById:get,querySelectorAll:()=>[],querySelector:s=>s.startsWith('meta')?{content:s.includes('vif-preview-token')?'preview-session':'session'}:
      {scrollIntoView(){scrolled.push(s)},closest:()=>null},
    addEventListener(key,callback){handlers[key]=callback}}
  const location={origin:'http://127.0.0.1:4173',search}
  const context={document,AbortSignal,URLSearchParams,window:{location,localStorage,matchMedia:()=>({matches:false}),
      addEventListener(key,callback){handlers[key]=callback},setTimeout(){},
      history:{replaceState(_,title,path){location.search=new URL(path,location.origin).search}},
      navigator:{clipboard:{writeText:async value=>copied.push(value)}}},
    setInterval(fn,ms){handlers.poll=fn; handlers.interval=ms},
    async fetch(path,options){
      requests.push({path,options})
      if(path==='/api/run')return {ok:true,json:async()=>({id:'a'.repeat(32)})}
      if(path==='/api/preview'){
        const result=await handlers.preview(JSON.parse(options.body))
        return {ok:!result.error,json:async()=>result}
      }
      if(path==='/api/clear-skipped'){
        const result=await handlers.clear(JSON.parse(options.body))
        return {ok:!result.error,status:result.status||200,json:async()=>result}
      }
      if(path==='/api/rerun'){
        const {id}=JSON.parse(options.body)
        const result=handlers.result??{id,status:'pending'}
        return {ok:!result.error,json:async()=>result}
      }
      return {ok:true,text:async()=>JSON.stringify(data)}
    }}
  runInNewContext(program,context,{timeout:1000})
  await tick()
  function click(key,value,id,fields={}){
    const btn={dataset:{key,value,...fields},id,hasAttribute:()=>false}
    return handlers.click({target:{closest:()=>btn}})
  }
  const confirm=()=>handlers['repeatForm:submit']({preventDefault(){}})
  const repeat=key=>click(null,key,'rerun')
  const posts=()=>requests.filter(r=>r.path==='/api/rerun').map(r=>JSON.parse(r.options.body))
  return {get,click,handlers,requests,location,copied,scrolled,html:()=>get('app').innerHTML,confirm,repeat,posts}
}
const load=()=>createState({usagePath:'',abPath:''})()

function repeatable(){
  const data=load(),id='a'.repeat(32)
  const arm={wall_ms:1600,input_tokens:200,uncached_input_tokens:100,llm_turns:2,calls:[]}
  const turn={id,mode:'watch',observed:'vif',transport:'cli',model:'gpt-6-astra',ts_ms:1000,
    status:'done',rerun:'ready',preview:'... service ...',cwd_name:'app',base:arm,vif:arm}
  // Deliberately share the short and full ID across both ledgers.
  const step={id,mode:'step',observed:'base',transport:'cli',ts_ms:500,status:'done',rerun:'ready',
    base:{command:'cat src/app.js',ms:5,bytes:512,ok:true},vif:{command:'vif code_query',ms:4,bytes:220,ok:true}}
  data.canRun=true
  data.live.rows.push(turn)
  data.steps.rows.push(step)
  return {data,id,turn,step}
}

test('Re-run both confirms fresh sessions, posts only a cached ID, and pins the live row through completion',async()=>{
  const {data,id,turn}=repeatable()
  const app=await browser(data)
  assert.match(app.html(),/Re-run both/)
  app.repeat(id)
  assert.equal(app.get('repeatDialog').open,true)
  assert.match(app.get('repeatScope').textContent,/model tokens.*read-only/)
  assert.equal(app.get('repeatText').hidden,true)
  assert.equal(app.get('repeatLocation').hidden,true)
  assert.deepEqual(app.posts(),[])
  app.click(null,null,'cancelRepeat')
  assert.equal(app.get('repeatDialog').open,false)
  await app.confirm()
  assert.deepEqual(app.posts(),[])
  app.repeat(id)
  await Promise.all([app.confirm(),app.confirm()])
  assert.deepEqual(app.posts(),[{type:'turn',id}])
  const post=app.requests.find(r=>r.path==='/api/rerun').options
  assert.equal(post.method,'POST')
  assert.equal(post.headers['Content-Type'],'application/json')
  assert.equal(post.headers['X-Vif-Token'],'session')
  assert.equal(app.location.search,'?tab=live&id='+id)
  assert.equal(app.requests.at(-1).path,'/api/state?tab=live&id='+id)
  assert.match(app.html(),/Re-run queued/)
  assert.doesNotMatch(app.html(),/id="rerun"/)
  data.live.rows.unshift({...turn,id:'b'.repeat(32),ts_ms:8900,preview:'New task'})
  for(const [status,label] of [['pending','Queued'],['replaying','Running'],['error','Re-run failed'],['done','Re-run both']]){
    Object.assign(turn,{status,rerun_ms:7200000})
    await app.handlers.poll()
    const panel=app.html().split('id="detail"')[1]
    assert.ok(panel.includes(label),status)
    assert.ok(panel.includes(turn.preview))
    assert.match(panel,/\d\d:\d\d:\d\d · Re-run \d\d:\d\d:\d\d/)
    assert.doesNotMatch(panel,/Original|>Replay</)
  }
})

test('older write turns require the exact prompt and project folder, never a shortened preview',async()=>{
  const {data,id,turn}=repeatable()
  Object.assign(turn,{rerun:'prompt',write:true})
  const app=await browser(data)
  app.repeat(id)
  assert.match(app.get('repeatScope').textContent,/model tokens.*disposable copy.*deleted/)
  assert.match(app.get('repeatInstructions').textContent,/original prompt and project folder/)
  assert.equal(app.get('repeatPreview').textContent,turn.preview)
  assert.equal(app.get('repeatPrompt').value,'')
  assert.equal(app.get('repeatCwd').value,'')
  await app.confirm()
  assert.match(app.get('repeatMessage').textContent,/original prompt/)
  app.get('repeatPrompt').value=turn.preview
  await app.confirm()
  assert.match(app.get('repeatMessage').textContent,/shortened preview/)
  app.get('repeatPrompt').value='Fix the service test'
  await app.confirm()
  assert.match(app.get('repeatMessage').textContent,/project folder/)
  assert.deepEqual(app.posts(),[])
  app.get('repeatCwd').value='/project/app'
  app.handlers.result={error:'Prompt mismatch <b>try again</b>'}
  await app.confirm()
  assert.equal(app.get('repeatDialog').open,true)
  assert.equal(app.get('repeatMessage').textContent,app.handlers.result.error)
  assert.equal(app.get('repeatMessage').innerHTML,'')
  assert.equal(app.get('confirmRepeat').disabled,false)
  app.handlers.result=null
  app.get('repeatPrompt').value='Fix the service code'
  await app.confirm()
  assert.deepEqual(app.posts()[1],{type:'turn',id,prompt:'Fix the service code',cwd:'/project/app'})
  assert.equal(app.get('repeatPrompt').value,'')
  assert.equal(app.get('repeatCwd').value,'')
  assert.doesNotMatch(app.html()+app.location.search,/Fix the service code|\/project\/app/)
  Object.assign(turn,{replacement:true,rerun_ms:2000})
  await app.handlers.poll()
  assert.match(app.html(),/Re-entered prompt/)
})

test('step confirmations distinguish local reads and repeated web GETs, preserving historical bytes and clocks',async()=>{
  const {data,id,step}=repeatable()
  const app=await browser(data,'?tab=steps&id='+id)
  app.repeat('steps:'+id)
  assert.match(app.get('repeatScope').textContent,/current workspace.*No model tokens/)
  assert.equal(app.get('repeatLocation').hidden,true)
  await app.confirm()
  assert.deepEqual(app.posts(),[{type:'step',id}])
  assert.equal(app.location.search,'?tab=steps&id='+id)
  Object.assign(step,{local:true,rerun_ms:9000})
  Object.assign(step.base,{recorded_ms:.009666,recorded_bytes:4096})
  await app.handlers.poll()
  for(const label of ['Local run','current workspace','0.009666 ms','4,096 B','512 B','−3,584 B','5.000 ms'])
    assert.ok(app.html().includes(label),label)
  assert.doesNotMatch(app.html(),/matched the original byte count|>Original</)
  Object.assign(step,{web:true,rerun:'folder'})
  await app.handlers.poll()
  app.repeat('steps:'+id)
  assert.match(app.get('repeatScope').textContent,/GET requests over the network/)
  assert.match(app.get('repeatInstructions').textContent,/Only the folder name was saved/)
  assert.equal(app.get('repeatCwd').value,'.')
  app.get('repeatCwd').value='  '
  await app.confirm()
  assert.equal(app.posts().length,1)
  app.get('repeatCwd').value='/where/work'
  await app.confirm()
  assert.deepEqual(app.posts().at(-1),{type:'step',id,web:true,cwd:'/where/work'})
  Object.assign(step,{rerun:'ready',rerun_ms:10000})
  await app.handlers.poll()
  app.repeat('steps:'+id)
  assert.equal(app.get('repeatLocation').hidden,true)
  await app.confirm()
  assert.deepEqual(app.posts().at(-1),{type:'step',id,web:true})
})

test('missing permission, skipped or active rows, stale consent and saved studies cannot submit a re-run',async()=>{
  const {data,id,turn}=repeatable()
  const app=await browser(data,'?tab=live&id='+id)
  app.repeat(id)
  turn.write=true
  await app.handlers.poll()
  await app.confirm()
  assert.match(app.get('repeatMessage').textContent,/changed/)
  app.handlers['repeatDialog:cancel']({preventDefault(){}})
  for(const fields of [{status:'observing'},{status:'pending'},{status:'replaying'},{status:'skipped (write)'},
    {status:'done',active:'vif'},{active:null,rerun:'folder'},{rerun:null}]){
    Object.assign(turn,fields)
    await app.handlers.poll()
    assert.doesNotMatch(app.html(),/id="rerun"/)
    app.repeat(id)
    assert.equal(app.get('repeatDialog').open,false)
  }
  turn.rerun='ready'
  data.canRun=false
  await app.handlers.poll()
  assert.doesNotMatch(app.html(),/id="rerun"/)
  app.repeat(id)
  await app.confirm()
  data.canRun=true
  await app.handlers.poll()
  app.click('tab','bench')
  assert.doesNotMatch(app.html(),/id="rerun"/)
  assert.deepEqual(app.posts(),[])
})

function proxyExample(id='u-0-'+'b'.repeat(20), ts_ms=720) {
  return {id,tool:'proxy',op:'compress',ts_ms,elapsed_us:520,ok:true,cache_hit:true,truncated:true,
    input_bytes:10240,output_bytes:2048,replaced:3,tool_outputs:6,cache_hits:2}
}
function useProxy(data,...rows) {
  const first=rows[0]
  data.usage.proxyRows=rows
  data.usage.rows=[...rows]
  if (!first) {delete data.usage.proxy; return}
  data.usage.proxy={calls:rows.length,errors:rows.filter(r=>!r.ok).length,elapsed_us:520,median_ms:.52,p95_ms:.52,
    input_bytes:first.input_bytes,output_bytes:first.output_bytes,
    tokens_saved:Math.round((first.input_bytes-first.output_bytes)/4),replaced:first.replaced,
    tool_outputs:first.tool_outputs,cache_hits:first.cache_hits}
}

test('proxy-only sessions land in Live queries, with the original detail also in the tool feed',async()=>{
  const data=load(), app=await browser(data), row=proxyExample()
  useProxy(data,row)
  await app.handlers.poll()
  assert.match(app.get('nav').innerHTML,/data-value="live" aria-pressed="true"/)
  assert.match(app.html(),/Vif proxy[\s\S]*8\.0 KiB saved[\s\S]*2,048 tokens[\s\S]*2\/6 local prefix hits/)
  assert.match(app.html(),/class="proxy-link[^"]*" data-key="filter" data-value="proxy"/)
  assert.doesNotMatch(app.html(),/View feed/)
  assert.match(app.html(),/Proxy request details/)
  app.click('tab','usage')
  assert.match(app.html(),/Proxy requests/)
  assert.match(app.html(),/Median overhead[\s\S]*0\.520 ms/)
  assert.match(app.html(),/8\.0 KiB[\s\S]*2,048/)
  assert.match(app.html(),/Local prefix hits[\s\S]*2 ?\/ ?6/)
  assert.match(app.html(),/provider/)
  assert.match(app.html(),/Compressed/)
  assert.doesNotMatch(app.html(),/Cut|Truncated|Tool calls/)
  app.click('selected',row.id)
  assert.equal(app.location.search,'?tab=usage&id='+row.id)
  data.usage.proxy.tool_outputs=row.tool_outputs=null
  data.usage.summary.calls=1
  await app.handlers.poll()
  assert.match(app.html(),/Tool calls/)
  assert.match(app.html(),/2 ?\/ ?3[\s\S]*compressed outputs/)
  assert.match(app.html(),/1 of 2 events/)
})

test('both proxy views show request drift offsets, output shaping and summary counts only when recorded',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data)
  assert.doesNotMatch(app.html(),/Prefix drift|Output shaper/)
  Object.assign(row,{prefix_drift:'system_prompt_changed',prefix_drift_offset:0,
    output_shaper_mode:'terse',output_shaper_holdout:true})
  Object.assign(data.usage.proxy,{prefix_drift:{system_prompt_changed:1,tools_changed:2},
    output_shaper_modes:{terse:1,concise:2},output_shaper_holdouts:1})
  await app.handlers.poll()
  for (const tab of ['live','usage']) {
    app.click('tab',tab)
    for (const label of ['Tools changed <b>2','concise <b>2','1 held out',
      'System prompt changed · byte 0','Output shaper</span><b>terse · held out'])
      assert.ok(app.html().includes(label),tab+' '+label)
  }
})

test('both proxy views distinguish schema savings from unchanged tool outputs',async()=>{
  const data=load(),row={...proxyExample(),input_bytes:0,output_bytes:0,tool_outputs:0,replaced:0,cache_hits:0}
  useProxy(data,row)
  const app=await browser(data)
  assert.doesNotMatch(app.html(),/Tool schemas/)
  Object.assign(row,{tools_raw_bytes:4096,tools_sent_bytes:1024,tools_saved_bytes:3072})
  Object.assign(data.usage.proxy,{tools_raw_bytes:8192,tools_sent_bytes:2048,tools_saved_bytes:6144,tools_samples:2,calls:2})
  await app.handlers.poll()
  for(const tab of ['live','usage']){
    app.click('tab',tab)
    const visible=app.html().replace(/<[^>]+>/g,'')
    for (const label of ['Tool schemas 8.0 KiB → 2.0 KiB · 6.0 KiB saved',
      'Tool schemas4,096 B → 1,024 B · 3,072 B saved','Schemas reduced'])
      assert.ok(visible.includes(label),tab+' '+label)
    assert.doesNotMatch(visible,/Pass-through/)
  }
})

test('proxy views show masked category totals and distinguish masking from compression',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data)
  assert.doesNotMatch(app.html(),/Secrets masked/)
  Object.assign(row,{masked_secrets:{AWS:1,GITHUB:2},output_bytes:row.input_bytes})
  data.usage.proxy.masked_secrets={AWS:9,GITHUB:2}
  await app.handlers.poll()
  for(const tab of ['live','usage']){
    app.click('tab',tab)
    const visible=app.html().replace(/<[^>]+>/g,'')
    for (const label of ['Secrets masked 11','Secrets masked3 · AWS 1 · GITHUB 2','After masking','Counts exclude reused prefixes'])
      assert.ok(visible.includes(label),tab+' '+label)
  }
})

test('both proxy views distinguish recall from gross savings and compare billed output by group',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data)
  assert.doesNotMatch(app.html(),/Recall|Shaped|Holdout/)
  Object.assign(row,{recalled_blobs:1,recalled_bytes:400,output_shaper_mode:'terse',output_shaper_holdout:true})
  Object.assign(data.usage.proxy,{recalled_blobs:3,recalled_bytes:1334,output_shaper_tokens:{
    shaped:{count:3,median:9,mean:13},holdout:{count:2,median:14.5,mean:14.5}}})
  await app.handlers.poll()
  for(const tab of ['live','usage']){
    app.click('tab',tab)
    const visible=app.html().replace(/<[^>]+>/g,'')
    for (const label of ['Recall 3 blobs · 1,334 B','Recall1 blob · 400 B','gross',
      'Shaped (n=3) · median 9 · mean 13','Holdout (n=2) · median 14.5 · mean 14.5'])
      assert.ok(visible.includes(label),tab+' '+label)
  }
})

test('provider metrics separate local prefix hits from provider cache and omit missing values',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data)
  assert.doesNotMatch(app.html(),/id="preview"|Median TTFT|Reported cost|Upstream request/)
  Object.assign(row,{prefix_bytes:1152345,suffix_bytes:123456,input_tokens:2000,cached_tokens:1500,output_tokens:70,ttft_ms:124.5,stream_ms:560,cost:0})
  Object.assign(data.usage.proxy,{calls:5,provider_cache_pct:65.5,cache_samples:4,median_ttft_ms:130,ttft_samples:5,
    cached_tokens:6550,input_tokens:10000,cost:.000021,cost_samples:2})
  await app.handlers.poll()
  for(const tab of ['live','usage']){
    app.click('tab',tab)
    for(const label of ['Provider cache <b>65.5%</b> (4/5)','Median TTFT <b>130.0 ms','Reported cost <b>$0.0000</b> (2/5)','title="$0.000021 · ',
      '6,550 / 10,000 input tokens reused upstream','Request prefix reused</span><b>1,152,345 B','Unchanged settings</span><b>123,456 B','75.0% · 1,500 / 2,000 input tokens','Output tokens</span><b>70',
      '124.5 ms','560.0 ms','$0.00','local prefix hits'])
      assert.ok(app.html().includes(label),tab+' '+label)
  }
})

test('cost keeps full precision on hover and savings use reported inputs, even without cache coverage',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  const p=data.usage.proxy
  p.cost_samples=1
  const app=await browser(data,'?tab=live&id='+row.id)
  for(const [cost,label] of [[3.09580117,'3.10'],[.1,'0.10'],[.0624,'0.062'],[.01,'0.010'],[.004219,'0.0042'],[0,'0.00']]){
    p.cost=row.cost=cost
    await app.handlers.poll()
    assert.ok(app.html().includes('Reported cost <b>$'+label+'</b>'))
    assert.ok(app.html().includes('title="$'+cost+'">$'+label+'</span>'))
    assert.doesNotMatch(app.html(),/Est\. saved/)
  }
  Object.assign(p,{cost:3.09580117,reported_input_tokens:4096,input_tokens:1024})
  await app.handlers.poll()
  for(const tab of ['live','usage']){
    app.click('tab',tab)
    assert.ok(app.html().includes('Est. saved <b class="win">~$1.55</b>'))
    assert.ok(app.html().includes('($3.09580117 ÷ 4,096) × (8,192 ÷ 4)'))
  }
  for(const change of [{cost:0},{reported_input_tokens:0},{output_bytes:p.input_bytes}]){
    Object.assign(p,{cost:3.09580117,reported_input_tokens:4096,output_bytes:2048},change)
    await app.handlers.poll()
    assert.doesNotMatch(app.html(),/Est\. saved/)
  }
})

test('combined savings show both signed sources and leave output change scoped to steps',async()=>{
  const data=load()
  Object.assign(data.steps.summary,{pairs:1,base:{bytes:100,ms:3},vif:{bytes:132,ms:2}})
  const app=await browser(data,'?tab=live')
  assert.match(app.html(),/Est\. tokens saved<\/div><div class="value loss">−8<\/div><span class="small">Read steps · 4 B\/tok/)
  useProxy(data,proxyExample())
  await app.handlers.poll()
  assert.match(app.html(),/Output change<\/div><div class="value loss">\+32\.0%/)
  assert.match(app.html(),/Est\. tokens saved<\/div><div class="value win">\+2,040<\/div><span class="small">Steps −8 · Proxy \+2,048 \(4 B\/tok\)/)
  data.steps.summary=load().steps.summary
  await app.handlers.poll()
  assert.match(app.html(),/\+2,048<\/div><span class="small">Vif proxy · 4 B\/tok/)
})

test('local preview requires an explicit click and its own CSRF token, escapes text, and remains outside history',async()=>{
  const data=load(), row={...proxyExample(),preview:true}
  useProxy(data,row)
  const app=await browser(data,'?tab=live&id='+row.id)
  const posts=()=>app.requests.filter(r=>r.path==='/api/preview')
  assert.equal(posts().length,0)
  assert.match(app.html(),/id="preview"/)
  app.handlers.preview=()=>({path:'/cache/<blob>',kept:'hello <img src=x>',dropped:'</pre><script>alert(1)</script>'})
  const toggle=()=>app.click(null,null,'preview',{id:row.id})
  await toggle()
  assert.equal(posts().length,1)
  const {options}=posts()[0]
  assert.equal(options.method,'POST')
  assert.equal(options.headers['X-Vif-Token'],'preview-session')
  assert.deepEqual(JSON.parse(options.body),{id:row.id})
  assert.match(app.html(),/cache\/&lt;blob&gt;[\s\S]*Kept[\s\S]*hello &lt;img[\s\S]*Dropped[\s\S]*&lt;script&gt;/)
  assert.doesNotMatch(app.html(),/<script>|<img /)
  data.usage.proxy.calls++
  await app.handlers.poll()
  assert.equal(posts().length,1)
  assert.match(app.html(),/hello &lt;img/)
  assert.equal(app.location.search,'?tab=live&id='+row.id)
  const reloaded=await browser(data,app.location.search)
  assert.doesNotMatch(reloaded.html(),/hello &lt;img/)
  assert.ok(!reloaded.requests.some(r=>r.path==='/api/preview'))
  await toggle()
  assert.doesNotMatch(app.html(),/hello &lt;img/)
  app.click('tab','usage')
  assert.equal(posts().length,1)
  app.handlers.preview=()=>({error:'/secret/path'})
  await toggle()
  assert.match(app.html(),/Preview unavailable/)
  assert.doesNotMatch(app.html(),/secret\/path|hello &lt;img/)
})

test('switching rows or tabs invalidates late and previously opened proxy previews',async()=>{
  const data=load(), a={...proxyExample(),preview:true}, b={...a,id:'u-1-'+'c'.repeat(20)}
  useProxy(data,a,b)
  const app=await browser(data)
  let finish
  const toggle=()=>app.click(null,null,'preview',{id:a.id})
  const result={path:'row-a.txt',kept:'row-a-kept',dropped:'row-a-dropped'}
  app.handlers.preview=()=>new Promise(resolve=>{finish=resolve})
  const pending=toggle()
  assert.match(app.html(),/Loading preview/)
  app.click('selected',b.id)
  finish(result)
  await pending
  assert.doesNotMatch(app.html(),/row-a|Loading preview/)
  app.click('selected',a.id)
  assert.doesNotMatch(app.html(),/row-a/)
  app.handlers.preview=()=>result
  await toggle()
  assert.match(app.html(),/row-a-kept/)
  app.click('tab','usage')
  assert.doesNotMatch(app.html(),/row-a/)
  await toggle()
  assert.match(app.html(),/row-a-kept/)
  app.location.search='?tab=live&id='+a.id
  await app.handlers.popstate()
  assert.doesNotMatch(app.html(),/row-a/)
})

test('All interleaves proxy requests by time without scoring them as turns, steps, wins or skips',async()=>{
  const {data,turn,step}=repeatable(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data,'?tab=live')
  const list=()=>app.html().split('id="queries"')[1].split('<div class="foot">')[0]
  const ids=()=>[...list().matchAll(/data-key="selected" data-value="([^"]+)"/g)].map(m=>m[1])
  assert.deepEqual(ids(),[turn.id,row.id,'steps:'+step.id])
  assert.match(list(),/6 tool outputs[\s\S]*kind proxy[\s\S]*10\.0 KiB[\s\S]*2\.0 KiB[\s\S]*−80%[\s\S]*~2,048 tok/)
  assert.doesNotMatch(app.html(),/Show skipped/)
  for(const filter of ['turn','step','rollup','write','win','loss','pending']){
    app.click('filter',filter)
    assert.ok(!ids().includes(row.id),filter)
  }
  app.click('filter','proxy')
  assert.equal(app.location.search,'?tab=live')
  assert.deepEqual(ids(),[row.id])
  assert.match(app.html(),/data-value="proxy" aria-pressed="true">Proxy/)
  const detail=app.html().split('id="detail"')[1]
  for(const text of ['Standard Codex (Raw)','Vif Proxy (Compressed)','10,240 B','2,048 B','~2,048','3 / 6','2 / 6','0.520 ms','Copy link'])
    assert.ok(detail.includes(text),text)
  assert.doesNotMatch(detail,/Re-run both|NaN|undefined|Infinity|Turn speedup/)
  app.repeat(row.id)
  assert.equal(app.get('repeatDialog').open,false)
  assert.deepEqual(app.posts(),[])
})

test('proxy selections share a live URL and stay pinned through polls and reloads',async()=>{
  const {data}=repeatable(), row=proxyExample()
  useProxy(data,row)
  const app=await browser(data)
  app.click('selected',row.id)
  const path='?tab=live&id='+row.id
  assert.equal(app.location.search,path)
  assert.ok(app.html().includes('data-tab="live" data-id="'+row.id+'"'))
  await app.click(null,null,'copy',{tab:'live',id:row.id})
  assert.equal(app.copied.at(-1),app.location.origin+'/'+path)
  const opened=await browser(data,path)
  assert.equal(opened.requests[0].path,'/api/state'+path)
  assert.equal(opened.scrolled.length,1)
  data.usage.proxyRows.unshift({...row,id:'u-1-'+'a'.repeat(20),ts_ms:8900,elapsed_us:890})
  await opened.handlers.poll()
  assert.ok(opened.html().includes('data-value="'+row.id+'" aria-pressed="true"'))
  assert.match(opened.html().split('id="detail"')[1],/0\.520 ms/)
  assert.equal(opened.scrolled.length,1)
  assert.equal(opened.location.search,path)
  opened.click('tab','usage')
  assert.equal(opened.location.search,'?tab=usage')
})

test('pass-through, empty history, legacy totals and failed proxy calls report no fictitious savings',async()=>{
  const data=load(), row={...proxyExample(),input_bytes:0,output_bytes:0,tool_outputs:0,replaced:0,cache_hits:0}
  useProxy(data,row)
  const app=await browser(data)
  assert.match(app.html(),/Pass-through/)
  const detail=()=>app.html().split('id="detail"')[1]
  assert.doesNotMatch(detail(),/NaN|undefined|Infinity|−0%|0 \/ 0/)
  Object.assign(row,{input_bytes:1234,output_bytes:1234,tool_outputs:null})
  await app.handlers.poll()
  assert.match(detail(),/Pass-through/)
  assert.doesNotMatch(detail(),/null|undefined|NaN/)
  Object.assign(row,{ok:false,output_bytes:0})
  await app.handlers.poll()
  assert.match(detail(),/Error/)
  assert.doesNotMatch(detail(),/−100%|309 tok|Re-run both|NaN/)
  assert.doesNotMatch(app.html(),/Show skipped/)
})

test('proxy errors distinguish HTTP responses, disconnects, local failures and legacy records in both views',async()=>{
  for(const [error_kind,http_status,label] of [
    ['upstream_4xx',429,'Upstream HTTP response'],['upstream_5xx',503,'Upstream HTTP response'],
    ['client_abort',200,'Client disconnected'],['upstream_error',200,'Provider reported an error'],
    ['upstream_disconnect',null,'Upstream disconnected'],['proxy',null,'Local proxy failure'],
    ['proxy',undefined,'Cause unrecorded']
  ]){
    const data=load(),row={...proxyExample(),ok:false,error_kind,http_status}
    if(error_kind==='upstream_disconnect')Object.assign(row,{curl_code:56,retry_curl_code:52,post_bytes:720001})
    useProxy(data,row)
    data.usage.proxy.failures={local:1,upstream:6,client:2,unknown:3}
    const app=await browser(data)
    for(const tab of ['live','usage']){
      app.click('tab',tab)
      app.click('selected',row.id)
      const html=app.html()
      assert.ok(html.includes(label),tab+' '+label)
      assert.match(html,/1 local · 6 upstream · 2 client · 3 unknown/)
      if(http_status)assert.ok(html.includes('HTTP '+http_status))
      if(http_status===null)assert.match(html,/No response/)
      if(error_kind==='upstream_disconnect') {
        assert.match(html,/Retried after curl 52/)
        assert.match(html,/curl 56/)
        assert.match(html,/Upstream POST/)
      }
      if(http_status===undefined)assert.doesNotMatch(html,/Local proxy failure|HTTP status/)
      assert.doesNotMatch(html,/Failed before forwarding|Compression failed|undefined|NaN/)
    }
  }
})

test('Since now resets the proxy bar and results together and keeps the selected filter live',async()=>{
  const data=load(), row=proxyExample()
  useProxy(data,row)
  let saved
  const storage={getItem:()=>saved,setItem:(_,v)=>{saved=v},removeItem:()=>{saved=null}}
  const app=await browser(data,'?tab=live',storage)
  app.click('filter','proxy')
  useProxy(data)
  await app.click('range','now')
  assert.equal(app.requests.at(-1).path,'/api/state?since='+saved)
  assert.doesNotMatch(app.html(),/8\.0 KiB saved|6 tool outputs|class="proxy-link/)
  assert.doesNotMatch(app.html(),/Vif proxy · 4 B\/tok/)
  assert.match(app.html(),/Waiting for proxy requests[\s\S]*Choose All history to see earlier requests/)
  assert.doesNotMatch(app.html(),/Compare a question about your project|Wins start at/)
  const next={...row,id:'u-1-'+'a'.repeat(20),ts_ms:Number(saved)+1,input_bytes:3072,tool_outputs:4}
  useProxy(data,next)
  await app.handlers.poll()
  assert.match(app.html(),/1\.0 KiB saved/)
  assert.match(app.html(),/\+256<\/div><span class="small">Vif proxy · 4 B\/tok/)
  assert.match(app.html(),/4 tool outputs/)
  assert.match(app.html(),/data-value="proxy" aria-pressed="true">Proxy/)
  assert.doesNotMatch(app.html(),/6 tool outputs/)
  data.usage.proxyRows.push(row)
  const link=await browser(data,'?tab=live&id='+row.id,storage)
  assert.match(link.html(),/predates the current view and is excluded from totals/)
  assert.match(link.html(),/1\.0 KiB saved/)
  assert.doesNotMatch(link.html(),/8\.0 KiB saved/)
})

test('links restore exact turn, step, usage and benchmark details and survive refresh and navigation',async()=>{
  const data=load(), id='c'.repeat(32)
  const side={wall_ms:3521,llm_turns:2,input_tokens:245,calls:[]}
  const turn={id,mode:'watch',transport:'cli',status:'done',model:'gpt-6-astra',preview:'Where is the default?',
    ts_ms:42,base:side,vif:side}
  const step={id,mode:'step',ts_ms:9,observed:'base',status:'done',transport:'cli',
    base:{command:'cat config.js',ok:true,ms:2,bytes:500},vif:{command:'vif code_query',ok:true,ms:1,bytes:100}}
  const usage={id:'u-0-'+'a'.repeat(20),tool:'code_query',op:'read',ts_ms:22,input_bytes:123,output_bytes:45,
    elapsed_us:878,ok:true,cache_hit:true,truncated:false}
  data.live.rows.push({...turn,id:'b'.repeat(32),ts_ms:800,preview:'Newer'},turn)
  data.steps.rows.push(step)
  data.usage.rows.push({...usage,id:'u-1-'+'b'.repeat(20),elapsed_us:47},usage)
  const b=data.benchmarks[1].rows.find(r=>r.session==='warm')
  const app=await browser(data)
  for(const [tab,value,detail] of [['live',id,'Where is the default?'],['steps',id,'Read step details'],
      ['usage',usage.id,'878 µs'],['bench',b.id,b.preview]]) {
    const key=tab==='steps'?'steps:'+value:value
    app.click('tab',tab==='steps'?'live':tab)
    if(tab==='bench')app.click('study','mcp')
    app.click('selected',key)
    const query='?tab='+tab+'&id='+value
    assert.equal(app.location.search,query)
    assert.ok(app.html().includes('Copy link'))
    await app.click(null,null,'copy',{tab,id:value})
    assert.equal(app.copied.at(-1),app.location.origin+'/'+query)
    const opened=await browser(data,query)
    assert.equal(opened.requests[0].path,'/api/state'+query)
    assert.ok(opened.html().includes('data-value="'+key+'" aria-pressed="true"'),tab)
    assert.ok(opened.html().split('id="detail"')[1].includes(detail),detail)
    if(tab!=='usage')assert.equal(opened.scrolled.length,1)
    if(tab==='bench')assert.match(opened.html(),/MCP · paired/)
    data.live.rows[0].ts_ms++
    await opened.handlers.poll()
    assert.ok(opened.html().includes('data-value="'+key+'" aria-pressed="true"'))
    assert.equal(opened.location.search,query)
  }
  app.location.search='?tab=live&id='+id
  await app.handlers.popstate()
  assert.match(app.html(),/Where is the default/)
  turn.status='skipped (write)'
  await app.handlers.poll()
  assert.match(app.html(),/skipped \(write\)/)
  data.live.rows.pop()
  await app.handlers.poll()
  assert.match(app.html(),/Linked row unavailable/)
  assert.doesNotMatch(app.html(),/Query details/)
  app.location.search=''
  await app.handlers.popstate()
  assert.match(app.html(),/Query details/)
})

test('live and step prefixes expand to stable links, select the row and scroll only once',async()=>{
  for (const tab of ['live','steps']) {
    const {data,id}=repeatable()
    const key=tab==='live'?id:'steps:'+id
    const query='?tab='+tab+'&id='
    data[tab].resolvedId=id
    const app=await browser(data,query+id.slice(0,8).toUpperCase())
    assert.equal(app.requests[0].path,'/api/state'+query+id.slice(0,8))
    assert.equal(app.location.search,query+id)
    assert.ok(app.html().includes('data-value="'+key+'" aria-pressed="true"'))
    assert.equal(app.scrolled.length,1)
    delete data[tab].resolvedId
    await app.handlers.poll()
    assert.equal(app.requests.at(-1).path,'/api/state'+query+id)
    assert.equal(app.scrolled.length,1)
    assert.doesNotMatch(app.html(),/Linked row unavailable|Reconnecting/)
  }
})

test('unresolved and malformed links stay on the dashboard and never select an arbitrary row',async()=>{
  const {data,id}=repeatable()
  const query='?tab=live&id='+id.slice(0,8)
  data.live.loading=true
  const app=await browser(data,query)
  assert.match(app.html(),/Looking up this row/)
  data.live.loading=false
  data.live.ambiguous=true
  await app.handlers.poll()
  assert.match(app.html(),/Multiple rows match this ID/)
  assert.doesNotMatch(app.html(),/Query details/)
  assert.equal(app.location.search,query)
  delete data.live.ambiguous
  data.live.resolvedId=id
  await app.handlers.poll()
  assert.equal(app.location.search,'?tab=live&id='+id)
  assert.match(app.html(),/Query details/)
  delete data.live.resolvedId
  app.location.search='?tab=live&id=deadbeef'
  await app.handlers.popstate()
  assert.match(app.html(),/Linked row unavailable/)
  assert.equal(app.requests.at(-1).path,'/api/state?tab=live&id=deadbeef')
  for (const q of ['?tab=live&id=bad','?tab=live&id=','?id=%3Cimg%3E','?tab=__proto__&id=deadbeef',
                   '?tab=live&id=12345678&id=90abcdef']) {
    app.location.search=q
    await app.handlers.popstate()
    assert.match(app.html(),/Linked row unavailable/)
    assert.doesNotMatch(app.html(),/<img>|Query details/)
    assert.equal(app.requests.at(-1).path,'/api/state?tab=live')
  }
  app.click('tab','live')
  assert.match(app.html(),/Query details/)
})

test('Writes separates disposable coding turns and the modal always starts read-only',async()=>{
  const data=load()
  data.canRun=true
  const side={wall_ms:4500,input_tokens:2000,uncached_input_tokens:500,llm_turns:4,files_changed:1,calls:[]}
  const row={id:'a'.repeat(32),mode:'watch',transport:'cli',model:'gpt-6-astra',ts_ms:12345,
    status:'done',preview:'Fix the test',write:true,snapshot:'turn_start',clone_ms:12,diff_match:true,
    base:{...side,calls:[{kind:'shell',op:'rg',ms:3,bytes:450,ok:true}]},
    vif:{...side,wall_ms:2250,calls:[{kind:'vif',op:'locate',ms:1,bytes:90,ok:true}]}}
  data.live.rows.push(row)
  Object.assign(data.live.summary,{write_pairs:1,both_edited:1,identical_edits:1})
  const {click,get,html,handlers,requests}=await browser(data)
  click('filter','turn')
  assert.doesNotMatch(html(),/Fix the test/)
  click('filter','write')
  for(const label of ['Writes','Write Turn','Standard Codex','Vif','2.00×','Files changed','Clone isolated',
      'Identical diffs','Turn-start snapshot','excluded from timing','vif locate','1 write pair','1 identical diff'])
    assert.ok(html().includes(label),label)
  row.snapshot='current'
  row.diff_match=false
  row.vif.calls.push({kind:'vif',op:'check',ok:true})
  row.base.calls.push({kind:'shell',op:'node',ok:true})
  Object.assign(data.live.summary,{write_pairs:7,both_edited:7,identical_edits:3})
  await handlers.poll()
  assert.match(html(),/7 write pairs · 7 with edits on both sides · 3 identical diffs/)
  assert.match(html(),/badge faint">Both edited differently/)
  assert.match(html(),/Both final calls reported success/)
  assert.match(html(),/Correctness is unscored/)
  assert.doesNotMatch(html(),/matching diffs|tests passed/i)
  assert.match(html(),/original fix may already be present/)
  row.diff_counts={paths:0,content:1,modes:2}
  row.vif.calls[1].ok=false
  await handlers.poll()
  assert.match(html(),/1 file with different contents · 2 files with different permissions/)
  assert.doesNotMatch(html(),/Both final calls reported success/)
  row.base.files_changed=0
  await handlers.poll()
  assert.match(html(),/Only Vif edited/)
  row.vif.files_changed=0
  row.diff_match=true
  delete row.diff_counts
  await handlers.poll()
  assert.match(html(),/No file changes/)
  assert.doesNotMatch(html(),/badge faint">Identical diffs/)
  assert.match(page,/Allow isolated clone writes/)
  click(null,null,'new')
  assert.equal(get('write').checked,false)
  get('mode').value='mcp'
  get('write').checked=true
  handlers.change()
  assert.equal(get('mode').disabled,true)
  assert.match(get('scope').textContent,/two temporary copies/)
  get('prompt').value='Fix the test'
  get('cwd').value='.'
  await handlers.submit({preventDefault(){}})
  const body=JSON.parse(requests.find(r=>r.path==='/api/run').options.body)
  assert.deepEqual(body,{write:true,mode:'cli',cwd:'.',prompt:'Fix the test'})
  click(null,null,'new')
  assert.equal(get('write').checked,false)
  assert.equal(get('mode').disabled,false)
})

test('self-contained page uses real saved pairs and interactive session and outcome filters',async()=>{
  assert.doesNotMatch(page,/A\/B|<script[^>]+src=|https?:\/\//)
  const {get,click,handlers,html}=await browser(load())
  assert.equal(handlers.interval,1000)
  assert.match(get('nav').innerHTML,/Live queries.*Live tool feed.*Saved benchmarks/)
  assert.match(html(),/20\/20 passed both ways/)
  assert.match(html(),/1\.48×/)
  assert.match(html(),/<h1>Standard Codex vs <span class="win">Vif<\/span><\/h1>/)
  assert.match(html(),/<span>Standard Codex \(s\)<\/span><span>Vif \(s\)<\/span>/)
  assert.match(html(),/Speedup = total Standard Codex time ÷ total Vif time/)
  assert.doesNotMatch(page,/Old Way|vif Way|\.entry\.hd[^{]*\{[^}]*text-transform:uppercase/)
  assert.match(html(),/vif locate/)
  click('session','warm')
  assert.match(html(),/10\/10 passed both ways/)
  click('filter','loss')
  assert.doesNotMatch(html(),/class="badge win"/)
  assert.match(html(),/Loss ·/)
  click('study','mcp')
  assert.match(html(),/16\/16 passed both ways/)
  click('session','all')
  assert.match(html(),/32\/32 passed both ways/)
  click('tab','usage')
  assert.match(html(),/No usage recorded/)
  click('tab','live')
  assert.match(html(),/No comparisons yet/)
  click(null,null,'new')
  assert.equal(get('run').hidden,true)
})

test('live replays show the original side, call evidence, exact deltas and escaped labels',async()=>{
  const data=load()
  data.canRun=true
  const {handlers,html,get,click,requests}=await browser(data)
  const row={id:'a'.repeat(32),mode:'watch',observed:'base',transport:'cli',model:'gpt-6-astra',
    status:'replaying',active:'vif',preview:'<img onerror=alert(1)>',cwd_name:'<script>',ts_ms:1000,
    base:{wall_ms:10000,input_tokens:2000,llm_turns:3,calls:[{kind:'shell',op:'rg',ms:5,bytes:450,ok:true}]},
    vif:{status:'running',started_ms:1234,calls:[]}}
  data.live.rows.push(row)
  await handlers.poll()
  assert.match(html(),/Running Vif in a read-only session/)
  assert.match(html(),/Original/)
  assert.doesNotMatch(html(),/<img|<script>/)
  click('filter','pending')
  assert.match(html(),/class="spin"/)
  row.status='done'
  row.answer_match=true
  row.vif={wall_ms:5000,llm_turns:2,input_tokens:1000,calls:[{kind:'vif',op:'agg',ms:1,bytes:90,ok:true}]}
  await handlers.poll()
  assert.match(html(),/No queries match this filter/)
  click('filter','win')
  for (const part of ['2.00×','5.000 s faster','−50.0% input','1 fewer model turn','vif agg','450 B','90 B','Identical answer text'])
    assert.ok(html().includes(part),part)
  click(null,null,'new')
  assert.equal(get('run').hidden,false)
  get('prompt').value='What is the default?'
  get('cwd').value='.'
  get('mode').value='cli'
  await handlers.submit({preventDefault(){}})
  const post=requests.find(r=>r.path==='/api/run')
  assert.equal(post.options.headers['X-Vif-Token'],'session')
  assert.deepEqual(JSON.parse(post.options.body),{prompt:'What is the default?',cwd:'.',mode:'cli'})
  assert.equal(get('prompt').value,'')
  assert.equal(get('dialog').open,false)
})

test('the live view follows an observed turn, labels fallback models and explains image skips',async()=>{
  const data=load()
  data.canRun=true
  const row={id:'b'.repeat(32),mode:'watch',observed:'base',transport:'cli',model:'provider/example-model',
    status:'observing',preview:'Is PDF enabled in CMakeLists.txt?',ts_ms:1000,
    base:{status:'running',started_ms:1000,calls:[]}}
  data.live.rows.push(row)
  const {handlers,html,click}=await browser(data)
  assert.match(html(),/Live turn/)
  assert.match(html(),/provider\/example-model/)
  row.status='replaying';row.active='vif'
  row.vif={status:'running',model:'gpt-6-astra',fallback_reason:'provider_unsupported',calls:[]}
  await handlers.poll()
  assert.ok(html().includes('Model fallback · provider/example-model → gpt-6-astra'))
  data.live.rows.unshift({...row,id:'c'.repeat(32),status:'skipped (image)',reason:'image',vif:undefined})
  await handlers.poll()
  click('filter','skipped')
  assert.match(html(),/This turn contains an image/)
  assert.doesNotMatch(html(),/Model fallback/)
})

test('step-level turns show measured tools, link individual steps and stay separate from full turns',async()=>{
  const {data,step}=repeatable()
  const id='c'.repeat(32)
  const row={id,mode:'rollup',transport:'mixed',preview:'Mixed <script> query',ts_ms:9000,
    status:'done',step_count:2,step_ids:[step.id,'d'.repeat(32)],reason:'external_action',
    base:{ms:15.5,bytes:4100},vif:{ms:7.75,bytes:1025}}
  data.live.rows.unshift(row)
  const {html,click,location,handlers}=await browser(data)
  const detail=()=>html().split('id="detail"')[1]
  for(const phrase of ['Step-level · 2 steps timed','Win · 2.00×','7.750 ms faster','4,100 B','1,025 B',
    'Standard Codex','Vif','external action','75.0% estimated tokens saved','?tab=steps&amp;id='+step.id])
    assert.ok(detail().includes(phrase),phrase)
  assert.doesNotMatch(detail(),/NaN|undefined|<script>|Re-run both|Model turns/)
  for(const filter of ['step','turn','loss']){
    click('filter',filter)
    assert.doesNotMatch(html(),/Mixed &lt;script&gt; query/)
  }
  for(const filter of ['win','rollup','all']){
    click('filter',filter)
    assert.match(detail(),/Mixed &lt;script&gt; query/)
  }
  click('selected',id)
  assert.equal(location.search,'?tab=live&id='+id)
  const linked=await browser(data,location.search)
  assert.match(linked.html(),/Step-level turn details/)
  row.vif.ms=31
  await handlers.poll()
  click('filter','loss')
  assert.match(detail(),/Loss · 0\.50×/)
  assert.match(detail(),/15\.500 ms slower/)
})

test('a shared web response excludes public download time in both lanes',async()=>{
  const {data,step}=repeatable()
  Object.assign(step,{web:true,local:true,sharedWeb:true})
  const {html}=await browser(data,'?tab=steps&id='+step.id)
  assert.match(html(),/shared public response on loopback/)
  assert.match(html(),/exclude the public download/)
  assert.doesNotMatch(html(),/GET includes address checks and network time/)
})

test('All and Steps show the measured Vif transport in the row and details, including CLI fallback',async()=>{
  const {data,step}=repeatable()
  Object.assign(step,{local:true,ts_ms:2000,observed:'vif',observed_transport:'mcp'})
  for(const search of ['','?tab=steps&id='+step.id]){
    step.transport='vif1'
    const app=await browser(data,search)
    const panels=()=>app.html().split('id="detail"')
    for(const panel of panels())assert.match(panel,/kind transport vif1"[^>]*>VIF1<\/span>/)
    assert.match(panels()[1],/persistent socket/)
    assert.match(panels()[1],/MCP/)
    assert.doesNotMatch(panels()[1],/Both sides use local timings including process startup/)
    step.transport='cli'
    await app.handlers.poll()
    for(const panel of panels()){
      assert.match(panel,/kind transport cli"[^>]*>CLI<\/span>/)
      assert.doesNotMatch(panel,/VIF1|persistent socket/)
    }
    delete step.transport
    await app.handlers.poll()
    assert.match(app.html(),/Read step details/)
    assert.doesNotMatch(app.html(),/kind transport|undefined/)
  }
})

test('a VIF1 step with a recorded Standard Codex time describes the socket replay',async()=>{
  const {data,step}=repeatable()
  step.transport='vif1'
  const app=await browser(data,'?tab=steps&id='+step.id)
  assert.match(app.html(),/Standard Codex uses the recorded tool duration\. Vif uses a persistent socket/)
  assert.doesNotMatch(app.html(),/measures a fresh process/)
})

test('step details distinguish daemon launch from a reused connection',async()=>{
  const {data,step}=repeatable()
  step.local=true
  step.vif.daemon={launched:false,connect_us:73,request_us:154}
  const app=await browser(data,'?tab=steps&id='+step.id)
  assert.match(app.html(),/reused the daemon.*73 µs.*154 µs/)
  step.vif.daemon.launched=true
  await app.handlers.poll()
  assert.match(app.html(),/started the daemon/)
})

test('local paired limits and launch order are visible and clipped steps are unscored',async()=>{
  const {data,step}=repeatable()
  Object.assign(step,{status:'incomplete',local:true,first_arm:'vif'})
  Object.assign(step.vif,{paired_limits:true,error:'output_limit',ok:false})
  const {html}=await browser(data,'?tab=steps&id='+step.id)
  assert.match(html(),/Vif ran first/)
  assert.match(html(),/128 KiB budget/)
  assert.match(html(),/Output capped\. Excluded from speedup totals/)
  assert.doesNotMatch(html(),/Replay failed/)
})

test('live queries separate step timings and payloads from turn metrics, hide skipped noise and switch filters',async()=>{
  const data=load()
  data.canRun=true
  const step={id:'a'.repeat(32),mode:'step',ts_ms:3000,observed:'base',status:'done',transport:'cli',
    base:{command:'rg -n "<img>" src/',ms:14.125,bytes:1024,ok:true},
    vif:{command:'vif code_query {"op":"search","pattern":"<img>"}',ms:7.0625,bytes:256,ok:true}}
  data.steps.rows.push(step)
  Object.assign(data.steps.summary,{pairs:1,total:1,wins:1,speedup:2,base:step.base,vif:step.vif})
  const turn={id:'b'.repeat(32),mode:'watch',observed:'base',transport:'cli',status:'done',
    model:'gpt-6-astra',preview:'Show me the default',ts_ms:2000,
    base:{wall_ms:6000,input_tokens:45,llm_turns:2,calls:[]},vif:{wall_ms:9000,input_tokens:90,llm_turns:2,calls:[]}}
  data.live.rows.push({...turn,id:'c'.repeat(32),status:'skipped (write)',preview:'[private]',ts_ms:4000},turn)
  const {click,handlers,html}=await browser(data)
  for(const label of ['Read steps','Full turns','Step speedup','Turn speedup','1,024 B','~256','~64',
    '75.0% estimated tokens saved','Win · 2.00×','14.125 ms','Show skipped (1)','Standard Codex','Vif','Full Turn'])
    assert.ok(html().includes(label),label)
  assert.match(html(),/<span>Standard Codex<\/span><span>Vif<\/span>/)
  assert.match(html(),/<h3 class="old">Standard Codex<\/h3>[\s\S]*<h3 class="win">Vif<\/h3>/)
  assert.doesNotMatch(html(),/<img>|\[private\]/)
  click('filter','turn')
  assert.match(html(),/Show me the default/)
  assert.doesNotMatch(html(),/rg -n|vif code_query/)
  click('filter','step')
  assert.match(html(),/vif code_query/)
  assert.doesNotMatch(html(),/Show me the default/)
  click('filter','skipped')
  assert.match(html(),/skipped \(write\)/)
  click('filter','loss')
  assert.match(html(),/Loss · 0.67×/)
  click('filter','win')
  assert.match(html(),/Win · 2.00×/)
  step.base.recorded_ms=0.010584
  await handlers.poll()
  assert.match(html(),/Codex reported 0.010584 ms for Standard Codex/)
  assert.match(html(),/Re-timed/)
  delete step.base.recorded_ms
  step.status='unmatched'
  click('filter','step')
  await handlers.poll()
  assert.match(html(),/Clock gap/)
  assert.match(html(),/excluded from speedups/)
  click('filter','pending')
  assert.match(html(),/No queries match/)
  step.status='replaying'
  step.vif.ms=step.vif.bytes=null
  await handlers.poll()
  assert.match(html(),/Timing the read-only counterpart/)
  assert.doesNotMatch(html(),/NaN|Infinity|undefined/)
})

function crowded(){
  const fixture=repeatable(),{data,turn}=fixture
  const dead=['skipped (write)','skipped (image)','unused','incomplete','failed','error','timeout','cancelled']
  const skipped=Array.from({length:44},(_,i)=>({...turn,id:i.toString(16).padStart(32,'0'),
    ts_ms:8000-i,preview:'[private]',status:dead[i%dead.length],vif:undefined}))
  data.live.rows.unshift(...skipped)
  data.live.summary.clearable=skipped.length
  return {...fixture,skipped}
}

test('Since now survives reload, clears old pins and can return to all history without a mutation',async()=>{
  const {data,id}=crowded()
  let saved
  const storage={getItem:()=>saved,setItem:(key,value)=>{saved=value},removeItem:()=>{saved=undefined}}
  const query='?tab=live&id='+id
  const app=await browser(data,query,storage)
  assert.match(app.html(),/Since now/)
  const start=Date.now()
  await app.click('range','now')
  assert.ok(Number(saved)>=start)
  assert.equal(app.requests.at(-1).path,'/api/state?since='+saved)
  assert.equal(app.location.search,'?tab=live')
  assert.match(app.html(),/Waiting for new comparisons/)
  assert.doesNotMatch(app.html(),/Clear skipped|cat src|service/)
  app.click('tab','usage')
  assert.match(app.html(),/Waiting for new calls/)
  app.click('tab','bench')
  assert.match(app.html(),/Saved benchmarks/)
  assert.doesNotMatch(app.html(),/data-key="range"/)
  const reloaded=await browser(load(),'',storage)
  assert.match(reloaded.html(),/Waiting for new comparisons/)
  const linked=await browser(data,query,storage)
  assert.equal(linked.requests[0].path,'/api/state'+query+'&since='+saved)
  assert.match(linked.html(),/predates the current view and is excluded from totals/)
  assert.match(linked.html(),/service/)
  await linked.click('range','all')
  assert.equal(saved,undefined)
  assert.equal(linked.requests.at(-1).path,'/api/state'+query)
  assert.match(linked.html(),/Show skipped \(44\)/)
  assert.match(linked.html(),/cat src/)
  assert.doesNotMatch(linked.html(),/predates the current view/)
  for(const {requests} of [app,reloaded,linked])assert.ok(requests.every(r=>r.path.startsWith('/api/state')))
  const blocked=await browser(data)
  await blocked.click('range','now')
  assert.match(blocked.html(),/Waiting for new comparisons/)
})

test('live defaults to comparisons, even with only steps left, and linked skips reveal just one exception',async()=>{
  const {data,skipped}=crowded()
  const app=await browser(data)
  assert.match(app.html(),/Show skipped \(44\)/)
  assert.match(app.html(),/Clear skipped/)
  assert.match(app.html(),/cat src\/app.js/)
  assert.match(app.html().split('id="detail"')[1],/service/)
  assert.doesNotMatch(app.html(),/\[private\]|Live turn/)
  app.click('filter','skipped')
  assert.match(app.html(),/Hide skipped/)
  assert.match(app.html(),/skipped \(write\)/)
  app.click('filter','all')
  assert.doesNotMatch(app.html(),/\[private\]/)
  const linked=await browser(data,'?tab=live&id='+skipped[0].id)
  assert.match(linked.html(),/skipped \(write\)/)
  assert.equal((linked.html().match(/data-key="selected"/g)||[]).length,3)
  assert.match(linked.html(),/cat src\/app.js/)
  data.live.rows.pop()
  const steps=await browser(data)
  assert.match(steps.html(),/Read step details/)
  assert.doesNotMatch(steps.html(),/\[private\]|Live turn/)
})

test('All and Pending lead with every live observation, newest first, without moving explicit pins',async()=>{
  const {data,turn,id}=crowded()
  const earlier={...turn,id:'b'.repeat(32),ts_ms:100,status:'observing',preview:'Earlier turn'}
  const later={...earlier,id:'c'.repeat(32),ts_ms:200,preview:'Later turn'}
  const keys=app=>Array.from(app.html().matchAll(/data-key="selected" data-value="([^"]+)"/g),m=>m[1])
  const panel=app=>app.html().split('id="detail"')[1]
  const app=await browser(data,'?tab=live')
  const pinned=await browser(data,'?tab=live&id='+id)
  data.live.rows.push(earlier,later)
  await app.handlers.poll()
  await pinned.handlers.poll()
  assert.deepEqual(keys(app),[later.id,earlier.id,id,'steps:'+id])
  assert.match(panel(app),/Later turn/)
  assert.match(panel(pinned),/service/)
  assert.doesNotMatch(app.html(),/\[private\]/)
  app.click('filter','pending')
  assert.deepEqual(keys(app),[later.id,earlier.id])
  app.click('filter','all')
  pinned.click('selected',later.id)
  Object.assign(later,{status:'replaying',active:'vif'})
  await app.handlers.poll()
  await pinned.handlers.poll()
  assert.match(panel(app),/Earlier turn/)
  assert.match(panel(pinned),/Running Vif/)
  Object.assign(later,{status:'done',active:null})
  earlier.status='skipped (write)'
  await app.handlers.poll()
  await pinned.handlers.poll()
  assert.deepEqual(keys(app),[id,'steps:'+id,later.id])
  assert.match(panel(app),/service/)
  assert.match(panel(pinned),/Later turn/)
  assert.match(panel(pinned),/Near tie/)
  assert.doesNotMatch(app.html(),/Earlier turn|skipped \(write\)/)
})

test('an unmasked prompt stays readable while observing and markup remains inert',async()=>{
  const {data,turn}=repeatable()
  data.steps.rows=[]
  Object.assign(turn,{status:'observing',preview:'API_KEY=example, a@b.invalid <img>'})
  const app=await browser(data)
  assert.match(app.html(),/Live turn/)
  assert.match(app.html(),/API_KEY=example, a@b.invalid &lt;img&gt;/)
  assert.doesNotMatch(app.html(),/<img>/)
  turn.status='skipped (write)'
  await app.handlers.poll()
  assert.match(app.html(),/Show skipped \(1\)/)
  assert.doesNotMatch(app.html(),/\[private\]|Live turn/)
})

test('clear requires a fresh count and explicit consent, preserves pinned pairs and releases removed links',async()=>{
  for(const link of ['skipped','turn','step']){
    const {data,id,turn,skipped}=crowded()
    const url=link==='skipped'?'?tab=live&id='+skipped[0].id:'?tab='+(link==='step'?'steps':'live')+'&id='+id
    const {get,html,location,click,handlers,requests}=await browser(data,url)
    const open=()=>click(null,null,'clearSkipped')
    const confirm=()=>handlers['clearForm:submit']({preventDefault(){}})
    const posts=()=>requests.filter(r=>r.path==='/api/clear-skipped')
    open()
    assert.equal(get('clearDialog').open,true)
    assert.match(get('clearScope').textContent,/44 skipped or unscored/)
    click(null,null,'cancelClear')
    await confirm()
    assert.deepEqual(posts(),[])
    handlers.clear=async()=>{
      data.live.rows=[turn]
      data.live.summary.clearable=0
      if(link==='skipped')await handlers.poll()
      return {removed:44}
    }
    open()
    await Promise.all([confirm(),confirm()])
    assert.equal(posts().length,1)
    const {options}=posts()[0]
    assert.equal(options.method,'POST')
    assert.equal(options.headers['X-Vif-Token'],'session')
    assert.deepEqual(JSON.parse(options.body),{count:44})
    assert.equal(get('clearDialog').open,false)
    assert.equal(location.search,link==='skipped'?'?tab=live':url)
    assert.doesNotMatch(html(),/Clear skipped|\[private\]|Linked row unavailable/)
    assert.match(html().split('id="detail"')[1],link==='step'?/Read step details/:/service/)
  }
})

test('clear rejects view-only and stale consent, refreshes on conflict and escapes server errors',async()=>{
  const {data}=crowded()
  data.canRun=false
  const {get,html,click,handlers,requests}=await browser(data)
  const open=()=>click(null,null,'clearSkipped')
  const confirm=()=>handlers['clearForm:submit']({preventDefault(){}})
  assert.doesNotMatch(html(),/Clear skipped/)
  open()
  assert.equal(get('clearDialog').open,false)
  data.canRun=true
  await handlers.poll()
  open()
  data.live.summary.clearable=45
  await handlers.poll()
  await confirm()
  assert.match(get('clearMessage').textContent,/history changed/)
  assert.equal(get('confirmClear').hidden,true)
  assert.equal(requests.some(r=>r.path==='/api/clear-skipped'),false)
  click(null,null,'cancelClear')
  open()
  assert.equal(get('confirmClear').textContent,'Clear 45')
  handlers.clear=()=>{
    data.live.summary.clearable=46
    return {status:409,error:'Count mismatch'}
  }
  await confirm()
  assert.match(get('clearMessage').textContent,/history changed/)
  assert.equal(requests.at(-1).path,'/api/state')
  click(null,null,'cancelClear')
  open()
  assert.equal(get('confirmClear').textContent,'Clear 46')
  handlers.clear=()=>({status:500,error:'Could not write <b>log</b>'})
  await confirm()
  assert.equal(get('clearDialog').open,true)
  assert.equal(get('clearMessage').textContent,'Could not write <b>log</b>')
  assert.equal(get('clearMessage').innerHTML,'')
  assert.equal(get('confirmClear').disabled,false)
})
