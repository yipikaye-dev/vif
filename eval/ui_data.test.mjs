import assert from 'node:assert/strict'
import test from 'node:test'
import {appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createState, previewKeys} from './ui_data.mjs'
import {stepLabel} from './step_data.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'vif-ui-state-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const paths = {usagePath:join(dir,'usage.jsonl'),abPath:join(dir,'ab.jsonl')}
  return {dir,...paths,get:createState(paths)}
}
const jsonl = (...rows) => rows.map(x=>JSON.stringify(x)+'\n').join('')
const event = n => ({tool:'code_query',op:'locate',ts_ms:n,elapsed_us:n*1000,input_bytes:100,output_bytes:20,
  ok:true,error_kind:null,cache_hit:false,truncated:false})
const pair = (n,base=2000,vif=1000) => ({id:n.toString(16).padStart(32,'0'),ts_ms:n,
  mode:'watch',status:'done',transport:'cli',model:'gpt-6-astra',effort:'low',preview:'where is ...',
  base:{status:'completed',wall_ms:base,llm_turns:4,input_tokens:120,cached_input_tokens:20,
    uncached_input_tokens:100,vif_calls:0,shell_calls:2,web_calls:0},
  vif:{status:'completed',wall_ms:vif,llm_turns:2,input_tokens:90,cached_input_tokens:60,
    uncached_input_tokens:30,vif_calls:1,web_calls:0}})
const step=n=>({mode:'step',id:pair(n).id,ts_ms:n,status:'done',observed:'base',transport:'cli',
  base:{ms:10,bytes:4,command:'cat a',ok:true},vif:{ms:8,bytes:8,command:'vif code_query',ok:true}})

test('write counts distinguish identical edits, differing edits and no changes without leaking paths', t=>{
  const {abPath,get}=fixture(t)
  const write=(n,base,vif,diff_match,diff_counts)=>{
    const r=pair(n)
    r.base.files_changed=base
    r.vif.files_changed=vif
    return {...r,write:true,snapshot:'current',diff_match,diff_counts}
  }
  writeFileSync(abPath,jsonl(write(1,0,0,true),write(2,1,1,true),write(3,0,1,false),
    write(4,2,2,false,{paths:0,content:2,modes:1,file:'private'}),
    write(5,2,2,false,{paths:'private',content:1,modes:1})))
  const {rows,summary:s}=get().live
  assert.deepEqual([s.write_pairs,s.both_edited,s.identical_edits,s.matching_diffs],[5,3,1,2])
  assert.deepEqual(rows.find(r=>r.ts_ms===4).diff_counts,{paths:0,content:2,modes:1})
  assert.equal(rows.find(r=>r.ts_ms===5).diff_counts,undefined)
  assert.doesNotMatch(JSON.stringify(rows),/private/)
})

test('saved CLI and MCP comparisons pair by task, session and round without mixing studies', t => {
  const {get,usagePath,abPath} = fixture(t)
  const {live,usage,benchmarks} = get()
  assert.equal(existsSync(usagePath) || existsSync(abPath),false)
  assert.equal(live.summary.pairs,0)
  assert.equal(usage.summary.median_ms,null)
  assert.equal(usage.summary.calls,0)
  assert.deepEqual(benchmarks.map(b=>b.id),['cli','mcp'])
  for (const [i,[n,base,vif]] of [[20,208997,141565],[32,388896,236863]].entries()) {
    const {rows,summary} = benchmarks[i]
    assert.equal(rows.length,n)
    assert.equal(summary.pairs,n)
    assert.equal(summary.pass_base,n)
    assert.equal(summary.pass_vif,n)
    assert.equal(summary.base.wall_ms,base)
    assert.equal(summary.vif.wall_ms,vif)
    assert.equal(summary.speedup,base/vif)
    assert.equal(new Set(rows.map(r=>[r.task,r.session,r.round].join(':'))).size,n)
    assert.equal(rows.filter(r=>r.session==='warm').length,n/2)
    assert(rows.every(r=>r.pass && r.base.vif_calls===0 && r.vif.vif_calls>0))
  }
  assert.equal(benchmarks[0].rows[0].vif.calls[0].op,'locate')
  assert(benchmarks[1].rows.some(r=>r.vif.calls.some(c=>c.op==='run_check')))
  assert.doesNotMatch(JSON.stringify(benchmarks),/binary_sha256|cli_hint|response_tokens|tool_calls|successful_calls/i)
})

test('ledger updates supersede prior IDs, preserve call counts and include both watch directions', t => {
  const {abPath,get} = fixture(t)
  const old = pair(1,10000,5000)
  old.vif.calls=[{kind:'vif',op:'read',ok:true,ms:6,bytes:123}]
  const stock = {...pair(2,2000,4000),observed:'base',answer_match:false,cwd_name:'Project A'}
  const unused = {...pair(3),status:'unused',observed:'base'}
  unused.vif.vif_calls = 0
  const broken = pair(4)
  broken.base.cached_input_tokens = 77
  writeFileSync(abPath,jsonl(pair(1),stock,old,pair(5),unused,broken,{...pair(5),status:'timeout'}))
  const {summary,rows} = get().live
  assert.equal(summary.total,5)
  assert.equal(summary.pairs,2)
  assert.equal(summary.speedup,12000/9000)
  assert.equal(summary.time_saved_pct,25)
  assert.deepEqual([summary.wins,summary.losses,summary.ties],[1,1,0])
  assert.deepEqual(rows.map(r=>r.status),['timeout','incomplete','unused','done','done'])
  assert.equal(rows[2].vif.vif_calls,0)
  assert.equal(rows[2].base.wall_ms,2000)
  assert.equal(rows[3].answer_match,false)
  assert.equal(rows[3].observed,'base')
  assert.equal(rows[3].cwd_name,'Project A')
  assert.equal(rows[4].observed,'vif')
  assert.equal(rows[4].vif.wall_ms,5000)
  assert.equal(rows[4].vif.vif_calls,1)
  assert.deepEqual(rows[4].vif.calls,old.vif.calls)
  const replay = {...stock,status:'replaying',active:'vif',vif:{status:'running',started_ms:777}}
  const updated = get([replay,{...pair(6),status:'pending',active:'base'}]).live
  assert.equal(updated.summary.total,6)
  assert.equal(updated.summary.pending,2)
  assert.equal(updated.summary.pairs,1)
  assert.equal(updated.rows[0].active,'base')
  assert.equal(updated.rows.find(r=>r.id===stock.id).vif.started_ms,777)
  assert.equal(get().live.summary.pairs,2)
  appendFileSync(abPath,jsonl({...old,status:'skipped (write)'}))
  assert.equal(get().live.summary.speedup,0.5)
})

