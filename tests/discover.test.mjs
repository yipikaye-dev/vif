import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, cliTimeout} from './mcp.mjs'

const now=Date.now(), day=86400000, iso=t=>new Date(t).toISOString()
const proxy=(extra={})=>({ts_ms:now,tool:'proxy',kind:'proxy',op:'compress',cache_hit:false,cache_hits:0,
  elapsed_us:380,input_bytes:8192,output_bytes:991,ok:true,truncated:true,replaced:1,...extra})
const record=(payload,t=now)=>({type:'event_msg',timestamp:iso(t),payload})
function write(path,rows){
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,rows.map(r=>typeof r==='string'?r:JSON.stringify(r)).join('\n'))
}

function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'vif-discover-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const env={HOME:home,PATH:'/usr/bin:/bin',VIF_NO_DAEMON:'1',COLUMNS:'42'}
  const cwd=join(home,'private-project'),log=join(home,'.local/state/vif/usage.jsonl')
  mkdirSync(cwd)
  const run=(...args)=>execFileSync(binary,args,{env,cwd,encoding:'utf8',timeout:cliTimeout(5000),stdio:'pipe'})
  const discover=(...args)=>JSON.parse(run('discover','--json',...args))
  return {env,home,cwd,run,log,discover}
}

test('discover pairs Codex tool outputs, deduplicates mirrors and never runs a historical command',t=>{
  const {home,cwd,log,run,discover}=fixture(t)
  const file=join(home,'.codex/sessions/2026/01/session.jsonl')
  function pair(call_id,cmd,output,code=0) {
    return [
      {type:'response_item',timestamp:iso(now),payload:{type:'function_call',call_id,name:'exec_command',arguments:JSON.stringify({cmd})}},
      {type:'response_item',timestamp:iso(now),payload:{type:'function_call_output',call_id,
        output:JSON.stringify({output,metadata:{exit_code:code,duration_seconds:Number(call_id)}})}}
    ]
  }
  const mirror=(call_id,stdout)=>record({type:'item_completed',item:{type:'commandExecution',callId:call_id,
    command:['/bin/zsh','-lc','cat src/private'],exitCode:0,aggregatedOutput:stdout,cwd}})
  write(file,[
    {type:'session_meta',payload:{cwd},timestamp:iso(now)},
    ...pair('1','rg private src','src/private'),
    ...pair('2','cat src/private','private text'),
    mirror('2','private text'),
    mirror('3','private text'),
    mirror('4','changed'),
    ...pair('5','node --test','private'.repeat(2000),1),
    ...pair('6','node --test','passed'),
    ...pair('7','git diff','private'.repeat(2000)),
    ...pair('8','touch private-marker','unused'),
    record({type:'turn_aborted'})
  ])
  write(log,[proxy({input_tokens:500,cached_tokens:250,output_tokens:33,cost:.05,prefix_drift:'tools_changed'}),
    proxy({prefix_drift:'private',cost:'private'}),proxy({ts_ms:now-10*day,cost:10})])
  const before=readFileSync(file,'utf8')
  const r=discover('--days','2')
  assert.equal(r.sessions,1)
  assert.equal(r.tool_outputs,8)
  const o=r.opportunities
  assert.deepEqual(o.repeated_reads,{count:1,output_bytes:12})
  assert.equal(o.estimated_repeat_tokens,3)
  assert.equal(o.search_then_read,1)
  assert.equal(o.failed_commands,1)
  assert.equal(o.retries,1)
  assert.deepEqual(o.noisy_runners,{count:1,output_bytes:14000})
  assert.equal(o.noisy_filters.count,1)
  assert.equal(o.large_outputs.count,2)
  assert.deepEqual(o.aborted_outputs,{count:1,output_bytes:6})
  assert.deepEqual(r.provider.prefix_drift,{tools_changed:1})
  assert.deepEqual([r.provider.requests,r.provider.input_tokens,r.provider.kv_hit_pct,r.provider.cost],[2,500,50,.05])
  assert.equal(r.provider.reported.cost,1)
  assert.deepEqual(r.daily,[{date:iso(now).slice(0,10),codex_outputs:8,claude_outputs:0,vif_calls:0,proxy_requests:2}])
  assert.equal(readFileSync(file,'utf8'),before)
  const plain=run('discover')
  assert.match(plain,/vif pack/)
  assert.match(plain,/vif check/)
  assert.match(plain,/Provider-reported usage · all projects/)
  assert.doesNotMatch(plain+JSON.stringify(r),/private|changed.*private|src\/|unused|marker/)
  assert(!existsSync(join(cwd,'private-marker')))
})

