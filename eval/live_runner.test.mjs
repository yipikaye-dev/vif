import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { runArm } from './live_runner.mjs'
import { answerMatch } from './live_calls.mjs'
import { binary } from '../tests/mcp.mjs'

// A local fixture stands in for the Codex executable. No account or network.
async function mockServer() {
  const { default: assert } = await import('node:assert/strict')
  const { createInterface } = await import('node:readline')
  const { appendFileSync, readFileSync, writeFileSync, existsSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const { HOME, CODEX_HOME } = process.env
  assert.equal(process.cwd(), HOME)
  assert.equal(CODEX_HOME, HOME + '/config')
  assert.equal(process.env.OPENAI_API_KEY, undefined)
  assert.equal(process.env.OPENROUTER_API_KEY, undefined)
  assert.equal(process.env.VIF_LOG, undefined)
  assert.deepEqual(process.argv.slice(2), ['app-server', '--stdio', '--strict-config'])
  const cfg = readFileSync(CODEX_HOME + '/config.toml', 'utf8')
  const vif = cfg.includes('[mcp_servers.vif]')
  const cli = process.env.PATH.split(':').some(dir => existsSync(dir + '/vif'))
  assert.equal(process.env.VIF_ROUTE_BYPASS, vif || cli ? undefined : '1')
  assert.equal(cfg.includes('VIF_ROUTE_BYPASS="1"'), !vif && !cli)
  assert(cfg.includes('PATH=' + JSON.stringify(process.env.PATH)))
  assert(!(cli && vif))
  assert.equal(cfg.includes('[mcp_servers.'), vif)
  assert.doesNotMatch(cfg, /--allow-exec|model_providers|openrouter/)
  const offline = process.env.VIF_FIXTURE_PORT === '0'
  assert.equal((cfg.match(/VIF_FIXTURE_PORT="0"/g) || []).length, offline ? (vif ? 2 : 1) : 0)
  for (const flag of ['hooks=false', 'plugins=false', 'apps=false', 'multi_agent=false', 'trust_level="untrusted"',
    'allow_login_shell=false', 'project_doc_max_bytes=0', 'web_search="disabled"', 'enabled=false',
    'model_reasoning_effort="ultra"', JSON.stringify(HOME) + '="deny"']) assert(cfg.includes(flag))
  const send = event => console.log(JSON.stringify(event))
  let model
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    const reply = result => send({ id, result })
    if (method === 'initialize') {
      assert.equal(params.clientInfo.name, 'vif_eval')
      reply({})
    }
    if (method === 'thread/start') {
      model = params.model
      appendFileSync(process.argv[1]+'.trace','thread '+model+'\n')
      if (['local','offline'].includes(model)) assert(offline)
      assert.equal(params.ephemeral, true)
      assert.equal(params.modelProvider, 'openai')
      assert.equal(params.approvalPolicy, 'never')
      assert.equal(params.permissions, 'fixture')
      assert.equal(params.allowProviderModelFallback, false)
      assert(cfg.includes(JSON.stringify(params.cwd) + '="read"'))
      if (vif) assert(cfg.includes(JSON.stringify(['mcp', '--root', params.cwd])))
      if (!vif && !cli) assert.doesNotMatch(params.developerInstructions, /vif/i)
      if (cli) {
        assert.match(params.developerInstructions, /vif locate.*vif agg.*vif web/)
        const result = JSON.parse(execFileSync('vif', ['locate','tinyFixture','--json'], {cwd:params.cwd}))
        assert.equal(result.results[0].path,'test.cpp')
      }
      writeFileSync(params.cwd + '/mock-home', HOME)
      if (model === 'wait') continue
      if (model === 'unavailable') {
        send({id,error:{code:-32602,message:'model_not_found private diagnostics'}})
        continue
      }
      reply({
        cwd: params.cwd, approvalPolicy: 'never', activePermissionProfile: { id: 'fixture' },
        sandbox: { type: model === 'unsafe' ? 'workspaceWrite' : 'readOnly', networkAccess: model === 'network' },
        model, modelProvider: 'openai', reasoningEffort: model === 'fallback' ? 'low' : 'ultra',
        thread: { id: 'test', model:model === 'changed' ? 'private-label' : model,
          modelProvider:model === 'redirected' ? 'other' : 'openai' }
      })
    }
    if (method === 'mcpServerStatus/list') {
      const tools = { code_query: {}, web_query: {} }
      if (model === 'extra') tools.run_check = {}
      reply({ data: vif || model === 'extra' ? [{ name: 'vif', tools }] : [] })
    }
    if (method === 'turn/start') {
      appendFileSync(process.argv[1]+'.trace','turn '+model+'\n')
      assert.deepEqual(params.input, [{ type: 'text', text: 'exact  private\nquery' }])
      assert.equal(params.effort, 'ultra')
      const emit = (method, params) => send({ method, params })
      const item = item => emit('item/completed', { item })
      const usage = n => emit('thread/tokenUsage/updated', { tokenUsage: { total: {
        inputTokens: 50 * n, cachedInputTokens: 15 * n, totalTokens: 60 * n, outputTokens: 10 * n
      } } })
      if (['rejected','generated','called','partial','ordinary'].includes(model)) {
        item({type:'userMessage'})
        if (model === 'generated') item({type:'agentMessage',text:'private answer'})
        if (model === 'called') emit('item/started',{item:{type:'commandExecution'}})
        if (model === 'partial') emit('item/agentMessage/delta',{delta:'private'})
        const message = model==='ordinary' ? 'temporary error' : 'The requested model is not supported on this account.'
        emit('turn/completed',{turn:{status:'failed',error:{message}}})
        continue
      }
      usage(1)
      if (model === 'late') {
        emit('turn/completed',{turn:{status:'failed',error:{message:'model_not_found private diagnostics'}}})
        continue
      }
      item({ type: 'commandExecution', command: 'private failure', exitCode: 1, durationMs:3, aggregatedOutput:'€' })
      if (vif) item({ type: 'mcpToolCall', server: 'vif', tool: 'web_query', status: 'failed' })
      if (cli) {
        item({type:'commandExecution',command:'vif web https://private.invalid',exitCode:1})
        item({type:'commandExecution',command:'/bin/zsh -lc \'vif locate "tinyFixture"\'',exitCode:0})
        if (model === 'web') item({type:'commandExecution',command:['vif','web_query','{"urls":["https://example.org"]}'],exitCode:0})
      } else item(vif ? { type: 'mcpToolCall', server: 'vif', tool: model === 'local' ? 'code_query' : 'web_query', status: 'completed' }
        : { type: 'commandExecution', command: model==='leak' ? './build/vif agg logs' : 'private', exitCode: 0 })
      if (model === 'search') item({type:'webSearch',status:'completed',query:'private',durationMs:4})
      usage(2)
      usage(2)
      item({ type: 'agentMessage', text: 'private answer' })
      emit('turn/completed', { turn: { status: 'completed' } })
    }
  }
}