test('local previews keep prompt content, excluding control codes and unrelated raw tool data', t => {
  const {abPath,usagePath,get} = fixture(t)
  const raw = '/home/DO_NOT_ECHO/notes <script> https://example.test/?key=DO_NOT_ECHO \x1b[2J'
  const row = {...pair(1),preview:'where is '+raw,cwd:raw,cwd_name:raw,answer_match:raw,answer:raw,
    model:raw,effort:raw,active:raw,mode:raw,reason:raw,transport:raw,observed:raw,prompt:raw}
  row.vif.calls = [{kind:'vif',op:'locate',ms:1.5,bytes:200,ok:true,raw},{kind:raw,op:raw,ms:raw,bytes:raw,ok:raw}]
  row.vif.calls_omitted = 3
  row.base.tool_calls = [{tool:'shell',argv:raw,stdout:raw}]
  row.base.stderr = raw
  writeFileSync(abPath,jsonl(row,{...row,id:raw}))
  writeFileSync(usagePath,jsonl({...event(1),tool:raw,op:raw,ok:false,error_kind:raw}))
  const state = get([{...pair(2),status:raw,preview:'API_KEY=DO_NOT_ECHO',cwd_name:raw}])
  assert.doesNotMatch(JSON.stringify(state),/\\u001b|stdout|stderr|argv/)
  assert.equal(state.live.rows.length,2)
  assert.equal(state.live.rows[0].preview,'API_KEY=DO_NOT_ECHO')
  assert.ok(state.live.rows[1].preview.includes('/home/DO_NOT_ECHO/notes <script>'))
  assert.doesNotMatch(JSON.stringify(state,(k,v)=>k==='preview'?undefined:v),/DO_NOT_ECHO|<script|Users|example\.test/)
  assert.equal(state.live.rows[1].vif.calls_omitted,3)
  assert.deepEqual(state.live.rows[1].vif.calls,[
    {kind:'vif',op:'locate',ms:1.5,bytes:200,ok:true},{kind:'other',ms:null,bytes:null,ok:null}])
  assert.equal(state.usage.rows[0].error_kind,'unknown')
})

test('step labels use validated targets or operations without exposing queries or command arguments',()=>{
  const label=command=>stepLabel({vif:{command}},1,'Example')
  assert.equal(label('vif search "secret pattern" src/index.js'),'Example · src/index.js')
  assert.equal(label('vif pack "private question"'),'Example · vif pack')
  assert.equal(label('vif web "https://example.org/docs?q=topic"'),'Example · example.org')
  assert.equal(label('mcp__vif__code_query {"op":"read","ranges":[{"path":"a.py","start":1,"end":5}]}'),'Example · a.py')
  assert.equal(label('untrusted --api-key value'),'Example · Read step')
  assert.equal(stepLabel({base:{command:'cat index.js'}}),'index.js')
  assert.equal(stepLabel(null,3,'Example'),'Example · Read step +2')
})

test('step projections preserve the actual transport without guessing for older rows',t=>{
  const {dir,get}=fixture(t)
  const persistent={...step(1),local:true,observed:'vif',transport:'vif1',observed_transport:'mcp'}
  writeFileSync(join(dir,'steps.jsonl'),jsonl(persistent,step(2),{...step(3),transport:'mcp'},
    {...step(4),transport:undefined},{...step(5),transport:'unrecognized'}))
  const {rows,summary}=get().steps
  assert.deepEqual(rows.map(r=>r.transport),[undefined,undefined,'mcp','cli','vif1'])
  assert.equal(rows[4].observed_transport,'mcp')
  assert.equal(summary.pairs,5)
  const replay={...persistent,transport:'cli',rerun_ms:8}
  assert.equal(get([],[replay]).steps.rows.find(r=>r.id===persistent.id).transport,'cli')
})

test('legacy rollups resolve missing prompts outside the step page without mutating logs or filtered totals', t=>{
  const {dir,abPath,get}=fixture(t)
  const first=step(1)
  first.cwd_name='Storefront'
  first.vif.command='vif read registry/page_map.go:1-40'
  const r={...step(600),mode:'rollup',preview:'Preview unavailable',step_count:11,step_ids:[first.id]}
  first.turn_id=r.id
  const log=jsonl(r,{...r,id:pair(601).id,ts_ms:601,preview:'Real prompt'})
  writeFileSync(abPath,log)
  assert.equal(get().live.rows[1].preview,'Read step +10')
  writeFileSync(join(dir,'steps.jsonl'),jsonl(first,...Array.from({length:210},(_,i)=>step(i+2))))
  const {live,steps}=get()
  assert.equal(live.rows[0].preview,'Real prompt')
  assert.equal(live.rows[1].preview,'Storefront · registry/page_map.go +10')
  assert.equal(steps.rows.some(row=>row.id===first.id),false)
  const filtered=get([],[],{since:500})
  assert.equal(filtered.live.rows[1].preview,live.rows[1].preview)
  assert.equal(filtered.live.summary.pairs,0)
  assert.equal(filtered.steps.summary.pairs,0)
  assert.equal(readFileSync(abPath,'utf8'),log)
})