test('discover honors custom homes, record dates and complete project components, without attributing global spend',t=>{
  const {env,home,cwd,discover}=fixture(t)
  env.CODEX_HOME=join(home,'codex dir')
  env.CLAUDE_CONFIG_DIR=join(home,'claude dir')
  env.VIF_LOG=join(home,'use.jsonl')
  const item=(id,name,input,result,dir=cwd)=>[
    {type:'assistant',cwd:dir,timestamp:iso(now),message:{content:[{type:'tool_use',id,name,input}]}},
    {type:'user',cwd:dir,timestamp:iso(now),message:{content:[{type:'tool_result',tool_use_id:id,content:result}]}}
  ]
  write(join(env.CLAUDE_CONFIG_DIR,'projects/-p/log.jsonl'),[
    ...item('a','Grep',{pattern:'key'},'found'),
    ...item('b','Read',{file_path:'private'},'content'),
    ...item('c','Read',{file_path:'private'},[{type:'text',text:'content'}]),
    ...item('d','Read',{file_path:'private',offset:4},'content'),
    ...item('e','Read',{file_path:'private'},'content',cwd+'-other')
  ])
  write(join(env.CODEX_HOME,'sessions/mixed.jsonl'),[
    {type:'turn_context',payload:{cwd:join(cwd,'src')}},
    record({type:'exec_command_end',command:['cat','a'],aggregated_output:'changed',exit_code:0},now-9*day),
    record({type:'exec_command_end',command:['cat','a'],aggregated_output:'here',exit_code:0}),
    record({type:'exec_command_end',command:['cat','a'],cwd:cwd+'-other',aggregated_output:'here',exit_code:0})
  ])
  write(env.VIF_LOG,[proxy({cost:2}),{ts_ms:now,tool:'code_query'}])
  const r=discover('--project','.')
  assert.equal(r.sessions,2)
  assert.equal(r.tool_outputs,5)
  assert.equal(r.opportunities.repeated_reads.count,1)
  assert.equal(r.opportunities.search_then_read,1)
  assert.deepEqual([r.provider.scope,r.provider.cost,r.provider.vif_calls],['all_projects',2,1])
  assert.equal(r.provider.input_tokens,null)
  assert.equal(discover().tool_outputs,7)
  assert.equal(discover('--days','20').tool_outputs,8)
})

test('discover tolerates empty, malformed and oversized logs without following symlinks or writing metadata',t=>{
  const {home,discover}=fixture(t)
  const blank=discover()
  assert.equal(blank.provider.cost,null)
  assert(!existsSync(join(home,'.local')))
  assert(!existsSync(join(home,'.codex')))
  const base=join(home,'.codex/sessions')
  const row=record({type:'exec_command_end',command:['head','a'],aggregated_output:'ok',exit_code:0})
  write(join(base,'test.jsonl'),['{','['.repeat(200000),JSON.stringify({text:'x'.repeat(1024*1024)}),row])
  write(join(home,'foreign'),[row])
  symlinkSync(join(home,'foreign'),join(base,'alias.jsonl'))
  const r=discover()
  assert.equal(r.tool_outputs,1)
  assert.equal(r.skipped_records,3)
  for(const args of [['--days','0'],['--days','-3'],['--days','2x'],['--days'],['--project','missing'],['--bogus']])
    assert.throws(()=>discover(...args))
})

