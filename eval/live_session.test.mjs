import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from './live_session.mjs'
import { answerMatch, commandCall, safeCalls } from './live_calls.mjs'

const row = (type, payload) => ({type, payload})
const event = (type, data = {}) => row('event_msg', {type, ...data})
const item = data => event('item_completed', {item:data})
const raw = (name, extra = {}) => row('response_item', {type:'function_call', name, ...extra})
const mcp = (tool, extra = {}) => item({type:'McpToolCall', server:'vif', tool, ...extra})
const legacy = (call_id, tool) => event('McpToolCallEnd', {call_id, invocation:{server:'vif', tool}})
const tokens = (input_tokens, cached_input_tokens) => ({input_tokens, cached_input_tokens})
const count = (...args) => event('token_count', {info:{total_token_usage:tokens(...args)}})
const usage = (response_id, ...args) => row('token_usage_record', {response_id, turn_token_usage:tokens(...args)})
const start = turn_id => ({...event('task_started', {turn_id}), timestamp:'2026-01-01T12:00:00.100Z'})
const context = row('turn_context', {model:'gpt-6-astra', effort:'medium', cwd:'/repo'})
const prompt = 'Where is the retry limit?'
const user = event('user_message', {message:prompt})
const end = {...event('task_complete'), timestamp:'2026-01-01T12:00:02.650Z'}
const code = raw('mcp__vif__code_query', {call_id:'raw1'})
const missing = (op,kind='vif') => ({kind,op,ms:null,bytes:null,ok:null})

function parse(rows, session = new Session('fixture')) {
  const jsonl = rows.map(r => JSON.stringify(r)).join('\n')
  return jsonl.split('\n').map(line => session.accept(JSON.parse(line))).filter(Boolean)
}

function finish(body) {
  const results = parse([start('a'), ...body, usage('r', 120, 30), end])
  assert.equal(results.length, 1)
  return results[0]
}

test('an opening user item can label a turn but cannot authorize a replay', () => {
  const opening=event('item_started',{item:{type:'UserMessage',content:[
    {type:'input_text',text:'# AGENTS.md instructions for /repo'},
    {type:'text',text:'Read the   error log'}
  ]}})
  const partial=finish([context,opening,code])
  assert.equal(partial.openingPreview,'Read the error log')
  assert.equal(partial.prompt,undefined)
  assert.equal(partial.reason,'missing_prompt')
  const complete=finish([context,opening,user,code])
  assert.equal(complete.prompt,prompt)
  assert.equal(complete.openingPreview,undefined)
  assert.equal(complete.skip,null)
})

test('mirror events with different IDs count once per tool and response', () => {
  const [result] = parse([start('a'), context, user,
    row('response_item', {type:'message', role:'user', content:[{type:'input_text', text:prompt}]}),
    item({type:'UserMessage', content:[{type:'text', text:prompt}]}),
    event('item_started', {item:{type:'McpToolCall', server:'vif', tool:'code_query', id:'item1'}}),
    code, mcp('code_query', {id:'item1'}), legacy('legacy1', 'code_query'), usage('r1', 100, 20),
    raw('web_query', {namespace:'mcp__vif', call_id:'raw2'}), mcp('web_query', {id:'item2'}),
    mcp('code_query', {id:'item3'}), usage('r2', 310, 90), usage('r2', 310, 90), end])
  assert.equal(result.skip, null)
  assert.equal(result.prompt, prompt)
  assert.equal(result.cwd, '/repo')
  assert.equal(result.model, 'gpt-6-astra')
  assert.equal(result.transport,'mcp')
  assert.equal(result.observed,'vif')
  assert.equal(result.effort, 'medium')
  assert.deepEqual(result.vif, {status:'completed', wall_ms:2550, llm_turns:2,
    input_tokens:310, cached_input_tokens:90, uncached_input_tokens:220, vif_calls:3, web_calls:1,
    calls:[missing('code_query'),missing('web_query'),missing('code_query')]})
})