test('step-level comparisons retain their own measurements and never inflate full turn or read totals', t=>{
  const {dir,abPath,usagePath,get}=fixture(t)
  const id='ca11ab1e'.repeat(4)
  const r={id,ts_ms:10,preview:'check the build',mode:'rollup',status:'done',step_count:2,
    transport:'mixed',step_ids:[step(1).id,step(2).id],reason:'external_action',
    base:{ms:20.125,bytes:8,raw:'private output'},vif:{ms:16.125,bytes:16,wall_ms:99999}}
  const malformed=[{status:'pending'},{base:{ms:0,bytes:8}},{step_ids:['<b>']},{step_count:0},
    {step_ids:[step(1).id,step(1).id]},{vif:{ms:7,bytes:-4}}]
  writeFileSync(abPath,jsonl(pair(1),r,...malformed.map((p,i)=>({...r,...p,id:pair(i+2).id}))))
  writeFileSync(join(dir,'steps.jsonl'),jsonl(step(1),step(2)))
  writeFileSync(usagePath,jsonl({...event(1),op:'pack'}))
  const {live,steps,usage}=get([],[],{tab:'live',id:id.slice(0,8)})
  assert.equal(live.resolvedId,id)
  assert.equal(live.rows.length,2)
  assert.deepEqual(live.rows[0],{...r,base:{ms:20.125,bytes:8},vif:{ms:16.125,bytes:16}})
  assert.equal(live.summary.pairs,1)
  assert.equal(live.summary.total,1)
  assert.equal(live.summary.wins,1)
  assert.equal(live.summary.speedup,2)
  assert.equal(steps.summary.pairs,2)
  assert.deepEqual(steps.summary.base,{ms:20,bytes:8})
  assert.equal(usage.rows[0].op,'pack')
  appendFileSync(abPath,jsonl(...Array.from({length:201},(_,i)=>({...r,ts_ms:100+i,id:pair(i+100).id}))))
  assert.equal(get().live.rows.length,201)
  assert.equal(get([],[],{tab:'live',id}).live.rows.at(-1).id,id)
})

test('newer skips and observations cannot evict completed comparisons', t=>{
  const {abPath,get}=fixture(t)
  writeFileSync(abPath,jsonl(pair(1),...Array.from({length:245},(_,i)=>({
    ...pair(i+2),status:'skipped (write)'}))))
  const {live}=get([{...pair(300),status:'observing'}])
  assert.equal(live.summary.pairs,1)
  assert.equal(live.rows.length,202)
  assert.equal(live.rows.at(-1).id,pair(1).id)
  assert.equal(live.rows[0].status,'observing')
})

test('proxy prefix reuse and overhead stay separate from tool cache hits, cuts and latency', t => {
  const {get,usagePath}=fixture(t)
  const proxy={...event(2),kind:'proxy',tool:'proxy',op:'compress',truncated:true,cache_hit:true,
    cache_hits:2,tool_outputs:4,replaced:3,elapsed_us:125,body:'secret field'}
  writeFileSync(usagePath,jsonl(event(1),proxy,
    {...proxy,elapsed_us:375,cache_hits:0,cache_hit:false,replaced:1,tool_outputs:2},
    {...proxy,ok:false,elapsed_us:500,error_kind:'proxy',output_bytes:0},
    {...proxy,cache_hits:7},{...proxy,tool_outputs:'secret field'}))
  const {usage}=get()
  assert.equal(usage.summary.calls,1)
  assert.equal(usage.summary.median_ms,1)
  assert.equal(usage.summary.truncated+usage.summary.cache_hits+usage.summary.errors,0)
  assert.equal(usage.summary.tokens_saved,20)
  assert.deepEqual(usage.summary.groups,[{tool:'code_query',op:'locate',calls:1}])
  const p=usage.proxy
  assert.equal(p.calls,3)
  assert.equal(p.errors,1)
  assert.equal(p.median_ms,.375)
  assert.equal(p.p95_ms,.5)
  assert.equal(p.elapsed_us,1000)
  assert.equal(p.tokens_saved,40)
  assert.equal(p.input_bytes,200)
  assert.equal(p.output_bytes,40)
  assert.equal(p.cache_hits,2)
  assert.equal(p.replaced,4)
  assert.equal(p.tool_outputs,6)
  assert.equal(usage.rows.length,4)
  assert.equal(usage.rows[0].error_kind,'proxy')
  assert.equal(usage.rows[2].cache_hits,2)
  assert.doesNotMatch(JSON.stringify(usage),/secret field/)
  appendFileSync(usagePath,jsonl({...proxy,ts_ms:3,tool_outputs:undefined}))
  const updated=get().usage
  assert.equal(updated.proxy.tool_outputs,null)
  assert.equal(updated.proxy.cache_hits,4)
  assert.equal(p.calls,3)
  assert.equal(get([],[],{since:3}).usage.proxy.calls,1)
  assert.equal(get([],[],{since:4}).usage.proxy,undefined)
  appendFileSync(usagePath,jsonl(...Array.from({length:500},()=>event(4))))
  const linked=get([],[],{tab:'usage',id:usage.rows[2].id}).usage
  assert.equal(linked.rows.length,501)
  assert.deepEqual(linked.rows.at(-1),usage.rows[2])
})

