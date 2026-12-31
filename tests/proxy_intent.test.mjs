import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {mockProxy,response} from '../eval/proxy_fixture.mjs'

async function fixture(t,options) {
  const proxy=await mockProxy(undefined,options)
  t.after(()=>proxy.close())
  return proxy
}
const ask=async(p,input)=>JSON.parse((await p.post('/api/v1/responses',{input})).text).input
const call=(name,args,call_id='call-1')=>({type:'function_call',name,arguments:JSON.stringify(args),call_id})
const listing=JSON.stringify({threads:Array.from({length:32},(_,i)=>({
  id:'task-'+i,title:i===16?'Orchard-Node':i===13?'Violet-Worker':'item '+i,
  status:'ready',summary:[],metadata:null,next_cursor:'nested-token',
  detail:'generated documentation '.repeat(14)
})),nextCursor:'next-page'},null,2)

for (const [route,key,question,invoke,output,result] of [
  ['/api/v1/responses','input',text=>({role:'user',content:[{type:'input_text',text}]}),
    args=>call('mcp__local__list_threads',args),raw=>response(raw),r=>r.output],
  ['/v1/chat/completions','messages',content=>({role:'user',content}),
    args=>({role:'assistant',tool_calls:[{function:{arguments:JSON.stringify(args),name:'list_threads'},id:'call-1'}]}),
    content=>({role:'tool',tool_call_id:'call-1',content}),r=>r.content],
  ['/v1/messages','messages',text=>({role:'user',content:[{type:'text',text}]}),
    input=>({role:'assistant',content:[{input,type:'tool_use',name:'list_threads',id:'call-1'}]}),
    content=>({role:'user',content:[{type:'tool_result',tool_use_id:'call-1',content}]}),r=>r.content[0].content]
]) test(route+' retains middle items from user and matched tool arguments, tail and stable prefix',async t=>{
  const p=await fixture(t,['--max-bytes','3000'])
  const history=[question('previous unrelated question'),question('Find Orchard-Node'),
    invoke({target:'Violet-Worker'}),output(listing)]
  const send=async items=>(await p.post(route,{[key]:items})).text
  const one=await send(history)
  const summary=result(JSON.parse(one)[key].at(-1))
  assert.ok(Buffer.byteLength(summary)<=3000)
  for(const s of ['Orchard-Node','Violet-Worker','task-0"','task-30','task-31','next-page'])assert.ok(summary.includes(s),s)
  assert.doesNotMatch(summary,/metadata|nested-token|summary":\[\]/)
  history.push(question('Find other items instead, client-private-prompt'))
  const more=await send(history)
  assert.ok(more.startsWith(one.slice(0,-2)+','))
  await p.restart()
  assert.equal(await send(history),more)
  assert.equal(p.stats().at(-1).cache_hits,1)
  assert.doesNotMatch(JSON.stringify(p.stats()),/Orchard|Violet|client-private/)
})

test('nested read_thread preserves final answer, diagnostic and matching text in a long tool log',async t=>{
  const p=await fixture(t,['--max-bytes','1700'])
  const items=Array.from({length:35},(_,i)=>i%2===0?{type:'reasoning',summary:[]}:
    {type:'commandExecution',command:'work '+i,output:'x'.repeat(800)})
  items.push({type:'agentMessage',phase:'final_answer',text:'the result was emerald'})
  const raw=JSON.stringify({turns:[{items}]})
  const log=Array.from({length:400},(_,i)=>i===176?'emerald-marker found':i===305?'ERROR reset failed':'output line '+i+' '+'.'.repeat(40)).join('\n')
  const rows=await ask(p,[{role:'user',content:'Explain emerald-marker'},call('read_thread',{}),
    response(raw),call('exec_command',{cmd:'rg emerald-marker'},'cmd'),response(log,'cmd')])
  assert.match(rows[2].output,/final_answer.*emerald/)
  assert.doesNotMatch(rows[2].output,/reasoning/)
  assert.match(rows[4].output,/emerald-marker found[\s\S]*ERROR reset failed/)
})

test('adaptive 2/16 KiB thresholds protect source reads, sample explicit log dumps and allow fixed overrides',async t=>{
  const p=await fixture(t)
  let seq=0
  async function run(proxy,cmd,n,expected,name='exec_command'){
    const id='cmd'+seq++
    const raw='job '+('PASS sample test\n'.repeat(n).slice(0,n-4))
    const out=(await ask(proxy,[call(name,{cmd},id),response(raw,id)])).at(-1).output
    assert.equal(out!==raw,expected,cmd+' '+n+' '+name)
    if(expected)assert.ok(Buffer.byteLength(out)<n && out.includes('full:'))
  }
  for(const cmd of ['cat x','head -n 200 x','sed -n 1,300p x','git diff','git show HEAD','cd src && VIF_LOG= vif read main.cpp']) {
    await run(p,cmd,16383,false,'Bash')
    await run(p,cmd,16384,true)
  }
  for(const cmd of ['ctest','npm test','node --test','pytest','cargo test','go test']) {
    await run(p,cmd,2047,false)
    await run(p,cmd,2048,true)
  }
  for(const name of ['read_thread','list_threads','wait_threads','codex_app.wait_threads','mcp__code__search']) {
    await run(p,'query',2047,false,name)
    await run(p,'query',2048,true,name)
  }
  for (const cmd of ['vif pack queue','vif locate handler','vif web https://example.org',
    'vif agg logs --mode count','vif check -- node --test','vif read src/main.cpp']) {
    await run(p,cmd,16383,false)
    await run(p,cmd,16384,true)
  }
  await run(p,'vif check -- ctest',2048,false)
  await run(p,'cd src && VIF_LOG= /usr/local/bin/vif  check -- pytest',4096,false,'mcp__local__shell')
  await run(p,['vif','pack','queue'],9000,false,'Bash')
  await run(p,'vif checkout',8192,true)
  await run(p,'echo "vif check -- npm test"',8192,true)
  for (const cmd of ['rg foo','cat server.log','cat "events.jsonl"','cat records.ndjson']){
    await run(p,cmd,2047,false)
    await run(p,cmd,2048,true)
  }
  await run(p,'cat unit.ts server.log',4096,false)
  await run(p,'',4096,false,'Read')
  const fixed=await fixture(t,['--min-bytes','4096'])
  await run(fixed,'pytest',4095,false)
  await run(fixed,'git diff',4096,true)
  await run(fixed,'vif pack queue',4096,true)
})

test('MCP polling removes proven duplicates while retaining all statuses, IDs, messages and errors',async t=>{
  const p=await fixture(t)
  const polls=Array.from({length:3},(_,n)=>{
    const id='turn-'+n+'x'.repeat(33), msg='message-'+n+'m'.repeat(40), tool='tool-'+n+'a'.repeat(36)
    return {schemaVersion:1,cursor:'continue-'+n,revision:n,changed:n===0,
      thread:{id:'thread-'+n,status:{type:'running',activeFlags:[]}},
      latestTurn:{id,status:n===2?'failed':'running',error:n===2?{code:504,message:'deadline'}:null,durationMs:null},
      latestAssistantMessageId:msg,latestAssistantMessage:{id:msg,turnId:id,phase:'commentary',text:'Progress '+n+' … '+'text '.repeat(25)},
      latestToolMarkerId:tool,latestToolMarker:{id:tool,turnId:id,type:'commandExecution',name:'shell',status:'running'}}
  })
  polls[2].latestToolMarkerId='different-tool'
  polls[2].latestAssistantMessage.turnId='previous-turn'
  const snapshot={timedOut:false,wake:null,polls}
  const raw=JSON.stringify(snapshot,null,2)
  assert.ok(raw.length>=2048 && raw.length<=6144)
  const out=(await ask(p,[call('wait_threads',{}),response(raw)])).at(-1).output
  assert.ok(Buffer.byteLength(out)<Buffer.byteLength(raw)*0.62)
  const data=JSON.parse(out.split('\n[vif proxy:')[0])
  const minified=JSON.stringify(snapshot)
  const clean=(await ask(p,[call('mcp__local__wait_threads',{}),response(minified)])).at(-1).output
  assert.ok(Buffer.byteLength(clean)<Buffer.byteLength(minified)*0.8)
  assert.deepEqual(JSON.parse(clean.split('\n[vif proxy:')[0]),data)
  assert.equal(data.timedOut,false)
  assert.equal(data.polls.length,polls.length)
  const short=JSON.stringify({timedOut:false,polls:[polls[2]]},null,2)
  assert.ok(short.length>1024 && short.length<2048)
  const one=JSON.parse((await ask(p,[call('wait_threads',{}),response(short)])).at(-1).output)
  assert.equal(one.polls[0].latestAssistantMessage.turnId,'previous-turn')
  assert.equal(one.polls[0].latestAssistantMessage.text,polls[2].latestAssistantMessage.text)
  assert.equal(one.polls[0].latestToolMarkerId,'different-tool')
  assert.equal(one.polls[0].latestAssistantMessageId,undefined)
  assert.deepEqual(one.polls[0].latestTurn.error,{code:504,message:'deadline'})
  for(const [i,poll] of data.polls.entries()){
    const expected=structuredClone(polls[i])
    delete expected.schemaVersion
    delete expected.thread.status.activeFlags
    if(expected.latestTurn.error===null)delete expected.latestTurn.error
    delete expected.latestTurn.durationMs
    delete expected.latestAssistantMessageId
    delete expected.latestToolMarker.turnId
    if(i!==2){
      delete expected.latestToolMarkerId
      delete expected.latestAssistantMessage.turnId
    }
    assert.deepEqual(poll,expected)
  }
})

test('imports containing Error cannot bury a matching declaration or real assertion',async t=>{
  const p=await fixture(t,['--min-bytes','2048','--max-bytes','3072'])
  const noise=Array.from({length:110},(_,i)=>'import { HandlerError'+i+' } from "./errors"').join('\n')
  const raw=[noise,'export function enqueueDelivery() {','  queue.post("/submit")','}',noise,
    'AssertionError: unexpected response','Expected: 201','Received: 403',noise].join('\n')
  const input=[{role:'user',content:'Trace enqueueDelivery in jobs.ts'},call('exec_command',{cmd:'cat jobs.ts'}),response(raw)]
  const first=(await ask(p,input)).at(-1).output
  for(const text of ['function enqueueDelivery','AssertionError','Expected: 201','Received: 403','vif blob '])
    assert.ok(first.includes(text),text)
  assert.ok(Buffer.byteLength(first)<=3072)
  assert.equal((await ask(p,[...input,{role:'user',content:'What about HandlerError22?'}]))[2].output,first)
})

test('under-budget MCP JSON is never sampled just to make room for a blob link',async t=>{
  const p=await fixture(t)
  const threads=Array.from({length:16},(_,i)=>({id:'item-'+i,status:'ready',message:'unique-'+i+' '+'.'.repeat(116)}))
  const raw=JSON.stringify({threads,nextCursor:'page-token'})
  assert.ok(raw.length>=2048 && raw.length<=6144)
  for(const name of ['list_threads','read_thread','mcp__custom__search']){
    const out=(await ask(p,[call(name,{},name),response(raw,name)])).at(-1).output
    assert.equal(out,raw)
  }
  const data={thread:{id:'thread-one'},turns:[{id:'turn-one',items:threads}],page:{nextCursor:'nested-page'},next_cursor:'next'}
  const wrapped=JSON.stringify({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data,isError:false})
  assert.ok(wrapped.length>=2048 && wrapped.length<=6144)
  const result=(await ask(p,[call('mcp__server__read_thread',{}),response(wrapped)])).at(-1).output
  assert.ok(result.length<wrapped.length*0.6)
  const payload=JSON.parse(result.split('\n[vif proxy:')[0])
  assert.equal(payload.isError,false)
  assert.deepEqual(JSON.parse(payload.content[0].text),data)
  assert.ok(!('structuredContent' in payload))
})

test('duplicate collapse is scoped to earlier calls, persists exact decision and never dangles',async t=>{
  const p=await fixture(t)
  const raw='x'.repeat(512)
  const a=response(raw,'first-call'),b=response(raw,'second-call')
  const single=await ask(p,[a])
  const pair=await ask(p,[a,b])
  assert.deepEqual(pair[0],single[0])
  assert.equal(pair[1].output,'[vif proxy: duplicate of first-call (512 B unchanged)]')
  const again=await ask(p,[a,b,response(raw,'third-call')])
  assert.deepEqual(again.slice(0,2),pair)
  assert.match(again[2].output,/duplicate of first-call/)
  await p.restart()
  assert.deepEqual(await ask(p,[a,b]),pair)
  assert.deepEqual(await ask(p,[b]),[b])
  assert.deepEqual(await ask(p,[a,b]),pair)
  assert.deepEqual(await ask(p,[a,a]),[a,a])
  const tiny=[response(raw.slice(1),'tiny-1'),response(raw.slice(1),'tiny-2')]
  assert.deepEqual(await ask(p,tiny),tiny)
  const c=response(raw,'prior-single')
  assert.deepEqual(await ask(p,[c]),[c])
  assert.deepEqual(await ask(p,[a,c]),[a,c])
  const secret=[response(raw,'unsafe]id'),response(raw,'safe-id')]
  assert.deepEqual(await ask(p,secret),secret)
  const disk=readdirSync(p.blobs).map(f=>readFileSync(join(p.blobs,f),'utf8')).join('')
  assert.doesNotMatch(disk,/first-call|second-call/)
  const long='output\n'.repeat(3000)
  const original=response(long,'original')
  const compressed=await ask(p,[original])
  const both=await ask(p,[original,response(long,'copy')])
  assert.deepEqual(both[0],compressed[0])
  assert.match(both[1].output,/duplicate of original/)
})