test('discover keeps split records intact and call IDs local to each session across parallel scans',t=>{
  const {home,cwd,discover}=fixture(t)
  const sessions=join(home,'.codex/sessions')
  const output='a'.repeat(268000)+'\nλ📚'
  const bytes=Buffer.byteLength(output)
  const call=(call_id,cmd,stdout)=>record({type:'item_completed',item:{
    type:'command_execution',call_id,cwd,command:cmd,stdout,exitCode:0}})
  const count=7
  for(let i=0;i<count;++i){
    write(join(sessions,`${i}.jsonl`),[
      call('find','rg name .','match'),
      {type:'response_item',timestamp:iso(now),payload:{type:'reasoning',text:'ignore',
        extra:{type:'exec_command_end',command:'cat ignored',output:'x'.repeat(250000)}}},
      call('a','cat file',output),
      'x'.repeat(1100000),
      call('b','cat file',output) // split, unterminated final record
    ])
  }
  const all=discover('--project','.')
  assert.deepEqual([all.sessions,all.tool_outputs,all.skipped_records],[count,3*count,count])
  assert.equal(all.opportunities.search_then_read,count)
  assert.deepEqual(all.opportunities.repeated_reads,{count,output_bytes:bytes*count})
  assert.deepEqual(all.opportunities.large_outputs,{count:2*count,output_bytes:2*bytes*count})
  assert.deepEqual(discover('--project','.'),all)
})

test('discover validates ignored JSON fields and preserves per-row UTC dates and calendar offsets',t=>{
  const {home,discover}=fixture(t)
  const file=join(home,'.codex/sessions/events.jsonl')
  mkdirSync(dirname(file),{recursive:true})
  const date=iso(now).slice(0,10)
  const line=timestamp=>JSON.stringify({timestamp,type:'event_msg',
    payload:{type:'exec_command_end',command:'cat sample',stdout:'okay'}})+'\n'
  writeFileSync(file,Buffer.concat([
    Buffer.from(line(date+'T01:00:00Z')+line(date+'T01:00:00+03:00')),
    Buffer.from('{"unused":"\\ud800"}\n{"unused":"'),Buffer.from([0xc0,0xaf]),
    Buffer.from('"}\n{"unused":false,}\n{"unused":"\\ud83d\\udcda"}\n'),
    Buffer.from(line(date+'T12:04:05.123456Z')+line(Math.floor(now/1000)))
  ]))
  const today=discover('--days','1')
  assert.equal(today.skipped_records,3)
  assert.equal(today.tool_outputs,3)
  assert.equal(discover('--days','2').tool_outputs,4)
})

test('discover handles scoped command IDs, typed MCP reads, wrappers and unfinished processes',t=>{
  const {home,discover}=fixture(t)
  const command=record({type:'item_completed',item:{type:'CommandExecution',id:'call-1',
    command:['/bin/bash','-lc','pytest'],stdout:'banner',stderr:'err\n'.repeat(3000),exitCode:1}})
  const mcp=(id,op)=>record({type:'item_completed',item:{type:'McpToolCall',id,server:'vif',tool:'code_query',
    arguments:{op,paths:['private']},result:{content:[{text:'match'}]}}})
  const response=payload=>({type:'response_item',timestamp:iso(now),payload})
  const shell=(call_id,output)=>[
    response({type:'function_call',name:'exec_command',arguments:{cmd:'pytest'},call_id}),
    response({type:'function_call_output',call_id,output})
  ]
  write(join(home,'.codex/sessions/two.jsonl'),[
    record({type:'task_started'}),command,record({type:'task_complete'}),
    record({type:'task_started'}),command,
    ...shell('a','Wall time: 2 seconds\nProcess running with session ID 3\nOutput:\n'),
    ...shell('b','Exit code: 0\nWall time: 0.09 seconds\nOutput:\nok'),
    mcp('c','search'),mcp('d','read'),mcp('e','read'),record({type:'agent_message'}),record({type:'turn_aborted'})
  ])
  write(join(home,'.codex/sessions/eval.jsonl'),[{type:'session_meta',payload:{originator:'vif_eval'}},command])
  const r=discover(),o=r.opportunities
  assert.equal(r.tool_outputs,6)
  assert.equal(o.search_then_read,1)
  assert.equal(o.repeated_reads.count,1)
  assert.deepEqual([o.failed_commands,o.retries,o.noisy_runners.count],[2,2,2])
  assert.equal(o.aborted_outputs.count,0)
})