function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'ab-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'example repo'), auth = join(dir, 'auth.json'), codex = join(dir, 'codex')
  mkdirSync(cwd)
  writeFileSync(auth, '{}')
  writeFileSync(codex, '#!/usr/bin/env node\n(' + mockServer.toString() + ')()\n', { mode: 0o700 })
  return { codex, binary: join(dir, 'vif'), cwd, auth, model: 'example', effort: 'ultra',
    prompt: 'exact  private\nquery', timeout: 4 }
}

test('isolated live arms send the exact turn and return only metrics', async t => {
  const options = setup(t)
  const arms = []
  for (const arm of ['baseline', 'vif']) {
    const frames = []
    const result = await runArm({ ...options, arm, onProgress:frame=>frames.push(frame) })
    arms.push(result)
    const { wall_ms, calls, ...row } = result
    const count = Number(arm === 'vif')
    assert.deepEqual(row, { status: 'completed', llm_turns: 2, input_tokens: 100, cached_input_tokens: 30,
      uncached_input_tokens: 70, output_tokens:20, vif_calls: count, web_calls: count, shell_calls: 1 - count })
    assert.equal(calls.length, 2+count)
    assert.deepEqual(calls[0], {kind:'shell',bytes:3,ms:3,ok:false})
    assert.deepEqual(calls.at(-1), {kind:count?'vif':'shell',...(count?{op:'web_query'}:{}),bytes:null,ms:null,ok:true})
    assert.equal(frames[0].calls.length,1)
    assert.deepEqual(frames.at(-1),{calls})
    assert.doesNotMatch(JSON.stringify([result,frames]), /private|answer|€|example repo/)
    assert(wall_ms > 0)
    assert(!existsSync(readFileSync(join(options.cwd, 'mock-home'), 'utf8')))
  }
  assert.equal(answerMatch(...arms),true)
  assert.equal(answerMatch(...JSON.parse(JSON.stringify(arms))),null)
})