test('legacy cumulative counters subtract prior calls and ignore unchanged snapshots', () => {
  const [result] = parse([start('first'), context, user, count(500, 120), end,
    start('next'), context, user, legacy('a', 'code_query'), count(600, 150), count(600, 150),
    legacy('b', 'web_query'), legacy('c', 'code_query'), count(820, 200), end])
  assert.equal(result.skip, null)
  assert.deepEqual(result.vif, {status:'completed', wall_ms:2550, llm_turns:2,
    input_tokens:320, cached_input_tokens:80, uncached_input_tokens:240, vif_calls:3, web_calls:1,
    calls:[missing('code_query'),missing('web_query'),missing('code_query')]})
})

test('a legacy write after an eligible read still disqualifies the turn', () => {
  const result = finish([context, user, legacy('a', 'web_query'), legacy('b', 'run_check')])
  assert.equal(result.skip, 'skipped (write)')
})

test('Desktop code mode needs a confirmed MCP read and rejects extra code', () => {
  const nested = input => row('response_item', {type:'custom_tool_call', name:'exec', input})
  const call = 'text(await tools.mcp__vif__code_query({"op":"files"}))'
  const result = finish([context, user, nested(call), mcp('code_query')])
  assert.equal(result.skip, null)
  assert.equal(result.vif.vif_calls, 1)
  assert.deepEqual(result.vif.calls,[missing('files')])
  assert.equal(finish([context, user, nested(call), code]).skip, 'skipped (context)')
  const mixed = nested(call + '; await tools.apply_patch("ignored")')
  assert.equal(finish([context, user, mixed, mcp('code_query')]).skip, 'skipped (write)')
})

test('aborted tool turns are visible but never replayed, plain chat and unfinished turns stay out of the ledger', () => {
  const results=parse([start('a'), context, user, usage('r', 20, 10), end,
    start('b'), context, user, code, event('turn_aborted'), end,
    start('c'), context, user, code, event('task_complete', {status:'failed'}),
    start('d'), context, user, code])
  assert.deepEqual(results.map(r=>r.skip),['skipped (aborted)','skipped (aborted)'])
})

test('missing or ambiguous replay context is skipped', () => {
  for (const body of [[user, code], [context, code], [context, user, user, code],
    [context, user, code, item({type:'UserMessage', message:'Different request'})],
    [context, user, mcp('code_query', {status:'failed'})]]) {
    assert.equal(finish(body).skip, 'skipped (context)', JSON.stringify(body))
  }
  assert.equal(finish([context,event('user_message',{message:prompt,images:['image']}),code]).skip,'skipped (image)')
  const [partial] = parse([start('a'), context, user, code, count(500, 200), end], new Session('tail', true))
  assert.equal(partial.skip, 'skipped (context)')
})

test('a single unsafe action disqualifies the whole turn', () => {
  for (const action of [
    item({type:'FileChange'}), event('item_started', {item:{type:'fileChange'}}),
    event('McpToolCallBegin', {invocation:{server:'vif', tool:'run_check'}}),
    event('item_started', {item:{type:'CommandExecution', command:'touch f'}}),
    event('patch_apply_end'), row('response_item', {type:'custom_tool_call', name:'apply_patch'}),
    row('response_item', {type:'other_tool_call'}), event('command_execution',{command:'touch f'}),
    mcp('run_check', {readOnlyHint:true}), raw('mcp__vif__run_check'),
    mcp('save', {server:'other'}), raw('mcp__other__write', {call_id:'unknown'}),
    mcp('web_query', {readOnlyHint:false}), item({type:'CommandExecution', command:'touch f'}),
    event('exec_command_end', {command:['/bin/bash', '-lc', 'cat a > b']}),
    raw('exec_command', {arguments:JSON.stringify({cmd:'ls; rm a'})}),
  ]) assert.equal(finish([context, user, code, action]).skip, 'skipped (write)', JSON.stringify(action))
})