test('usage keeps only known commands and prefix diagnostics, with independent Since now totals', t=>{
  const {get,usagePath}=fixture(t)
  const proxy=n=>({...event(n),tool:'proxy',cache_hits:0,replaced:1})
  const reasons=['system_prompt_changed','tools_changed','early_message_mutated','volatile_prefix_token']
  writeFileSync(usagePath,jsonl(
    ...reasons.map((prefix_drift,n)=>({...proxy(n+1),prefix_drift,prefix_drift_offset:n*5,
      output_shaper_mode:['terse','off','terse','concise'][n],output_shaper_holdout:n===0})),
    {...proxy(5),prefix_drift:'private-string',prefix_drift_offset:40,
      output_shaper_mode:'private-string',output_shaper_holdout:true},
    {...event(6),tool:'filter',op:'kubectl-get'},{...event(7),tool:'run',op:'gh-issue-view'},
    {...event(8),tool:'bypass',op:'passthrough'},{...event(9),tool:'run',op:'private-string'}))
  const usage=get().usage
  assert.equal(usage.proxyRows.at(-1).prefix_drift_offset,0)
  assert.equal(usage.proxyRows[2].output_shaper_holdout,false)
  assert.equal(usage.proxyRows[0].prefix_drift_offset,undefined)
  assert.equal(usage.proxyRows[0].output_shaper_holdout,undefined)
  assert.deepEqual(usage.summary.groups.map(g=>g.op),['kubectl-get','gh-issue-view','passthrough','unknown'])
  assert.doesNotMatch(JSON.stringify(usage),/private-string/)
  assert.deepEqual(usage.proxy.prefix_drift,Object.fromEntries(reasons.map(key=>[key,1])))
  assert.deepEqual(usage.proxy.output_shaper_modes,{terse:2,off:1,concise:1})
  assert.equal(usage.proxy.output_shaper_holdouts,1)
  appendFileSync(usagePath,jsonl({...proxy(10),prefix_drift:'tools_changed',prefix_drift_offset:-1,
    output_shaper_mode:'concise',output_shaper_holdout:'private-string'}))
  assert.equal(get().usage.proxy.prefix_drift.tools_changed,2)
  assert.equal(usage.proxy.prefix_drift.tools_changed,1)
  const recent=get([],[],{since:4}).usage
  assert.deepEqual(recent.proxy.prefix_drift,{volatile_prefix_token:1,tools_changed:1})
  assert.deepEqual(recent.proxy.output_shaper_modes,{concise:2})
  assert.equal(recent.proxy.output_shaper_holdouts,0)
  assert.equal(recent.proxyRows[0].prefix_drift_offset,undefined)
  assert.equal(recent.proxyRows[0].output_shaper_holdout,undefined)
})

test('tools[] bytes exclude failed or partial measurements and stay separate from outputs',t=>{
  const {get,usagePath}=fixture(t)
  const proxy=(n,fields)=>({...event(n),tool:'proxy',cache_hits:0,replaced:1,...fields})
  writeFileSync(usagePath,jsonl(proxy(1),proxy(2,{tools_raw_bytes:950000,tools_sent_bytes:150000}),
    proxy(3,{tools_raw_bytes:200,tools_sent_bytes:200}),proxy(4,{tools_raw_bytes:100}),
    proxy(5,{tools_raw_bytes:100,tools_sent_bytes:'unsafe-value'}),
    proxy(6,{ok:false,tools_raw_bytes:500,tools_sent_bytes:10})))
  const {proxy:p,proxyRows}=get().usage
  assert.deepEqual([p.tools_raw_bytes,p.tools_sent_bytes,p.tools_saved_bytes,p.tools_samples],
    [950200,150200,800000,2])
  assert.equal(p.tokens_saved,Math.round(5*(event(1).input_bytes-event(1).output_bytes)/4))
  assert.equal(proxyRows.at(-2).tools_saved_bytes,800000)
  assert.equal(proxyRows.at(-1).tools_saved_bytes,undefined)
  assert.doesNotMatch(JSON.stringify(proxyRows),/unsafe-value/)
  assert.equal(get([],[],{since:3}).usage.proxy.tools_saved_bytes,0)
  assert.equal(get([],[],{since:4}).usage.proxy.tools_saved_bytes,undefined)
})

test('mask counts use a closed vocabulary, preserve old rows, and respect Since now',t=>{
  const {get,usagePath}=fixture(t)
  const proxy=(n,masked_secrets)=>({...event(n),tool:'proxy',cache_hits:0,replaced:0,masked_secrets})
  writeFileSync(usagePath,jsonl(proxy(1),proxy(2,{AWS:1,GITHUB:2,'unsafe-key':1}),
    proxy(3,{}),proxy(4,{AWS:2,PEM:-1,SECRET:'unsafe-value',OPENAI:0.5})))
  const {proxy:summary,proxyRows}=get().usage
  assert.deepEqual(summary.masked_secrets,{AWS:3,GITHUB:2})
  assert.deepEqual(proxyRows.map(r=>r.masked_secrets),[{AWS:2},{},{AWS:1,GITHUB:2},undefined])
  assert.doesNotMatch(JSON.stringify(get().usage),/unsafe-/)
  assert.deepEqual(get([],[],{since:3}).usage.proxy.masked_secrets,{AWS:2})
  appendFileSync(usagePath,jsonl(proxy(5,{AWS:3})))
  assert.equal(get().usage.proxy.masked_secrets.AWS,6)
  assert.equal(summary.masked_secrets.AWS,3)
})

test('recall and shaper output totals use the full time window and only known measurements',t=>{
  const {get,usagePath}=fixture(t)
  const proxy=(n,fields)=>({...event(n),tool:'proxy',cache_hits:0,replaced:1,
    output_shaper_mode:'terse',output_shaper_holdout:false,...fields})
  writeFileSync(usagePath,jsonl(
    proxy(1,{recalled_blobs:2,recalled_bytes:1234,output_tokens:0}),
    proxy(2,{completion_tokens:9}),proxy(3,{output_tokens:30}),
    proxy(4,{output_shaper_holdout:true,output_tokens:12}),
    proxy(5,{output_shaper_mode:'concise',output_shaper_holdout:true,output_tokens:17}),
    proxy(6,{output_shaper_holdout:true}),proxy(7,{output_shaper_mode:'off',output_tokens:999}),
    proxy(8,{output_shaper_holdout:'secret',output_tokens:999,recalled_blobs:-1,recalled_bytes:300}),
    proxy(9,{ok:false,output_tokens:999,recalled_blobs:1,recalled_bytes:100}),
    proxy(10,{output_shaper_mode:undefined,output_tokens:999,recalled_blobs:'secret',recalled_bytes:200})))
  const {proxy:p,proxyRows:rows}=get().usage
  assert.deepEqual(p.output_shaper_tokens,{
    shaped:{count:3,median:9,mean:13},holdout:{count:2,median:14.5,mean:14.5}})
  assert.deepEqual([p.recalled_blobs,p.recalled_bytes],[3,1334])
  assert.deepEqual([rows.at(-1).recalled_blobs,rows.at(-1).recalled_bytes],[2,1234])
  assert.equal(rows[0].recalled_bytes,undefined)
  assert.doesNotMatch(JSON.stringify(rows),/secret/)
  const recent=get([],[],{since:4}).usage.proxy
  assert.deepEqual([recent.recalled_blobs,recent.recalled_bytes],[1,100])
  assert.deepEqual(recent.output_shaper_tokens.shaped,{count:0,median:null,mean:null})
  assert.deepEqual(recent.output_shaper_tokens.holdout,p.output_shaper_tokens.holdout)
  appendFileSync(usagePath,jsonl(proxy(11,{output_tokens:21,recalled_blobs:0,recalled_bytes:0})))
  assert.equal(get().usage.proxy.output_shaper_tokens.shaped.median,15)
  assert.equal(p.output_shaper_tokens.shaped.median,9)
})

