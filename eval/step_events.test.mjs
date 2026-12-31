import test from 'node:test'
import assert from 'node:assert/strict'
import {StepEvents} from './step_events.mjs'

const timestamp='2026-12-26T00:00:00.100Z'
const ts=Date.parse(timestamp)
const cmd='head -n 5 CMakeLists.txt'
const argv=['/bin/zsh','-lc',cmd]
const item=(id,fields={})=>({type:'CommandExecution',id,command:argv,cwd:'/repo',
  duration:{secs:1,nanos:1234567},aggregated_output:'é\n',exit_code:0,...fields})
const raw=(id,fields={})=>({type:'function_call',call_id:id,name:'exec_command',arguments:JSON.stringify({cmd}),...fields})
const output=(id,text)=>({type:'function_call_output',call_id:id,output:text})
const child='{"exit_code":0,"wall_time_seconds":0.000123456,"output":"é\\n"}'
const wrapper=(id,input='text(await tools.exec_command({"cmd":"head -n 5 CMakeLists.txt","workdir":"/repo"}))')=>
  ({type:'custom_tool_call',call_id:id,name:'exec',input})
const wrapped=id=>({type:'custom_tool_call_output',call_id:id,output:[
  {type:'input_text',text:'Script completed\nWall time: 1.2 seconds\nOutput:\n'},
  {type:'input_text',text:child}]})
function setup(header={},source) {
  const rows=[]
  const parser=new StepEvents(step=>rows.push(step),source)
  const push=(type,payload,live=true)=>parser.accept({type,payload,timestamp},live)
  push('session_meta',{cwd:'/repo',...header},false)
  const response=(p,live)=>push('response_item',p,live)
  const event=(p,live)=>push('event_msg',p,live)
  const completed=(item,live)=>event({type:'item_completed',completed_at_ms:ts+40,item},live)
  return {rows,push,response,event,completed}
}

test('immediate typed calls even in a mutating turn, fetching no output text',()=>{
  const {rows,completed,event}=setup()
  event({type:'task_started',turn_id:'a'})
  completed({type:'FileChange',id:'a'})
  completed(item('shell'))
  assert.equal(rows.length,1)
  assert.match(rows[0].id,/^[a-f0-9]{32}$/)
  assert.deepEqual(rows[0],{id:rows[0].id,ts_ms:ts+40,command:argv,cwd:'/repo',ok:true,ms:1001.234567,bytes:3})
  completed({type:'McpToolCall',server:'vif',tool:'code_query',id:'tool',arguments:{op:'files'},
    duration:{secs:0,nanos:7333},result:{content:[{text:'private'},{text:'é'}]},status:'completed'})
  assert.deepEqual(rows[1],{id:rows[1].id,ts_ms:ts+40,tool:'code_query',args:{op:'files'},
    cwd:'/repo',ok:true,ms:0.007333,bytes:9})
  completed({type:'McpToolCall',server:'untrusted',tool:'code_query',id:'tool2'})
  completed(item('failed',{command:'touch file',exit_code:3}))
  assert.equal(rows.length,3)
  assert.equal(rows.at(-1).ok,false)
  assert.ok(!JSON.stringify(rows).includes('private'))
})

test('skips old completions and mirrored output, includes historical start and live completion',()=>{
  const {rows,response,completed}=setup()
  response(raw('old'),false)
  completed(item('old'),false)
  response(output('old',child))
  response(raw('new'),false)
  response(output('new',child))
  assert.equal(rows.length,1)
  assert.equal(rows[0].ms,0.123456)
  assert.equal(rows[0].bytes,3)
  assert.equal(rows[0].ok,true)
  assert.equal(rows[0].ts_ms,ts)
})

test('stable IDs across inherited histories, no vif_eval calls',()=>{
  const parent=setup({id:'parent'})
  const child=setup({id:'child',source:{subagent:{}}})
  const own=setup({originator:'vif_eval'})
  for (const h of [parent,child,own]) h.completed(item('inherited'))
  assert.equal(own.rows.length,0)
  assert.equal(child.rows[0].id,parent.rows[0].id)
})

test('each subagent and turn contributes its own repeated reads, even with scoped call IDs',()=>{
  const parent=setup({id:'parent'},'/private/parent.jsonl')
  const sub=setup({id:'child',source:{subagent:{}}},'/private/child.jsonl')
  for (const rollout of [parent,sub]) {
    for (const turn_id of ['first','second']) {
      rollout.event({type:'task_started',turn_id})
      rollout.completed(item('call-1',{command:['/bin/zsh','-lc','VIF_LOG= vif read file']}))
      rollout.completed(item('call-1'))
      rollout.event({type:'task_complete',turn_id})
    }
  }
  const rows=[...parent.rows,...sub.rows]
  assert.equal(rows.length,4)
  assert.equal(new Set(rows.map(r=>r.id)).size,4)
  assert.ok(!JSON.stringify(rows).includes('private/'))
  for (const rollout of [parent,sub]) rollout.completed(item('exec-dadadada-0000-0000-0000-000000000001'))
  assert.equal(parent.rows.at(-1).id,sub.rows.at(-1).id)
})