test('safe shell reads and confirmed read-only MCP calls can accompany vif', () => {
  const result = finish([context, user, mcp('web_query'),
    raw('exec_command', {arguments:JSON.stringify({cmd:'rg retry src | head -10'})}),
    item({type:'CommandExecution', command:['/bin/zsh', '-lc', 'cat src/main.cpp']}),
    raw('mcp__docs__read', {call_id:'doc'}), mcp('read', {server:'docs', id:'doc', readOnlyHint:true})])
  assert.equal(result.skip, null)
  assert.equal(result.vif.vif_calls, 1)
  assert.equal(result.vif.web_calls, 1)
})

const shell = (cmd, call_id, extra={}) => raw('exec_command',
  {call_id,namespace:'functions',arguments:JSON.stringify({cmd,...extra})})
const command = (command,id,extra={}) => ({type:'CommandExecution',command,id,...extra})
const nested = input => row('response_item', {type:'custom_tool_call',name:'exec',input})

test('CLI-only rollouts accept each source and preserve the web count', () => {
  for (const [action,web] of [
    [shell('vif locate "Where is code?"','r'),0],
    [item(command(['/bin/zsh','-lc','build/vif agg logs --group-by region'],'i')),0],
    [event('exec_command_end',{command:['vif','web','https://example.com']}),1],
    [row('response_item',command('vif code_query \'{"op":"files"}\'','a')),0],
    [event('command_execution',{command:['/bin/zsh','-lc','vif web_query \'{"urls":["https://example.com"]}\'']}),1],
    [nested('text(await tools.exec_command({cmd:\'vif locate "find handlers"\', max_output_tokens:2000}))'),0],
    [nested('await tools.exec_command({"cmd":"vif web https://example.com", "tty":false});'),1],
  ]) {
    const turn=finish([context,user,action])
    assert.equal(turn.transport,'cli')
    assert.equal(turn.skip,null)
    assert.equal(turn.vif.vif_calls,1)
    assert.equal(turn.vif.web_calls,web)
  }
})

test('compact CLI reads and searches count as vif calls without retaining file names or patterns',()=>{
  const read='vif read src/private.cpp:3-8'
  const search="vif search 'privatePattern' src -i -C2"
  const turn=finish([context,user,shell(read,'r'),item(command(read,'i',{exitCode:0,aggregatedOutput:'é'})),
    item(command(['/bin/zsh','-lc',search],'s',{exitCode:0,aggregatedOutput:'one\n'}))])
  assert.equal(turn.skip,null)
  assert.equal(turn.observed,'vif')
  assert.equal(turn.transport,'cli')
  assert.equal(turn.vif.vif_calls,2)
  assert.equal(turn.vif.web_calls,0)
  assert.deepEqual(turn.vif.calls,[
    {kind:'vif',op:'read',ms:null,bytes:2,ok:true},
    {kind:'vif',op:'search',ms:null,bytes:4,ok:true},
  ])
  assert.doesNotMatch(JSON.stringify(turn),/private/)
})

test('first-match mirrors count one web read and explicit write options disqualify the turn', () => {
  const cmd='vif web https://example.com --first-match --selector "#main"'
  const actions=[context,user,shell(cmd,'call'),item(command(['/bin/zsh','-lc',cmd],'item'))]
  const turn=finish(actions)
  assert.equal(turn.transport,'cli')
  assert.equal(turn.skip,null)
  assert.equal(turn.vif.vif_calls,1)
  assert.equal(turn.vif.web_calls,1)
  for (const suffix of [' --cache-dir data',' --cache-dir=data',' --log usage.jsonl',' >out'])
    assert.equal(finish([...actions,shell(cmd+suffix,'other')]).skip,'skipped (write)')
})