test('provider cache is token-weighted on paired counts, missing usage stays missing, and zero cost is reported',t=>{
  const {get,usagePath}=fixture(t)
  const proxy=n=>({...event(n),tool:'proxy',cache_hits:1,replaced:1})
  writeFileSync(usagePath,jsonl(
    {...proxy(1),input_tokens:100,cached_tokens:0,output_tokens:12,ttft_ms:20.5,stream_ms:121,cost:.0123},
    {...proxy(2),input_tokens:900,cached_tokens:800,ttft_ms:80,cost:0},
    {...proxy(3),input_tokens:5000,cached_tokens:5001,output_tokens:-1,ttft_ms:'secret',stream_ms:-9,cost:'secret'},
    {...proxy(4),cached_tokens:100},
    {...proxy(5),ok:false,input_tokens:10000,cached_tokens:0,ttft_ms:400,cost:1}))
  const {proxy:p,proxyRows:rows}=get().usage
  assert.equal(p.provider_cache_pct,80)
  assert.equal(p.cache_samples,2)
  assert.deepEqual([p.cached_tokens,p.input_tokens],[800,1000])
  assert.equal(p.reported_input_tokens,6000)
  assert.equal(p.median_ttft_ms,50.25)
  assert.equal(p.ttft_samples,2)
  assert.equal(p.cost,.0123)
  assert.equal(p.cost_samples,2)
  assert.equal(rows[4].output_tokens,12)
  assert.equal(rows[4].stream_ms,121)
  assert.equal(rows[3].cost,0)
  for(const key of ['output_tokens','cached_tokens','cost','ttft_ms','stream_ms'])assert.equal(rows[2][key],undefined)
  assert.equal(rows[1].cached_tokens,undefined)
  const recent=get([],[],{since:2}).usage.proxy
  assert.equal(recent.provider_cache_pct,100*800/900)
  assert.deepEqual([recent.cached_tokens,recent.input_tokens],[800,900])
  assert.equal(recent.reported_input_tokens,5900)
  assert.equal(recent.median_ttft_ms,80)
  assert.equal(recent.cost,0)
  const old=get([],[],{since:3}).usage.proxy
  assert.equal(old.reported_input_tokens,5000)
  for(const key of ['provider_cache_pct','cached_tokens','input_tokens','median_ttft_ms','cost'])assert.equal(old[key],undefined)
})

test('usage accepts either upstream schema and never exposes the nested provider object', t=>{
  const {get,usagePath}=fixture(t)
  const proxy=n=>({...event(n),tool:'proxy',cache_hits:0,replaced:1})
  writeFileSync(usagePath,jsonl(
    {...proxy(1),input_tokens:400,input_tokens_details:{cached_tokens:300,metadata:'secret'}},
    {...proxy(2),prefix_bytes:1152345,prompt_tokens:100,prompt_tokens_details:{cached_tokens:0},completion_tokens:43},
    {...proxy(3),prompt_tokens:200,prompt_tokens_details:{cached_tokens:301}}))
  const {proxy:p,proxyRows:rows}=get().usage
  assert.deepEqual([p.cache_samples,p.cached_tokens,p.input_tokens,p.provider_cache_pct],[2,300,500,60])
  assert.equal(p.reported_input_tokens,700)
  assert.equal(rows[1].output_tokens,43)
  assert.equal(rows[1].prefix_bytes,1152345)
  assert.doesNotMatch(JSON.stringify(rows),/secret|tokens_details/)
})

test('proxy failures expose only controlled categories and observed upstream status codes',t=>{
  const {get,usagePath}=fixture(t)
  const proxy={...event(1),tool:'proxy',cache_hits:0,replaced:1,ok:false}
  writeFileSync(usagePath,jsonl(
    {...proxy,ts_ms:1,error_kind:'proxy'},
    {...proxy,ts_ms:2,error_kind:'proxy',http_status:null},
    {...proxy,ts_ms:3,error_kind:'upstream_5xx',http_status:503},
    {...proxy,ts_ms:4,error_kind:'upstream_4xx',http_status:429},
    {...proxy,ts_ms:5,error_kind:'client_abort',http_status:200},
    {...proxy,ts_ms:6,error_kind:'upstream_disconnect',http_status:null,curl_code:56,retry_curl_code:52,post_bytes:720001},
    {...proxy,ts_ms:7,error_kind:'PRIVATE',http_status:'PRIVATE',reason:'PRIVATE'},
    {...proxy,ts_ms:8,error_kind:'upstream_error',http_status:799}))
  const {usage}=get()
  assert.deepEqual(usage.proxy.failures,{local:1,unknown:2,upstream:4,client:1})
  assert.equal(usage.proxy.errors,8)
  assert.equal(usage.proxy.tokens_saved,0)
  const {curl_code,retry_curl_code,post_bytes}=usage.proxyRows[2]
  assert.deepEqual([curl_code,retry_curl_code,post_bytes],[56,52,720001])
  assert.deepEqual(usage.proxyRows.map(r=>r.http_status),[undefined,undefined,null,200,429,503,null,undefined])
  assert.equal(usage.proxyRows[1].error_kind,'unknown')
  assert.doesNotMatch(JSON.stringify(usage),/PRIVATE/)
  const latest=get([],[],{since:5}).usage
  assert.deepEqual(latest.proxy.failures,{local:0,unknown:1,upstream:2,client:1})
})