test('distinct explicit calls are not collapsed by source, command text or timestamp',()=>{
  const {response,completed,event,rows}=setup()
  response(wrapper('outer'))
  completed(item('same',{callId:'one'}))
  event({...item('same'),type:'exec_command_end',call_id:'one'})
  event({...item('same'),type:'exec_command_end',call_id:'two'})
  response(wrapped('outer'))
  response(raw('three'))
  response(output('three',child))
  completed(item('four'))
  assert.equal(rows.length,5)
  assert.equal(new Set(rows.map(r=>r.id)).size,5)
  assert.deepEqual(rows.map(r=>r.ms),[1001.234567,1001.234567,0.123456,0.123456,1001.234567])
})

test('counts each repeated command once across independent completion IDs',()=>{
  const {rows,response,completed,event}=setup()
  response(wrapper('wrapper1'))
  response(wrapper('wrapper2'))
  for (const id of ['1','2']) {
    completed(item('typed'+id))
    completed(item('typed'+id))
    event({...item('legacy'+id),type:'exec_command_end'})
    response(wrapped('wrapper'+id))
  }
  assert.equal(rows.length,2)
  assert.notEqual(rows[0].id,rows[1].id)
  assert.ok(rows.every(row=>row.ms===1001.234567))
})

test('a legacy duplicate cannot consume the pending output of a second identical command',()=>{
  const {rows,response,completed,event}=setup()
  response(wrapper('first'))
  response(wrapper('second'))
  completed(item('typed'))
  event({...item('legacy'),type:'exec_command_end'})
  response(wrapped('first'))
  response(wrapped('second'))
  assert.deepEqual(rows.map(row=>row.ms),[1001.234567,0.123456])
})

test('plain raw output with a wrapper clock labels it, unfinished processes do not count',()=>{
  const {rows,response,completed}=setup()
  response(raw('plain',{arguments:{cmd,workdir:'sub'}}))
  response(output('plain','Chunk ID: 12\nWall time: 0.1234 seconds\nProcess exited with code 0\nOriginal token count: 1\nOutput:\né'))
  assert.deepEqual(rows[0],{id:rows[0].id,ts_ms:ts,cwd:'/repo/sub',command:cmd,ms:123.4,
    metricSource:'wrapper',bytes:2,ok:true})
  completed(item('plain'))
  response(raw('running'))
  response(output('running','Wall time: 0.5000 seconds\nProcess running with session ID 58\nOutput:\n'))
  response(wrapper('running2'))
  response(output('running2','{"session_id":3,"wall_time_seconds":1,"output":""}'))
  assert.equal(rows.length,1)
})

test('unwraps literal code mode data and extracts the actual child duration',()=>{
  const {rows,response}=setup()
  response(wrapper('one'))
  response(wrapped('one'))
  response(wrapper('two',"// @exec: {}\ntext(await tools.exec_command({cmd:'ls',workdir:'sub'}));"))
  response(wrapped('two'))
  assert.deepEqual(rows[0],{id:rows[0].id,ts_ms:ts,cwd:'/repo',command:cmd,ms:0.123456,bytes:3,ok:true})
  assert.equal(rows[1].command,'ls')
  assert.equal(rows[1].cwd,'/repo/sub')
  for (const arg of ['{cmd:globalThis.noSuchCall()}','{cmd:"ls",...more}','{cmd:"ls"})); text(await tools.exec_command({cmd:"cat"}']) {
    response(wrapper('invalid','text(await tools.exec_command('+arg+'))'))
    response(wrapped('invalid'))
  }
  assert.equal(rows.length,2)
})

test('projected stdout cannot spoof child timings or status',()=>{
  const {rows,response}=setup()
  response(wrapper('one','text((await tools.exec_command({"cmd":"cat result.json"})).output)'))
  response(wrapped('one'))
  assert.deepEqual(rows[0],{id:rows[0].id,ts_ms:ts,cwd:'/repo',command:'cat result.json',
    ms:1200,metricSource:'wrapper',bytes:Buffer.byteLength(child),ok:null,completed:true})
})