test('mirror IDs, wrappers and repeated calls count once per logical invocation and transport', () => {
  const cmd='vif web https://example.com'
  const wrapped=['/bin/zsh','-lc',cmd]
  const turn=finish([context,user,
    shell(cmd,'r1'),shell(cmd,'r1'),
    event('item_started',{item:command(wrapped,'i1')}),
    event('exec_command_begin',{command:wrapped,call_id:'legacy'}),
    item(command(wrapped,'i1')),item(command(wrapped,'i1')),
    event('exec_command_end',{command:wrapped,call_id:'legacy'}),
    shell(cmd,'r2'),item(command(cmd,'i2')),
    shell('vif locate query','r3'),item(command('vif agg logs','i4')),
    mcp('web_query',{id:'m1'}),mcp('web_query',{id:'m1'}),
    mcp('code_query',{id:'m2'})])
  assert.equal(turn.transport,'mixed')
  assert.equal(turn.skip,null)
  assert.equal(turn.vif.vif_calls,6)
  assert.equal(turn.vif.web_calls,3)
})

test('desktop Git reads and literal multiline commands count as reads, context alone never qualifies',()=>{
  const read=nested('text((await tools.exec_command({cmd:`git status --short; git log -1`})).output)')
  const lookup=nested('text(ALL_TOOLS.filter(t=>/memory|recall/i.test(t.name)))')
  const recall=mcp('recall',{server:'memory',id:'m',readOnlyHint:true})
  const health=shell('curl -fsS http://127.0.0.1:4173/api/state','c')
  const result=finish([context,user,lookup,recall,health,read])
  assert.equal(result.skip,null)
  assert.equal(result.base.shell_calls,1)
  assert.equal(result.base.web_calls,0)
  assert.equal(finish([context,user,recall,health]).reason,'no_read')
  assert.ok(finish([context,user,read,shell('cat .env','c')]).skip)
  assert.ok(finish([context,user,read,shell('cat .codex/auth.json','c')]).skip)
  assert.ok(finish([context,user,read,shell('vif read .codex/example-api-key','c')]).skip)
  assert.ok(finish([context,user,read,shell('curl "http://127.0.0.1/?token=private"','c')]).skip)
  assert.ok(finish([context,user,read,shell('curl "https://example.test/?api%5Fkey=example"','c')]).skip)
  assert.equal(finish([context,user,read,shell("rg 'token=value' src",'c')]).skip,null)
  assert.equal(finish([context,user,read,shell("vif locate 'Where is password=example parsed?'",'c')]).skip,null)
  assert.ok(finish([context,user,read,nested('await tools.exec_command({cmd:`cat ${file}`})')]).skip)
})

test('nested exec must have literal arguments and no other executable actions', () => {
  const safe=shell('vif locate query','a')
  for (const action of [
    shell('vif locate query','b',{sandbox_permissions:'require_escalated'}),
    shell('vif locate query','b',{shell:'/tmp/unknown-shell'}),
    item(command('vif locate search --log out','write')),
    item(command('vif locate query && rm file','compound')),
    item({type:'FileChange'}), mcp('run_check'), shell('vif run_check ls','b'),
    nested('text(await tools.exec_command({cmd:variable}))'),
    nested('await tools.exec_command({cmd:"vif locate q", ...options})'),
    nested('await tools.exec_command({cmd:"vif locate q" + x})'),
    nested('await tools.exec_command({cmd:"vif locate q",cmd:"touch x"})'),
    nested('await tools.exec_command({cmd:"vif locate q",max_output_tokens:01})'),
    nested('await tools.exec_command({cmd:"vif locate q"});await tools.apply_patch("x")'),
    nested('await tools.exec_command({cmd:"vif locate $(touch file)"})'),
    nested('await tools.exec_command({cmd:"vif locate q", sandbox_permissions:"require_escalated"})'),
  ]) assert.equal(finish([context,user,safe,action]).skip,'skipped (write)',JSON.stringify(action))
  const failed=finish([context,user,safe,item(command('vif locate query','bad',{exitCode:1}))])
  assert.equal(failed.skip,'skipped (context)')
  const [stock]=parse([start('x'),context,user,item(command('cat a','a')),usage('r',120,20),end])
  assert.equal(stock.observed,'base')
  assert(!Object.hasOwn(stock,'vif'))
  assert.equal(stock.base.vif_calls,0)
  assert.equal(stock.base.shell_calls,1)
  assert.deepEqual(stock.base.calls,[missing('cat','shell')])
})