test('only the matching proxy event can resolve preview keys, and no hashes reach state',t=>{
  const {get,usagePath}=fixture(t)
  const keys={raw_sha256:'a'.repeat(64),memo_sha256:'b'.repeat(64)}
  const proxy={...event(1),...keys,tool:'proxy',cache_hits:0,replaced:1}
  const prefix=jsonl({...event(2),...keys},{...proxy,raw_sha256:'../secret'},{...proxy,memo_sha256:'A'.repeat(64)})
  writeFileSync(usagePath,prefix+jsonl(proxy))
  const {usage}=get(), [row,...invalid]=usage.rows
  assert.equal(row.preview,true)
  assert.doesNotMatch(JSON.stringify(usage),/sha256|a{64}|b{64}|secret/)
  for(const r of invalid){
    assert.equal(r.preview,undefined)
    assert.equal(previewKeys(usagePath,r.id),undefined)
  }
  assert.deepEqual(previewKeys(usagePath,row.id),keys)
  assert.equal(previewKeys(usagePath,row.id+'0'),undefined)
  assert.equal(previewKeys(usagePath,'u-1-'+row.id.split('-')[2]),undefined)
  for(const key of Object.keys(keys)){
    writeFileSync(usagePath,prefix+jsonl({...proxy,[key]:'c'.repeat(64)}))
    assert.equal(previewKeys(usagePath,row.id),undefined)
  }
  rmSync(usagePath)
  assert.equal(previewKeys(usagePath,row.id),undefined)
})

test('live proxy history survives ordinary tool churn, applies since before paging and pins only proxy IDs', t=>{
  const paths=fixture(t)
  const {get,usagePath}=paths
  const proxy=n=>({...event(n),kind:'proxy',tool:'proxy',op:'compress',cache_hits:0,replaced:1,
    tool_outputs:2,body:'private payload'})
  // Same public fields and timestamp, different appended records.
  writeFileSync(usagePath,jsonl(event(1),proxy(2),proxy(2)))
  const original=get().usage
  const [second,first,ordinary]=original.rows
  assert.deepEqual(original.proxyRows,[second,first])
  assert.notEqual(first.id,second.id)
  appendFileSync(usagePath,jsonl(...Array.from({length:501},()=>event(6))))
  const churn=get().usage
  assert.ok(churn.rows.every(r=>r.tool==='code_query'))
  assert.deepEqual(churn.proxyRows,original.proxyRows)
  appendFileSync(usagePath,jsonl(...Array.from({length:205},(_,i)=>proxy(i+10)),
    {...proxy(220),tool_outputs:undefined},{...proxy(221),ok:false,error_kind:'proxy',output_bytes:0}))
  const fresh=createState(paths)
  const current=fresh().usage
  assert.equal(current.proxyRows.length,200)
  assert.equal(current.proxy.calls,209)
  assert.equal(current.proxyRows[0].error_kind,'proxy')
  assert.equal(current.proxyRows[1].tool_outputs,null)
  assert.doesNotMatch(JSON.stringify(current.proxyRows),/private payload/)
  const focus=(id,since=0)=>fresh([],[],{tab:'live',id,since})
  const pinned=focus(first.id)
  assert.deepEqual(pinned.usage.proxyRows,[...current.proxyRows,first])
  assert.deepEqual(pinned.usage.proxy,current.proxy)
  assert.deepEqual(pinned.usage.rows,current.rows)
  assert.equal(pinned.live.summary.total,0)
  assert.deepEqual(pinned.live.rows,[])
  assert.deepEqual(focus(current.proxyRows[0].id).usage.proxyRows,current.proxyRows)
  assert.deepEqual(focus(ordinary.id).usage.proxyRows,current.proxyRows)
  const recent=focus(second.id,220).usage
  assert.deepEqual(recent.proxyRows,[...current.proxyRows.slice(0,2),second])
  assert.equal(recent.proxy.calls,2)
  assert.equal(recent.proxy.input_bytes,100)
  assert.deepEqual(fresh([],[],{since:220}).usage.proxyRows,current.proxyRows.slice(0,2))
  assert.deepEqual(focus(first.id,222).usage.proxyRows,[first])
  assert.equal(focus(first.id,222).usage.proxy,undefined)
  writeFileSync(usagePath,jsonl(event(1),proxy(3)))
  assert.ok(!focus(first.id).usage.proxyRows.some(r=>r.id===first.id))
})

test('usage and pair caps bound responses without dropping older records from totals', t => {
  const {abPath,usagePath,get} = fixture(t)
  writeFileSync(abPath,jsonl(...Array.from({length:202},(_,i)=>pair(i))))
  const usage = Array.from({length:502},(_,i)=>event(i+1))
  Object.assign(usage[1],{op:'search',cache_hit:true,truncated:true,ok:false,error_kind:'query'})
  writeFileSync(usagePath,jsonl(...usage))
  const state = get()
  assert.equal(state.live.rows.length,200)
  assert.equal(state.live.summary.pairs,202)
  assert.equal(state.usage.rows.length,500)
  assert.equal(state.usage.rows[0].ts_ms,502)
  assert.deepEqual(state.usage.summary,{calls:502,input_bytes:50200,output_bytes:10040,
    errors:1,truncated:1,cache_hits:1,compression:5,tokens_saved:10040,median_ms:251.5,p95_ms:477,
    groups:[{tool:'code_query',op:'locate',calls:501},{tool:'code_query',op:'search',calls:1}]})
  appendFileSync(usagePath,jsonl(event(503)))
  assert.equal(get().usage.summary.calls,503)
  assert.equal(state.usage.summary.groups[0].calls,501)
  assert.equal(get().usage.summary.groups[0].calls,502)
})