test('literal backtick wrappers preserve mixed chains and quoted patterns without evaluating interpolation',()=>{
  const {rows,response,completed}=setup()
  const chain="git status -sb; VIF_LOG= vif read eval/live_ab.mjs:1-10; rg -n 'a|b' eval/live_ab.mjs | head -30"
  const wrap=command=>'text(await tools.exec_command({cmd:`'+command+'`,workdir:`/repo`}))'
  response(wrapper('single',wrap(chain)))
  response(wrapped('single'))
  assert.equal(rows[0].command,chain)
  response(wrapper('mirrored',wrap(chain)))
  completed(item('child',{command:['/bin/zsh','-lc',chain]}))
  response(wrapped('mirrored'))
  response(wrapper('lines',wrap('cat a\ncat b')))
  response(wrapped('lines'))
  assert.equal(rows[2].command,'cat a\ncat b')
  for(const text of ['cat ${file}','cat ${tool()}','cat a`+value+`','cat a`,cmd:`cat b']) {
    response(wrapper('unsafe',wrap(text)))
    response(wrapped('unsafe'))
  }
  assert.equal(rows.length,3)
  assert.equal(rows[1].ms,1001.234567)
})

test('only finished wrappers without exit codes qualify for a local remeasurement',()=>{
  const {rows,response,event,completed}=setup()
  response(wrapper('failed'))
  response({...wrapped('failed'),is_error:true})
  response(wrapper('running'))
  response(output('running','Script running with cell ID 44'))
  event({type:'item_started',item:item('start')})
  completed(item('active',{status:'inProgress'}))
  completed({type:'command_execution',id:'typed',command:cmd})
  assert.equal(rows.length,2)
  assert.equal(rows[0].ok,false)
  assert.ok(!rows[0].completed)
  assert.equal(rows[1].ok,null)
  assert.equal(rows[1].completed,true)
})

test('raw MCP names, mixed namespaces, matching typed IDs and unknown measurements',()=>{
  const {rows,response,completed,push}=setup()
  push('turn_context',{cwd:'/project'})
  response(raw('mcp',{name:'code_query',namespace:'mcp__vif',arguments:'{"op":"locate"}'}))
  completed({type:'mcpToolCall',server:'vif',tool:'code_query',arguments:{op:'locate'},id:'mcp',durationMs:2,
    result:{content:[{text:'hello'}],isError:false}})
  response(output('mcp',[{text:'Wall time: 0.020 seconds\nOutput:\nhello'}]))
  response(raw('other',{name:'code_query',namespace:'other'}))
  response(output('other','ignored'))
  response(raw('web',{name:'mcp__vif__web_query',arguments:'{"urls":[]}'}))
  response(output('web',[{text:'Wall time: 0.100 seconds\nOutput:\n1234'}]))
  completed({type:'CommandExecution',id:'unknown',command:'pwd'})
  assert.equal(rows.length,3)
  assert.equal(rows[0].ms,2)
  assert.equal(rows[0].bytes,5)
  assert.equal(rows[0].ok,true)
  assert.deepEqual(rows[1],{id:rows[1].id,ts_ms:ts,cwd:'/project',tool:'web_query',args:{urls:[]},
    ms:100,metricSource:'wrapper',ok:null,bytes:4,completed:true})
  assert.deepEqual(rows[2],{id:rows[2].id,ts_ms:ts+40,cwd:'/project',command:'pwd',ok:null,ms:null,bytes:null,completed:true})
})

test('legacy shell and MCP events, no invented elapsed time',()=>{
  const {event,rows}=setup()
  event({type:'exec_command_end',call_id:'shell',command:'ls',stdout:'abc',stderr:'!',exit_code:0,duration_ms:0})
  event({type:'mcp_tool_call_end',call_id:'mcp',invocation:{server:'vif',tool:'code_query',arguments:{op:'files'}},
    result:{Ok:{content:[{text:'[]'}]}}})
  assert.deepEqual(rows[0],{id:rows[0].id,ts_ms:ts,cwd:'/repo',command:'ls',ok:true,ms:0,bytes:4})
  assert.deepEqual(rows[1],{id:rows[1].id,ts_ms:ts,cwd:'/repo',tool:'code_query',args:{op:'files'},ok:true,ms:null,bytes:2})
})

test('Desktop file URLs resolve to the same cwd as raw calls and remote URLs never fall back',()=>{
  const {rows,completed,response}=setup({cwd:'file:///work/repo%202'})
  response(wrapper('outer','text(await tools.exec_command({"cmd":"head -n 5 CMakeLists.txt","workdir":"/work/repo 2"}))'))
  completed(item('typed',{cwd:'file:///work/repo%202'}))
  response(wrapped('outer'))
  assert.equal(rows.length,1)
  assert.equal(rows[0].cwd,'/work/repo 2')
  for (const cwd of ['file://otherhost/repo','file:///work%2frepo','file:///path%00','ssh://host/project']) {
    completed(item(cwd,{cwd}))
    assert.equal(rows.at(-1).cwd,null)
  }
})