test('stock reads collect one timing per invocation and never retain commands or answers',()=>{
  const cmd='rg private src | head -10'
  const stock=finish([context,user,shell(cmd,'shell'),
    event('exec_command_end',{command:['/bin/zsh','-lc',cmd],call_id:'exec',exit_code:0,
      stdout:'€',stderr:'!',duration:{secs:0,nanos:1250000}}),
    item(command(cmd,'id',{exitCode:0})),
    item({type:'AgentMessage',text:'private answer'})])
  assert.equal(stock.skip,null)
  assert.equal(stock.base.shell_calls,1)
  assert.deepEqual(stock.base.calls,[{kind:'shell',op:'rg',ok:true,ms:1.25,bytes:4}])
  const other=finish([context,user,code,row('response_item',{type:'message',role:'assistant',
    content:[{type:'output_text',text:'private answer\n'}]})])
  assert.equal(answerMatch(stock.base,other.vif),true)
  assert.equal(answerMatch({...stock.base},other.vif),null)
  assert.equal(answerMatch(stock.base,finish([context,user,code,event('agent_message',{message:'different'})]).vif),false)
  assert.doesNotMatch(JSON.stringify([stock,other]),/private|answer|src|€/)
})

test('MCP and CLI mirrors enrich the same redacted call, with raw output as fallback',()=>{
  const turn=finish([context,user,code,
    mcp('code_query',{id:'i',arguments:{op:'locate',query:'private'},status:'completed'}),
    event('McpToolCallEnd',{call_id:'legacy',invocation:{server:'vif',tool:'code_query'},
      duration:{secs:1,nanos:500000000},result:{Ok:{content:[{type:'text',text:'private'}]}}}),
    shell('vif web https://private.invalid','abc'),
    row('response_item',{type:'function_call_output',call_id:'abc',
      output:'Wall time: 0.01 seconds\nProcess exited with code 0\nOutput:\n€'})])
  assert.deepEqual(turn.vif.calls,[
    {kind:'vif',op:'locate',ms:1500,bytes:7,ok:true},
    {kind:'vif',op:'web',ms:10,bytes:3,ok:true}
  ])
  assert.doesNotMatch(JSON.stringify(turn),/private|€/)
})

test('parallel MCP timings follow stable invocation IDs even when completion order reverses',()=>{
  const turn=finish([context,user,
    raw('mcp__vif__code_query',{call_id:'first',arguments:'{"op":"search"}'}),
    raw('mcp__vif__code_query',{call_id:'second',arguments:'{"op":"locate"}'}),
    mcp('code_query',{id:'second',duration_ms:30}),
    mcp('code_query',{id:'first',duration_ms:60})])
  assert.deepEqual(turn.vif.calls,[{...missing('search'),ms:60},{...missing('locate'),ms:30}])
})

test('literal output wrappers allow one read but never extra code or a failed vif win',()=>{
  const action=nested('// @exec: {"max_output_tokens": 1000}\ntext((await tools.exec_command({cmd:"cat README.md"})).output);')
  assert.equal(finish([context,user,action]).observed,'base')
  assert.equal(finish([context,user,action,nested('text((await tools.exec_command({cmd:"touch x"})).output)')]).skip,'skipped (write)')
  const result=row('response_item',{type:'function_call_output',call_id:'x',
    output:'Wall time: 0.3 seconds\nProcess exited with code 1\nOutput:\nprivate'})
  assert.equal(finish([context,user,shell('vif locate source','x'),result]).skip,'skipped (context)')
})

test('watch recognises only static read-only HTTP curl invocations',()=>{
  for(const read of [shell('curl -fsSL https://example.test/docs','a'),
    item(command(['/bin/sh','-lc','curl -s "https://example.test/path?a=2&b=4"'],'b')),
    nested('await tools.exec_command({cmd:"curl --max-time 3 https://example.test"})')]){
    const result=finish([context,user,read])
    assert.equal(result.skip,null)
    assert.equal(result.base.web_calls,1)
    assert.deepEqual(result.base.calls,[missing('curl','shell')])
  }
  for (const arg of ['-o save','-O','-K file','--config f','-d body','--upload-file f','-X DELETE',
    '--user secret','>output','; rm a','--header A:B','--cookie-jar f','--output-dir f','$(echo x)']){
    const read=shell('curl https://example.test '+arg,'bad')
    assert.equal(finish([context,user,shell('ls','ok'),read]).skip,'skipped (write)')
  }
})