test('offline comparisons restrict both CLI and MCP and label stock web searches',async t=>{
  const opts = {...setup(t),offline:true,binary}
  writeFileSync(join(opts.cwd,'test.cpp'),'void tinyFixture() {}\n')
  for(const transport of ['cli','mcp']){
    const result = await runArm({...opts,transport,arm:'vif',model:'offline'})
    assert.equal(result.status,'completed')
  }
  const baseline = await runArm({...opts,arm:'baseline',model:'search'})
  assert.equal(baseline.web_calls,1)
  assert.deepEqual(baseline.calls.at(-1),{kind:'other',op:'web_search',ms:4,bytes:null,ok:true})
})

test('one-shot --mode cli runs the local vif binary with an isolated PATH and zero MCP servers', t => {
  const {codex, cwd, prompt, effort} = setup(t)
  const home = dirname(codex)
  writeFileSync(join(cwd,'test.cpp'),'void tinyFixture() {}\n')
  // Even an installed vif in the parent PATH must not appear in the baseline.
  writeFileSync(join(home,'vif'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const cli = fileURLToPath(new URL('./live_ab.mjs', import.meta.url))
  const child = spawnSync(process.execPath,[cli,'--prompt',prompt,'--cwd',cwd,'--effort',effort,
    '--model','local','--mode','cli'],{env:{HOME:home,CODEX_HOME:home,PATH:home,VIF_BIN:binary,
      VIF_LOG:join(home,'private.log')},encoding:'utf8',timeout:10000})
  assert.equal(child.status,0,child.stderr)
  assert.match(child.stdout,/CLI .*done/)
  assert.equal(existsSync(join(home,'private.log')),false)
  const saved = readFileSync(join(home,'ab.jsonl'),'utf8')
  assert.equal(JSON.parse(saved).preview,'exact private query')
  assert.doesNotMatch(saved,/private answer|tinyFixture|test\.cpp/)
  assert(!saved.includes(cwd))
  const row = JSON.parse(saved)
  assert.equal(row.cwd_name,'example repo')
  assert.equal(row.answer_match,true)
  assert.equal(row.transport,'cli')
  assert.equal(row.vif.vif_calls,1)
  assert.equal(row.vif.web_calls,0)
  assert.equal(row.base.vif_calls,0)
  assert.equal(row.status,'done')
})

test('recognize successful CLI web retrieval and unexpected vif use by a baseline', async t => {
  const opts = {...setup(t), binary, transport:'cli'}
  writeFileSync(join(opts.cwd,'test.cpp'),'void tinyFixture() {}\n')
  const web = await runArm({...opts, arm:'vif', model:'web'})
  assert.equal(web.vif_calls,2)
  assert.equal(web.web_calls,1)
  const leak = await runArm({...opts, arm:'baseline',model:'leak'})
  assert.equal(leak.vif_calls,1)
  const extra = await runArm({...opts, arm:'vif',model:'extra'})
  assert.equal(extra.status,'sandbox_mismatch')
})

test('reject writable, networked, extra MCP or mismatched effort before turn/start', async t => {
  const options = setup(t)
  for (const [arm, model] of [['baseline', 'unsafe'], ['vif', 'network'], ['baseline', 'extra'], ['vif', 'extra'], ['vif', 'fallback']]) {
    const row = await runArm({ ...options, arm, model })
    assert.equal(row.status, model === 'fallback' ? 'model_mismatch' : 'sandbox_mismatch')
    assert.equal(row.llm_turns, null)
  }
  assert.equal((await runArm({ ...options, arm: 'vif', cwd: join(options.cwd, '..') })).status, 'unsafe_cwd')
})

test('watched provider-prefixed model IDs are exact labels on the isolated OpenAI provider', async t=>{
  const options = {...setup(t),arm:'baseline',watch:true,offline:true,model:'provider/example-model'}
  const exact = await runArm({...options,provider:'openai',fallbackModel:'gpt-6-astra'})
  assert.equal(exact.status,'completed')
  assert.equal(exact.model,options.model)
  assert.equal(exact.fallback_reason,undefined)
  const external = await runArm({...options,provider:'openrouter'})
  assert.deepEqual(external,{status:'model_mismatch',reason:'provider_unsupported'})
  assert.deepEqual(await runArm({...options,model:'bad\nlabel',fallbackModel:'gpt-6-astra'}),
    {status:'model_mismatch',reason:'unsupported_label'})
  const progress = []
  const result = await runArm({...options,provider:'openrouter',fallbackModel:'gpt-6-astra',
    onProgress:frame=>progress.push(frame)})
  assert.equal(result.status,'completed')
  assert.equal(result.fallback_reason,'provider_unsupported')
  assert.equal(result.model,'gpt-6-astra')
  assert.deepEqual(progress[0],{model:'gpt-6-astra',fallback_reason:'provider_unsupported'})
  assert.equal(answerMatch(exact,result),true)
  assert.equal(readFileSync(options.codex+'.trace','utf8'),
    'thread provider/example-model\nturn provider/example-model\nthread gpt-6-astra\nturn gpt-6-astra\n')
})

test('explicit watch fallback retries only a rejected model preflight and preserves verified labels', async t=>{
  const options = {...setup(t),arm:'baseline',watch:true,offline:true}
  for (const [model,reason] of [['unavailable','model_unavailable'],['changed','model_mismatch']]) {
    const rejected = await runArm({...options,model})
    assert.equal(rejected.status,'model_mismatch')
    assert.equal(rejected.reason,reason)
    assert.equal(rejected.model,undefined)
    assert.doesNotMatch(JSON.stringify(rejected),/private/)
    const fallback = await runArm({...options,model,fallbackModel:'gpt-6.3-astra'})
    assert.equal(fallback.status,'completed')
    assert.equal(fallback.model,'gpt-6.3-astra')
    assert.equal(fallback.fallback_reason,reason)
  }
  const turns = readFileSync(options.codex+'.trace','utf8').split('\n').filter(s=>s.startsWith('turn '))
  assert.deepEqual(turns,['turn gpt-6.3-astra','turn gpt-6.3-astra'])
})

test('a model rejection at turn/start can switch once before any work', async t=>{
  const opts = {...setup(t),arm:'baseline',watch:true,offline:true,model:'rejected'}
  const result = await runArm({...opts,fallbackModel:'gpt-6-astra'})
  assert.equal(result.status,'completed')
  assert.equal(result.model,'gpt-6-astra')
  assert.equal(result.fallback_reason,'model_unavailable')
  const failed = await runArm({...opts,fallbackModel:'unavailable'})
  assert.equal(failed.status,'model_mismatch')
  assert.equal(failed.reason,'model_unavailable')
  assert.equal(failed.fallback_reason,'model_unavailable')
  assert.equal(readFileSync(opts.codex+'.trace','utf8'),
    'thread rejected\nturn rejected\nthread gpt-6-astra\nturn gpt-6-astra\nthread rejected\nturn rejected\nthread unavailable\n')
})

test('no fallback after work, unrelated errors, provider, sandbox or effort mismatch, or on one-shots', async t=>{
  const opts = {...setup(t),arm:'baseline',watch:true,offline:true,fallbackModel:'gpt-6-astra'}
  for (const [model,status,reason] of [['fallback','model_mismatch','effort_mismatch'],
    ['redirected','model_mismatch','provider_unsupported'],['unsafe','sandbox_mismatch',undefined],
    ['ordinary','turn_failed',undefined],['late','turn_failed','model_unavailable'],
    ['called','turn_failed','model_unavailable'],['generated','turn_failed','model_unavailable'],
    ['partial','turn_failed','model_unavailable']]) {
    const row = await runArm({...opts,model})
    assert.equal(row.status,status)
    assert.equal(row.reason,reason)
    assert.equal(row.fallback_reason,undefined)
    assert.doesNotMatch(JSON.stringify(row),/private/)
  }
  assert.equal((await runArm({...opts,watch:false,model:'unavailable'})).status,'rpc_failed')
  const trace = readFileSync(opts.codex+'.trace','utf8')
  assert.doesNotMatch(trace,/gpt-6-astra/)
  assert.deepEqual(trace.split('\n').filter(s=>s.startsWith('turn ')),
    ['turn ordinary','turn late','turn called','turn generated','turn partial'])
})

test('timeouts and cancellation terminate an unresponsive app-server', async t => {
  const options = { ...setup(t), arm: 'baseline', model: 'wait' }
  assert.equal((await runArm({ ...options, timeout: 0.1 })).status, 'timeout')
  const abort = new AbortController()
  const pending = runArm({ ...options, signal: abort.signal })
  setTimeout(() => abort.abort(), 80)
  assert.equal((await pending).status, 'cancelled')
  assert.equal((await runArm({ ...options, signal: abort.signal })).status, 'cancelled')
})

test('one-shot CLI pipes stay plain by default and forced color adds SGR only', t => {
  const {codex, cwd, prompt, effort} = setup(t)
  const home = dirname(codex)
  const cli = fileURLToPath(new URL('./live_ab.mjs', import.meta.url))
  for (const flags of [[],['--no-color'],['--color']]) {
    const child = spawnSync(process.execPath, [cli,'--prompt',prompt,'--cwd',cwd,'--effort',effort,'--model','local',...flags],{
      env:{HOME:home,CODEX_HOME:home,PATH:home,VIF_BIN:codex,NO_COLOR:'1'},encoding:'utf8',timeout:10000
    })
    assert.equal(child.status,0,child.stderr)
    assert.match(child.stdout,/Standard Codex vs Vif/)
    assert.doesNotMatch(child.stdout.replace(/\x1b\[\d+m/g,''),/\x1b/)
    assert.equal(child.stdout.includes('\x1b[1m'),flags.includes('--color'))
  }
})

test('watch CLI replays both stock and vif observations offline and exits on Ctrl-C', async t => {
  const {codex, cwd, prompt, effort} = setup(t)
  const model = 'offline'
  writeFileSync(join(cwd,'test.cpp'),'void tinyFixture() {}\n')
  const home = dirname(codex)
  const dir = join(home, 'sessions')
  mkdirSync(dir)
  const cli = fileURLToPath(new URL('./live_ab.mjs', import.meta.url))
  // This PATH contains only our fake Codex. Never access a user's account.
  const proc = spawn(process.execPath, [cli, '--watch'], {env:{HOME:home, CODEX_HOME:home, PATH:home,VIF_BIN:binary}})
  const timer = setTimeout(() => proc.kill('SIGKILL'), 12000)
  t.after(() => clearTimeout(timer))
  const exited = once(proc,'exit')
  let output = '', ready = false, stopped = false
  proc.stdout.on('data', chunk => {
    output += chunk
    if (!ready && output.includes('Watching Codex')) {
      ready = true
      const event = (type, data = {}) => ({type:'event_msg',payload:{type,...data}})
      const rows = [event('task_started', {turn_id:'original'}),
        {type:'turn_context', payload:{cwd,model,effort}},
        event('user_message', {message:prompt}),
        event('item_completed', {item:{type:'McpToolCall',server:'vif',tool:'code_query'}}),
        event('token_count', {info:{total_token_usage:{input_tokens:90,cached_input_tokens:20}}}),
        event('task_complete', {duration_ms:1200,last_agent_message:'private answer'}),
        event('task_started', {turn_id:'stock'}),
        {type:'turn_context', payload:{cwd,model,effort}},
        event('user_message', {message:prompt}),
        event('item_completed', {item:{type:'commandExecution',command:'rg private',exitCode:0}}),
        event('token_count', {info:{total_token_usage:{input_tokens:190,cached_input_tokens:40}}}),
        event('task_complete', {duration_ms:2100,last_agent_message:'different private answer'})]
      writeFileSync(join(dir,'rollout.jsonl'),rows.map(r => JSON.stringify({...r,timestamp:new Date()})).join('\n')+'\n')
    }
    if (!stopped && output.includes('2 paired prompts')) {
      stopped = true
      proc.kill('SIGINT')
    }
  })
  assert.deepEqual(await exited,[0,null],output)
  assert.doesNotMatch(output,/\x1b/)
  assert.match(output,/Live \d\d:\d\d:\d\d/)
  assert.match(output,/pending/)
  assert.match(output,/replaying/)
  assert.match(output,/done/)
  assert.ok(output.includes('exact private query'))
  assert.doesNotMatch(output,/private answer|rg private/)
  const saved=readFileSync(join(home,'.local/state/vif/ab.jsonl'),'utf8')
  assert.doesNotMatch(saved,/private answer|rg private|tinyFixture/)
  assert(!saved.includes(cwd))
  const [row,stock] = saved.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(row.cwd_name,'example repo')
  assert.equal(row.observed,'vif')
  assert.equal(row.answer_match,true)
  assert.equal(row.base.vif_calls,0)
  assert.equal(row.base.shell_calls,1)
  assert.equal(row.vif.wall_ms,1200)
  assert.equal(row.status,'done')
  assert.equal(stock.observed,'base')
  assert.equal(stock.base.wall_ms,2100)
  assert.equal(stock.base.calls[0].op,'rg')
  assert.equal(stock.vif.vif_calls,1)
  assert.equal(stock.answer_match,false)
  assert.equal(stock.status,'done')
})