test('since filters after supersession and before paging without changing any history',t=>{
  const {abPath,usagePath,dir,get}=fixture(t)
  const stepsPath=join(dir,'steps.jsonl')
  const rollup={...step(900),mode:'rollup',step_count:1,step_ids:[step(701).id]}
  const history=[
    [abPath,jsonl(pair(1,1,9000),pair(2),{...pair(2,40,20),rerun_ms:702},
      ...Array.from({length:202},(_,i)=>pair(700+i,10,2)),{...rollup,id:pair(999).id})],
    [stepsPath,jsonl(step(1),step(2),{...step(1),rerun_ms:700},step(701))],
    [usagePath,jsonl({...event(10),cache_hit:true,ok:false},...Array.from({length:502},(_,i)=>event(700+i)))]
  ]
  for(const [file,data] of history)writeFileSync(file,data)
  const all=get(),since=700
  const {live,steps,usage,benchmarks}=get([],[],{since})
  assert.equal(live.summary.total,203)
  assert.equal(live.summary.pairs,203)
  assert.equal(live.summary.wins,203)
  assert.equal(live.summary.base.wall_ms,2060)
  assert.equal(live.summary.vif.wall_ms,424)
  assert.equal(live.rows.length,201)
  assert.equal(live.rows.filter(r=>r.mode==='rollup').length,1)
  assert.equal(steps.summary.pairs,2)
  assert.deepEqual(steps.summary.base,{ms:20,bytes:8})
  assert.equal(usage.summary.calls,502)
  assert.equal(usage.rows.length,500)
  assert.equal(usage.summary.cache_hits,0)
  assert.equal(usage.summary.errors,0)
  assert.equal(usage.summary.median_ms,950.5)
  assert.equal(usage.summary.tokens_saved,10040)
  assert.deepEqual(benchmarks,all.benchmarks)
  const overlay=get([{...pair(2),rerun_ms:990,status:'pending'},{...pair(997),status:'observing'}],
    [{...step(2),rerun_ms:703,status:'replaying'}],{since})
  assert.equal(overlay.live.summary.pairs,202)
  assert.equal(overlay.live.summary.pending,2)
  assert.equal(overlay.steps.summary.pending,1)
  assert.equal(overlay.steps.summary.pairs,2)
  assert.deepEqual(get(),all)
  for(const [tab,id] of [['steps',step(2).id],['live',pair(1).id],['usage',all.usage.rows[0].id]]){
    const pinned=get([],[],{since:5000,tab,id})[tab]
    assert.deepEqual(pinned.rows.map(r=>r.id),[id])
    assert.equal(pinned.summary.pairs??pinned.summary.calls,0)
  }
  for(const [file,data] of history)assert.equal(readFileSync(file,'utf8'),data)
  appendFileSync(usagePath,jsonl(event(5001)))
  assert.equal(get([],[],{since:5000}).usage.summary.calls,1)
  assert.equal(get().usage.summary.calls,504)
  writeFileSync(usagePath,jsonl(event(55)))
  assert.equal(get([],[],{since:5000}).usage.summary.calls,0)
})

test('the step index bounds recent IDs, pending overlays and link lookups without rewriting history',t=>{
  const {get,dir}=fixture(t)
  const path=join(dir,'steps.jsonl')
  const make=n=>({...step(n),id:n.toString(16).padStart(8,'0')+'a'.repeat(24)})
  const focus=n=>({tab:'steps',id:make(n).id.slice(0,8)})
  const original=jsonl(...Array.from({length:4096},(_,i)=>make(i)),make(0))
  writeFileSync(path,original)
  const full=get().steps
  assert.equal(full.rows.length,200)
  assert.equal(full.summary.total,4096)
  assert.equal(full.summary.windowed,undefined)

  // Overlaying a new job may temporarily hide one old ID, never evict it.
  const queued={...make(4096),status:'pending'}
  const active=get([],[queued,queued],focus(1)).steps
  assert.equal(active.summary.total,4096)
  assert.equal(active.summary.pending,1)
  assert.equal(active.summary.windowed,true)
  assert.equal(active.resolvedId,undefined)
  assert.equal(get([],[],focus(1)).steps.resolvedId,make(1).id)
  assert.deepEqual(get().steps,full)

  const more=jsonl(make(4096),make(4097))
  appendFileSync(path,more)
  const current=get().steps
  assert.equal(current.rows.length,200)
  assert.equal(current.rows[0].id,make(4097).id)
  assert.equal(current.summary.pairs,4096)
  assert.equal(current.summary.windowed,true)
  assert.equal(get([],[],focus(1)).steps.resolvedId,undefined)
  assert.equal(get([],[],focus(2)).steps.resolvedId,undefined)
  const rerun=get([],[],focus(0)).steps
  assert.equal(rerun.rows.length,201)
  assert.equal(rerun.rows.at(-1).id,make(0).id)
  assert.equal(readFileSync(path,'utf8'),original+more)

  writeFileSync(path,jsonl(make(5)))
  assert.equal(get().steps.summary.windowed,undefined)
  assert.equal(get().steps.summary.total,1)
})

test('stable row links can recover one older call, turn or step without changing the cached window', t=>{
  const files=fixture(t)
  const {abPath,usagePath,get}=files
  const stepPath=join(files.dir,'steps.jsonl')
  // Identical projections at the same timestamp and a partial UTF-8 chunk.
  writeFileSync(usagePath,'x'.repeat(65520)+'\n'+jsonl({...event(1),detail:'café'},event(1)))
  const [second,first]=get().usage.rows
  assert.notEqual(first.id,second.id)
  appendFileSync(usagePath,jsonl(...Array.from({length:505},(_,i)=>event(i+2))))
  writeFileSync(abPath,jsonl(...Array.from({length:205},(_,i)=>pair(i+1))))
  writeFileSync(stepPath,jsonl(...Array.from({length:205},(_,i)=>step(i+1))))
  const fresh=createState(files)
  for(const [tab,id,n] of [['usage',first.id,500],['usage',second.id,500],
      ['live',pair(1).id,200],['steps',step(1).id,200]]) {
    const current=fresh()[tab], linked=fresh([],[],{tab,id})[tab]
    assert.equal(current.rows.length,n)
    assert.ok(!current.rows.some(r=>r.id===id))
    assert.equal(linked.rows.length,n+1)
    assert.equal(linked.rows.at(-1).id,id)
    assert.deepEqual(linked.summary,current.summary)
    assert.equal(fresh()[tab].rows.length,n)
  }
  writeFileSync(usagePath,'x'.repeat(65520)+'\n'+jsonl(event(9)))
  assert.ok(!fresh([],[],{tab:'usage',id:first.id}).usage.rows.some(r=>r.id===first.id))
})