test('stats --graph --recalls --secrets use trusted categories, daily totals and distinguish missing measurements',t=>{
  const {run,log}=fixture(t)
  const args=['stats','--graph','--recalls','--secrets','--days','3']
  const report=()=>JSON.parse(run(...args,'--json'))
  assert.equal(report().proxy.masked_total,null)
  assert.match(run(...args),/Masked secrets\s+No measurements/)
  write(log,[
    proxy({ts_ms:now-4*day,masked_secrets:{AWS:999}}),
    proxy({ts_ms:now-day,masked_secrets:{},recalled_blobs:0,recalled_bytes:0}),
    proxy({masked_secrets:{AWS:2,SLACK:-1,PEM:'secret',private:3},recalled_blobs:2,recalled_bytes:996}),
    proxy({masked_secrets:{AWS:1,GITHUB:1},recalled_blobs:1,recalled_bytes:103}),
    {...proxy(),tool:'code_query',op:'read',masked_secrets:{AWS:2}}
  ])
  const data=report()
  assert.deepEqual(data.proxy.masked_secrets,{AWS:3,GITHUB:1})
  assert.equal(data.proxy.masked_total,4)
  assert.equal(data.proxy.mask_samples,3)
  assert.equal(data.proxy.recall_requests,2)
  assert.equal(data.proxy.recalled_bytes,1099)
  assert.deepEqual(data.daily.map(d=>[d.cli.calls,d.proxy.requests,d.proxy.masked_total]),[[0,1,0],[1,2,4]])
  const plain=run(...args)
  assert.match(plain,/Proxy recalls\s+2 requests\s+3 blobs\s+1099 B/)
  assert.match(plain,/Masked secrets\s+4 occurrences/)
  assert.match(plain,/AWS 3\s+GITHUB 1/)
  assert.match(plain,/1 \+ 2\s+#+\++/)
  assert.doesNotMatch(plain+JSON.stringify(data),/private|SLACK|PEM/)
  assert.ok(plain.split('\n').every(s=>[...s].length<=42),plain)
})

test('discover recognizes quoted search alternations and a literal cd prefix while rejecting pipelines',t=>{
  const {home,cwd,discover}=fixture(t)
  const project=join(cwd,'src one')
  mkdirSync(project)
  const call=(cmd,dir=cwd)=>record({type:'exec_command_end',command:['/bin/zsh','-lc',cmd],cwd:dir,
    aggregated_output:'data',exit_code:0})
  write(join(home,'.codex/sessions/shell.jsonl'),[
    call("cd 'src one' && VIF_LOG= vif search 'a|b' file"),
    call('cat file',project),
    call('cd -- "src one" && cat file'),
    call('cd "src one" && rg -n "a|b" file'),
    call("cd 'src one' && head file"),
    call("cd 'src one' && rg 'a|b' file | head"),
    call('cat another',project),
    call("rg 'broken|quote",project),call('cat last',project),
    call("cd 'src one' && rg 'a|b' file && true"),
    call('cat more',project),
    call('cd .. && cat file',project),
    call('cd .. && cat file',project),
    call("rg 'one|two' ."),call('cat next',project)
  ])
  const all=discover()
  assert.equal(all.opportunities.search_then_read,2)
  assert.equal(all.opportunities.repeated_reads.count,2)
  const scoped=discover('--project',project)
  assert.equal(scoped.tool_outputs,12)
  assert.equal(scoped.opportunities.search_then_read,2)
  assert.equal(scoped.opportunities.repeated_reads.count,1)
})