test('mirrored built-in web searches set the web marker even without shell commands',()=>{
  const web=[row('response_item',{type:'web_search_call',id:'a',query:'private'}),
    item({type:'WebSearch',id:'b',status:'completed'}),event('web_search_end',{call_id:'c'})]
  const stock=finish([context,user,...web])
  assert.equal(stock.base.shell_calls,0)
  assert.equal(stock.base.web_calls,1)
  assert.deepEqual(stock.base.calls,[{kind:'other',op:'web_search',ok:true,ms:null,bytes:null}])
  const mixed=finish([context,user,code,...web])
  assert.equal(mixed.vif.vif_calls,1)
  assert.equal(mixed.vif.web_calls,1)
  assert.equal(answerMatch(stock.base,mixed.vif),null)
})

test('watch reports omitted calls without capping counts',()=>{
  const many=Array.from({length:70},(_,i)=>shell('vif locate code','id'+i))
  const result=finish([context,user,...many])
  assert.equal(result.vif.vif_calls,70)
  assert.equal(result.vif.calls.length,64)
  assert.equal(result.vif.calls_omitted,6)
})

test('tool-only skips carry an explanation, but monitor replays never trigger another replay',()=>{
  for(const [action,skip] of [
    [item({type:'FileChange'}),'skipped (write)'],
    [raw('mcp__codex_app__send_message_to_thread',{call_id:'m'}),'skipped (write)'],
    [mcp('unknown',{server:'other'}),'skipped (other tool)'],
    [item({type:'ImageView'}),'skipped (image)'],
    [shell('pkill -f monitor && node run.mjs','restart'),'skipped (write)'],
    [shell('git add .','edit'),'skipped (write)']
  ]){
    const result=finish([context,user,action])
    assert.equal(result.skip,skip)
    assert.ok(result.reason)
  }
  assert.deepEqual(parse([row('session_meta',{originator:'vif_eval'}),start('own'),context,user,
    shell('cat README.md','id'),usage('a',42,12),end]),[])
})

test('failed flags and help calls get useful safe labels without accepting a write',()=>{
  const cmd="vif agg private.log --unknown private"
  assert.deepEqual(commandCall({command:cmd,exitCode:1}),{kind:'vif',op:'agg',ok:false,ms:null,bytes:null})
  assert.equal(commandCall({command:"/bin/zsh -lc 'vif --help'"}).op,'help')
  assert.equal(finish([context,user,shell(cmd,'c'),code]).skip,'skipped (write)')
})

test('ledger call summaries cover historical tools and bound untrusted fields',()=>{
  const calls=safeCalls([
    {tool:'shell',cli:'agg',bytes:19,ms:1,ok:true,flags:['private']},
    {tool:'code_query',op:'trace',ok:false},
    {tool:'web_query',op:'private'},
    {tool:'curl',bytes:0}, {tool:'shell',curl:true},
    {kind:'shell',op:'private',ms:Infinity,bytes:-1,ok:'yes'},
    {kind:'private',op:'cat',ms:'slow',bytes:0.5,ok:1}
  ])
  assert.deepEqual(calls,[{kind:'vif',op:'agg',bytes:19,ms:1,ok:true},
    {...missing('trace'),ok:false},missing('web_query'),{...missing('curl','shell'),bytes:0},
    missing('curl','shell'),{kind:'shell',ms:null,bytes:null,ok:null},{kind:'other',ms:null,bytes:null,ok:null}])
  assert.deepEqual(safeCalls(calls),calls)
  assert.deepEqual(safeCalls({}),[])
  assert.equal(safeCalls(Array(1000).fill(calls[0])).length,64)
})