test('short links search beyond the window, deduplicate pending rows and never guess between IDs',t=>{
  const {get,dir,abPath}=fixture(t)
  for (const [tab,path,make] of [['live',abPath,pair],['steps',join(dir,'steps.jsonl'),step]]) {
    const old={...make(1),id:'deadbeef'+'1'.repeat(24)}
    const other={...make(2),id:'deadbeef'+'2'.repeat(24),status:'pending'}
    const lookup=(id,pending=[])=>get(tab==='live'?pending:[],tab==='steps'?pending:[],{tab,id})[tab]
    writeFileSync(path,jsonl(old,old,...Array.from({length:202},(_,i)=>make(i+3))))
    const current=get()[tab]
    const exact=lookup(old.id)
    assert.ok(!('resolvedId' in exact))
    assert.equal(exact.rows.length,201)
    assert.deepEqual(lookup('deadbeef'),{...exact,resolvedId:old.id})
    assert.deepEqual(lookup('deadbee'),current)
    assert.deepEqual(lookup('ffffffff'),current)
    const overlay=lookup('deadbeef',[{...old,status:'replaying'}])
    assert.equal(overlay.resolvedId,old.id)
    assert.equal(overlay.rows.at(-1).status,'replaying')
    const collision=lookup('deadbeef',[other])
    assert.equal(collision.ambiguous,true)
    assert.ok(!('resolvedId' in collision))
    assert.equal(collision.rows.length,200)
    assert.equal(lookup('deadbeef2',[other]).resolvedId,other.id)
    assert.deepEqual(get()[tab],current)
    appendFileSync(path,jsonl({...other,status:'done'}))
    assert.deepEqual(lookup('deadbeef'),{...get()[tab],ambiguous:true})
  }
})

test('compact UUID prefixes cross separators and a complete exact ID always wins',t=>{
  const {get,abPath}=fixture(t)
  const id='1234abcd-0123-4567-89ab-cdef01234567', compact=id.replaceAll('-','')
  const lookup=id=>get([],[],{tab:'live',id}).live
  writeFileSync(abPath,jsonl({...pair(1),id}))
  const current=get().live
  assert.deepEqual(lookup(id),current)
  for (const n of [8,9,12,16,20,31,32]) {
    assert.deepEqual(lookup(compact.slice(0,n)),{...current,resolvedId:id})
  }
  appendFileSync(abPath,jsonl({...pair(2),id:compact}))
  assert.equal(lookup(compact.slice(0,31)).ambiguous,true)
  assert.deepEqual(lookup(compact),get().live)
  assert.deepEqual(lookup(id),get().live)
})

test('a prefix cannot resolve before the final chunk of a growing ledger',t=>{
  const {abPath,get}=fixture(t)
  const lookup=()=>get([],[],{tab:'live',id:'00000000'}).live
  writeFileSync(abPath,jsonl(pair(1)))
  truncateSync(abPath,8*1024*1024+1)
  appendFileSync(abPath,'\n'+jsonl(pair(2)))
  const loading=lookup()
  assert.equal(loading.loading,true)
  assert.equal(loading.rows.length,1)
  assert.ok(!('resolvedId' in loading || 'ambiguous' in loading))
  const final=lookup()
  assert.equal(final.loading,false)
  assert.equal(final.ambiguous,true)
})

test('independent cursors handle split UTF-8, missing terminators, malformed, oversized and rotated files', t => {
  const {abPath,usagePath,get} = fixture(t)
  const row = Buffer.from(jsonl({...pair(1),cwd_name:'Café'}))
  const split = row.indexOf('é')+1
  writeFileSync(abPath,row.subarray(0,split))
  writeFileSync(usagePath,'not-json\nnull\n'+'x'.repeat(64000)+'\n'+jsonl(event(1)))
  assert.equal(get().live.summary.total,0)
  assert.equal(get().usage.summary.calls,1)
  appendFileSync(abPath,row.subarray(split,-1))
  assert.equal(get().live.rows[0].cwd_name,'Café')
  appendFileSync(abPath,'\n'+jsonl(pair(2)))
  renameSync(usagePath,usagePath+'.bak')
  writeFileSync(usagePath,jsonl(event(2),event(3)))
  assert.equal(get().live.summary.total,2)
  assert.equal(get().usage.summary.calls,2)
  writeFileSync(abPath,jsonl(pair(3)))
  assert.equal(get().live.rows[0].ts_ms,3)
  renameSync(abPath,abPath+'.bak')
  symlinkSync(abPath+'.bak',abPath)
  assert.equal(get().live.summary.total,0)
  assert.equal(get().usage.summary.calls,2)
  truncateSync(usagePath,0)
  assert.equal(get().usage.summary.calls,0)
  truncateSync(usagePath,8*1024*1024+1)
  appendFileSync(usagePath,'\n'+jsonl(event(4)))
  assert.equal(get().usage.loading,true)
  const final = get().usage
  assert.equal(final.loading,false)
  assert.equal(final.summary.calls,1)
  assert.equal(final.rows[0].ts_ms,4)
})

test('known workflow filters retain their names without surfacing arbitrary command text',t=>{
  const {get,usagePath}=fixture(t)
  const ops=['git-push','gh-run-view','npm-audit','uv-sync','vite-build','docker-compose-logs',
    'terraform-plan','aws','go-vet','dotnet-test','prisma','npm-install private-package']
  writeFileSync(usagePath,jsonl(...ops.map((op,i)=>({...event(i+1),op,tool:'run'}))))
  assert.deepEqual(get().usage.rows.map(r=>r.op).reverse(),[...ops.slice(0,-1),'unknown'])
})
