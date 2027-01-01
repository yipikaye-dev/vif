import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'vif-telemetry-'))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  const root = join(cwd, 'project')
  mkdirSync(root)
  writeFileSync(join(root, 'private-name.cpp'), 'int privateContent() { return 42; }\n' + '// 🌍\n'.repeat(1000))
  const env = {HOME: cwd, PATH: '/usr/bin:/bin', VIF_FIXTURE_PORT: '0'}
  function run(args, input = '', extra = {}) {
    return execFileSync(binary, args, {cwd, env: {...env, ...extra}, input, encoding: 'utf8',
      timeout: cliTimeout(5000), stdio: ['pipe', 'pipe', 'pipe']})
  }
  function mcp(requests, flags = [], extra = {}) {
    const input = requests.map((request, i) => JSON.stringify({jsonrpc: '2.0', id: 'private-id-' + i, ...request}))
    const output = run(['mcp', '--root', root, ...flags], input.join('\n') + '\n', extra)
    const replies = output.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, requests.length)
    replies.forEach((reply, i) => assert.equal(reply.id, 'private-id-' + i))
    return replies
  }
  return {cwd, root, env, run, mcp, log: join(cwd, 'events.jsonl')}
}

const tool = (args, name = 'code_query') => ({method: 'tools/call', params: {name, arguments: args}})
const read = tool({op: 'read', ranges: [{path: 'private-name.cpp'}], max_bytes: 512})
const locate = tool({op: 'locate', query: 'privateContent'})
const text = reply => reply.result.content[0].text

function records(path) {
  const raw = readFileSync(path, 'utf8')
  assert(raw.endsWith('\n'))
  assert.doesNotMatch(raw, /private|https?:|\/\/|\.cpp|\.mjs|🌍/i)
  const rows = raw.trimEnd().split('\n').map(line => JSON.parse(line))
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['cache_hit','elapsed_us','error_kind','input_bytes',
      'ok','op','output_bytes','tool','truncated','ts_ms'])
    for (const key of ['ts_ms','elapsed_us','input_bytes','output_bytes'])
      assert(Number.isSafeInteger(row[key]) && row[key] >= 0, key)
    assert(Math.abs(row.ts_ms - Date.now()) < 60000)
    for (const key of ['ok','truncated','cache_hit']) assert.equal(typeof row[key], 'boolean')
    if (row.ok) assert.equal(row.error_kind, null)
    else assert.match(row.error_kind, /^[a-z0-9_-]+$/i)
  }
  return rows
}

test('telemetry is opt-in, records calls only and never changes MCP output', t => {
  const {cwd, root, mcp} = fixture(t)
  const requests = [
    {method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'private', version: '1'}}},
    {method: 'tools/list'}, {method: 'ping'}, read,
    tool({op: 'search', pattern: 'privateContent', limit: 1})
  ]
  const baseline = mcp(requests)
  // Rosetta creates ~/.cache/rosetta even for --version under linux/amd64.
  assert.equal(existsSync(join(cwd, '.local/state/vif/usage.jsonl')), false)
  assert.deepEqual(readdirSync(cwd).filter(name => name !== '.cache'), ['project'])
  assert.deepEqual(readdirSync(root), ['private-name.cpp'])
  const relative = 'nested/logs/events.jsonl'
  const path = join(cwd, relative)
  const logged = mcp(requests, ['--log', relative], {VIF_LOG: join(cwd, 'unused')})
  assert.equal(existsSync(join(cwd, 'unused')), false)
  assert.deepEqual(logged, baseline)
  assert.equal(existsSync(join(root, relative)), false)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const rows = records(path)
  assert.deepEqual(rows.map(r => [r.tool,r.op,r.ok]), [['code_query','read',true],['code_query','search',true]])
  assert.equal(rows[0].truncated, true)
  assert.equal(rows[1].truncated, false)
  for (const [i, row] of rows.entries()) {
    assert(row.input_bytes > 0)
    assert.equal(row.output_bytes, Buffer.byteLength(text(logged[i+3])))
  }
})

test('CLI --log overrides VIF_LOG and shares MCP metadata for shortcuts, JSON and stdin', t => {
  const {cwd, root, run, log, mcp} = fixture(t)
  // Cold byte-accounting parity. Warm CLI cache events have dedicated daemon tests.
  const env = {VIF_LOG:log,VIF_NO_DAEMON:'1'}
  const unused = join(cwd, 'unused')
  const json = JSON.stringify(read.params.arguments)
  const reference = run(['code_query','--root',root,json])
  const goal = ['locate','privateContent','--root',root,'--json']
  const original = run(goal,'',{VIF_NO_DAEMON:'1'})
  assert.equal(existsSync(log), false)
  assert.equal(existsSync(join(cwd,'.local/state/vif/usage.jsonl')), false)
  const outputs = [
    run([...goal,'--log','events.jsonl'], '', {VIF_LOG:unused,VIF_NO_DAEMON:'1'}),
    run(['agg','--log='+log,'--root',root,'private-name.cpp','--mode','count','--json'], '', {VIF_LOG:unused}),
    run(['code_query','--root',root,'--log',log], json, {VIF_LOG:unused}),
    run(['code_query','--root',root,json], '', env),
    run(['code_query','--root',root,json,'--log',log], '', {VIF_LOG:unused})
  ]
  assert.equal(outputs[0],original)
  assert.equal(outputs[2],reference)
  assert.equal(outputs[3],reference)
  assert.equal(outputs[4],reference)
  assert.equal(existsSync(unused), false)
  const reply = mcp([read], [], env)[0]
  assert.equal(statSync(log).mode & 0o777, 0o600)
  const rows = records(log)
  assert.deepEqual(rows.map(r=>r.op), ['locate','aggregate','read','read','read','read'])
  for (const [i,r] of rows.entries()) {
    assert.equal(r.tool,'code_query')
    assert.equal(r.ok,true)
    assert.equal(r.cache_hit,false)
    assert.equal(r.input_bytes,statSync(join(root,'private-name.cpp')).size)
    const output = i<outputs.length ? outputs[i].trimEnd() : text(reply)
    assert.equal(r.truncated,JSON.parse(output).truncated)
    assert.equal(r.output_bytes,Buffer.byteLength(output))
  }
  assert.match(run(['stats',log]), /code_query:read\s+4/)
})

test('CLI handles failed calls without logging error text, paths, query strings or URL arguments', t => {
  const {root, run, log} = fixture(t)
  const env = {VIF_LOG:log}
  const url = 'file:///private-file?token=private'
  const web = run(['web',url,'--json'], '', env)
  const raw = run(['web_query','--log',log], JSON.stringify({urls:[url]}))
  assert.equal(raw,web)
  for (const [args,stdin] of [
    [['code_query','--root',root], '{"op":"private'],
    [['code_query',JSON.stringify({op:'private-op'})]],
    [['locate','privateQuery','--depth','privateDepth']],
    [['agg','private-missing.log','--root',root]]
  ]) assert.throws(()=>run(args,stdin,env), error=>error.status===1 && !error.stdout)
  const rows = records(log)
  assert.deepEqual(rows.map(r=>r.op),['fetch','fetch','unknown','unknown','locate','aggregate'])
  for (const [i,r] of rows.entries()) {
    assert.equal(r.tool,i<2?'web_query':'code_query')
    assert.equal(r.ok,false)
    assert.equal(r.output_bytes,i<2?Buffer.byteLength(web.trimEnd()):0)
  }
  assert.equal(rows[2].error_kind,'invalid_args')
  assert.equal(rows[4].error_kind,'invalid_args')
})

test('CLI never writes to a symlink or consumes a literal --log after --', t => {
  const {cwd, root, run, log} = fixture(t)
  const path = join(cwd, 'private-preserve')
  writeFileSync(path,'unchanged')
  symlinkSync(path,log)
  const query = ['locate','--root',root,'privateContent']
  assert.equal(run([...query,'--log',log]),run(query))
  assert.equal(readFileSync(path,'utf8'),'unchanged')
  assert.doesNotThrow(()=>run(['locate','--root',root,'--','--log']))
  assert.throws(()=>run([...query,'--log']),/Expected --log PATH/)
  assert.throws(()=>run([...query,'--log','one','--log','two']),/Duplicate option/)
})

test('VIF_LOG appends, counts index reuse and sanitizes failed calls', t => {
  const {mcp, log} = fixture(t)
  const env = {VIF_LOG: log}
  const first = mcp([locate, locate], [], env)
  assert(JSON.parse(text(first[1])).reused > 0)
  const replies = mcp([
    tool({op: 'private-custom-op'}),
    tool({op: 'read'}, 'private-custom-tool'),
    tool({urls: ['file:///private-secret']}, 'web_query'),
    tool({argv: ['node','--test','private-command.mjs']}, 'run_check'),
    {method: 'ping'}
  ], ['--allow-exec', '--check-argv', JSON.stringify(['node','--test','tests/checkout.test.mjs'])], env)
  assert.equal(replies[0].result.isError, true)
  assert.equal(replies[1].error.code, -32602)
  assert.equal(replies[3].result.isError, true)
  assert.deepEqual(replies[4].result, {})
  const rows = records(log)
  assert.deepEqual(rows.map(r => [r.tool,r.op]), [
    ['code_query','locate'], ['code_query','locate'], ['code_query','unknown'],
    ['unknown','unknown'], ['web_query','fetch'], ['run_check','check']
  ])
  assert.equal(rows[0].cache_hit, false)
  assert.equal(rows[1].cache_hit, true)
  assert(rows[0].input_bytes > 0)
  assert.equal(rows[1].input_bytes, 0)
  for (const i of [2,3,5]) assert.equal(rows[i].ok, false)
})

test('one event covers a mixed batch, including mmap and inline byte counts', t => {
  const {root, mcp, log} = fixture(t)
  const inline = 'private-token=🌍\n'
  const [reply] = mcp([tool({op:'batch', queries:[
    {op:'aggregate', mode:'count', text:inline},
    {op:'aggregate', mode:'count', paths:['private-name.cpp']},
    {op:'private-custom-op'}
  ]})], ['--log', log])
  const rows = records(log)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].op, 'batch')
  assert.equal(rows[0].input_bytes, statSync(join(root, 'private-name.cpp')).size + Buffer.byteLength(inline))
  assert.equal(rows[0].output_bytes, Buffer.byteLength(text(reply)))
  assert.equal(rows[0].ok, false)
  assert.equal(rows[0].error_kind, 'subquery')
})

test('a symlink or invalid log parent never prevents a tool response', t => {
  const {mcp, cwd, log} = fixture(t)
  const target = join(cwd, 'preserve')
  writeFileSync(target, 'untouched', {mode: 0o644})
  const mode = statSync(target).mode
  symlinkSync(target, log)
  for (const path of [log, join(target, 'events.jsonl')]) {
    const [reply] = mcp([read], ['--log', path])
    assert.match(text(reply), /privateContent/)
    assert.equal(readFileSync(target, 'utf8'), 'untouched')
    assert.equal(statSync(target).mode, mode)
  }
})

function event(index, op = 'read') {
  return JSON.stringify({
    ts_ms: Date.UTC(2026,0,1,12,0,index), tool: 'code_query', op,
    elapsed_us: index < 16 ? 2000 : index < 20 ? 9000 : 30000,
    input_bytes: 100, output_bytes: 20, truncated: index < 2,
    cache_hit: index >= 2 && index < 5, ok: index !== 5, error_kind: index === 5 ? 'invalid' : null
  }) + '\n'
}

test('stats computes totals over the full log while limiting recent rows', t => {
  const {run, log} = fixture(t)
  writeFileSync(log, Array.from({length: 21}, (_, i) => event(i, i === 20 ? 'search' : 'read')).join(''))
  const out = run(['stats', log, '--recent', '2'])
  assert.match(out, /21 calls/i)
  assert.match(out, /median\s+2(?:\.0+)?\s*ms/i)
  assert.match(out, /p95\s+9(?:\.0+)?\s*ms/i)
  assert.match(out, /2,?100\D+420/)
  assert.match(out, /5(?:\.0+)?[x×]\s+compression/i)
  assert.match(out, /420\s+tokens saved/i)
  assert.match(out, /errors\s+1\b/i)
  assert.match(out, /truncated\s+2\b/i)
  assert.match(out, /cache hits\s+3\b/i)
  assert.match(out, /code_query:read\D+20\b/)
  assert.match(out, /recent\s+2\b/i)
  assert.match(out, /12:00:20.*code_query:search/)
  assert.match(out, /12:00:19.*code_query:read/)
  assert.doesNotMatch(out, /12:00:18/)
  assert.match(run(['stats'], '', {VIF_LOG: log}), /21 calls/i)
})

test('stats isolates proxy overhead, local prefix reuse and savings from ordinary tools', t => {
  const {run,log}=fixture(t)
  const proxy={kind:'proxy',tool:'proxy',op:'compress',ts_ms:0,elapsed_us:180,
    cache_hit:true,cache_hits:2,replaced:3,tool_outputs:4,input_bytes:9000,output_bytes:1000,
    ok:true,truncated:true,prompt:'hidden'}
  const record=r=>JSON.stringify(r)+'\n'
  writeFileSync(log,event(6)+record(proxy)+record({...proxy,cache_hits:9})+
    record({...proxy,tool_outputs:'hidden'})+record({...proxy,elapsed_us:620})+
    record({...proxy,ok:false,elapsed_us:1500,output_bytes:0}))
  const out=run(['stats',log])
  assert.match(out,/Live Tool Usage.*1 call\b/)
  assert.match(out,/median 2\.000 ms/)
  assert.match(out,/Truncated 0.*Cache hits 0/)
  assert.match(out,/Proxy.*3 requests.*1 error/)
  assert.match(out,/Overhead.*median 0\.620 ms.*p95 1\.500 ms.*2\.300 ms total/)
  assert.match(out,/18000 → 2000.*16000 B saved.*~4000 tokens saved/)
  assert.match(out,/Local prefix hits 4\/8 outputs.*6 compressed/)
  assert.match(out,/proxy:compress.*REUSE/)
  assert.doesNotMatch(out,/hidden|CUT/)
  assert.match(out,/Recent 4 /)
  for (const width of [42,72,110,160]) {
    const frame=run(['stats',log,'--color'],'',{COLUMNS:String(width)})
    assert.ok(frame.replace(/\x1b\[[0-9;]*m/g,'').split('\n').every(s=>[...s].length<=width))
  }
  writeFileSync(log,record({...proxy,tool_outputs:undefined}))
  const legacy=run(['stats',log,'--recent','0'])
  assert.match(legacy,/Local prefix hits 2\/3 compressed outputs/)
  assert.doesNotMatch(legacy,/Tool Usage|Live Tool|Truncated|Recent/)
})

test('stats defaults to HOME, ignores bad lines and never prints arbitrary labels', t => {
  const {cwd, run, log} = fixture(t)
  const dir = join(cwd, '.local/state/vif')
  mkdirSync(dir, {recursive:true})
  writeFileSync(join(dir, 'usage.jsonl'), 'bad json\n' + 'x'.repeat(2048) + '\n' + event(0, 'private\u001b[2J') + event(1))
  const result = run(['stats'])
  assert.match(result, /2 calls/)
  assert.match(result, /code_query:unknown/)
  assert.doesNotMatch(result, /private|\u001b/)
  writeFileSync(log, event(0))
  const single = run(['stats', '--recent', '0', log], '', {VIF_LOG: join(cwd, 'empty')})
  assert.match(single, /1 calls?/)
  assert.doesNotMatch(single, /recent/i)
  assert.throws(() => run(['stats', '--recent', '-1']), /Invalid --recent/)
})

test('stats defaults to plain pipes and explicit color flags override the environment in order', t => {
  const {run, log} = fixture(t)
  writeFileSync(log, event(6))
  const stats = (flags, env = {}) => run(['stats', log, ...flags], '', {TERM:'xterm-256color', ...env})
  const plain = stats([])
  assert.doesNotMatch(plain, /\x1b/)
  assert.equal(stats([], {NO_COLOR:'1'}), plain)
  assert.equal(stats(['--no-color']), plain)
  assert.equal(stats(['--color', '--no-color']), plain)
  const colored = stats(['--color'])
  assert.match(colored, /\x1b\[[0-9;]+m/)
  // A forced-color pipe gets styles only, never cursor or screen controls.
  assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ''), plain)
  assert.equal(stats(['--color'], {NO_COLOR:'1'}), colored)
  assert.equal(stats(['--no-color', '--color'], {NO_COLOR:'1'}), colored)
})

test('stats colors recent states by meaning and distinguishes operations from timestamps', t => {
  const {run, log} = fixture(t)
  writeFileSync(log, event(0) + event(2, 'locate') + event(5) + event(6))
  const lines = run(['stats', log, '--color']).split('\n')
  // Read active styles at the label, whether a color covers one word or a group.
  function styled(second, label, code) {
    const row = lines.find(line => line.includes('12:00:0' + second))
    assert.ok(row?.includes(label), 'Missing ' + label + ' at second ' + second)
    let dim = false, color
    for (const [, codes] of row.slice(0, row.indexOf(label)).matchAll(/\x1b\[([0-9;]*)m/g)) {
      for (const n of codes.split(';').map(Number)) {
        if (n === 0 || n === 22 || n === 2) dim = n === 2
        if (n === 0 || (n >= 30 && n <= 39)) color = n
      }
    }
    assert.ok(code === 2 ? dim : color === code, 'Unexpected style for ' + label + ' in ' + row)
  }
  styled(6, '12:00:06', 2)
  styled(2, 'code_query', 36)
  styled(6, 'OK', 32)
  styled(2, 'HIT', 32)
  styled(0, 'CUT', 33)
  styled(5, 'ERR', 31)
})

function pair(i, baseMs, vifMs, overrides = {}) {
  return {id: i.toString(16).padStart(32,'0'), ts_ms: Date.UTC(2026,0,1,15,0,i),
    mode:'watch', transport:'cli', preview:'private\x1b[2J', status:'done',
    base:{status:'completed', wall_ms:baseMs, llm_turns:5, input_tokens:12400,
      cached_input_tokens:7400, uncached_input_tokens:5000, vif_calls:0, shell_calls:2, web_calls:0},
    vif:{status:'completed', wall_ms:vifMs, llm_turns:2, input_tokens:8000,
      cached_input_tokens:2000, uncached_input_tokens:6000, vif_calls:1, web_calls:0}, ...overrides}
}
const jsonl = (...rows) => rows.map(row=>JSON.stringify(row)+'\n').join('')

test('stats reads real A/B ledger paths, allows either log to be absent and never initiates replay', t => {
  const {cwd, run, log} = fixture(t)
  const home = join(cwd,'.local/state/vif')
  const file = join(cwd,'ab.jsonl')
  const empty = run(['stats'])
  assert.match(empty,/Live Tool Usage.*0 calls/)
  assert.match(empty,/Live A\/B vs Stock Codex.*No completed pairs yet/)
  assert.match(empty,/node eval\/live_ab\.mjs --watch.*spend Codex tokens/)
  assert.doesNotMatch(empty,/NaN|Infinity|×/)
  assert(!existsSync(home))
  mkdirSync(home,{recursive:true})
  writeFileSync(join(home,'ab.jsonl'),jsonl(pair(1,2000,1000)))
  assert.match(run(['stats']),/2\.00×/)
  writeFileSync(log,event(1))
  assert.match(run(['stats',log]),/No completed pairs yet/)
  writeFileSync(file,jsonl(pair(2,1000,2000)))
  for (const result of [run(['stats',log]),run(['stats'],'',{VIF_LOG:log})]) {
    assert.match(result,/Live Tool Usage.*1 call\b/)
    assert.match(result,/0\.50×.*100\.0% more time/)
  }
  const override = join(cwd,'other.jsonl')
  writeFileSync(override,jsonl(pair(3,3000,1000)).trimEnd())
  const out = run(['stats',log],'',{VIF_AB_LOG:override,VIF_LOG:'unused'})
  assert.match(out,/3\.00×/)
  assert.doesNotMatch(out,/0\.50×/)
  symlinkSync(override,join(cwd,'link'))
  const blocked = run(['stats',log],'',{VIF_AB_LOG:'link'})
  assert.match(blocked,/1 call\b/)
  assert.match(blocked,/Cannot read A\/B log/)
  assert.doesNotMatch(blocked,/3\.00×/)
})

test('stats weighs cumulative wall time and uses only the latest complete pair for each ID', t => {
  const {cwd, run, log} = fixture(t)
  const first = pair(1,10000,5000), second = pair(2,2000,4000,{transport:'mcp'})
  const bad = [null, {status:'timeout'}, {input_tokens:0}, {input_tokens:123},
    {llm_turns:null}, {llm_turns:1.5}, {wall_ms:0}, {wall_ms:-10}, {vif_calls:0}, {web_calls:1}]
  const rows = [pair(1,1000,5000), second, first, first,
    pair(3,9000,5000), {id:pair(3).id,status:'cancelled'},
    ...['pending','skipped (write)','incomplete','timeout','error'].map((status,i)=>pair(i+4,42,55,{status})),
    ...bad.map((fields,i)=>pair(i+10,42,55,{vif:fields && {...first.vif,...fields}})),
    pair(21,55,42,{base:{...first.base,vif_calls:1}}),pair(22,55,42,{base:{...first.base,shell_calls:0}}),
    pair(23,55,42,{id:'no'}),pair(24,55,42,{ts_ms:'private'})]
  writeFileSync(join(cwd,'ab.jsonl'), 'invalid\n'+ 'x'.repeat(5000)+'\n'+jsonl(...rows)+'{"id":')
  const out = run(['stats',log,'--recent','1'])
  assert.match(out,/2 pairs.*Base → vif/)
  assert.match(out,/12\.000 s → 9\.000 s.*1\.33×.*25\.0% less time/)
  assert.match(out,/Wins 1.*Near-ties 0.*Losses 1/)
  assert.match(out,/Turns 10 → 4 \(6 saved\)/)
  assert.match(out,/Input 24800 → 16000 \(8800 saved\)/)
  assert.match(out,/Uncached 10000 → 12000 \(2000 extra\)/)
  assert.match(out,/15:00:02\s+mcp.*0\.50×.*5→2.*12400→8000/)
  assert.doesNotMatch(out,/15:00:01|private|\x1b/)
  const summary = run(['stats',log,'--recent','0'])
  assert.match(summary,/2 pairs/)
  assert.doesNotMatch(summary,/15:00:0|SPEEDUP/)
})

test('stats uses unrounded A/B thresholds and bounds unstyled and styled frames to terminal width', t => {
  const {cwd, run, log} = fixture(t)
  writeFileSync(log,event(3,'aggregate'))
  writeFileSync(join(cwd,'ab.jsonl'),jsonl(pair(1,1050,1000),pair(2,1049,1000,{transport:'private\x1b[2J'}),
    pair(3,950,1000,{transport:'mixed'}),pair(4,949,1000)))
  for (const width of [42,48,60,80,100,120,160]) {
    const env = {COLUMNS:String(width),NO_COLOR:'1'}
    const plain = run(['stats',log],'',env)
    const color = run(['stats',log,'--color'],'',env)
    assert.doesNotMatch(plain,/\x1b|private/)
    assert.equal(color.replace(/\x1b\[\d+m/g,''),plain)
    assert(plain.split('\n').every(line=>[...line].length <= width),plain)
    assert.match(plain,/Wins 1.*Near-ties 2.*Losses 1/)
    for (const [i,tone] of [32,33,33,31].entries())
      assert.match(color.split('\n').find(line=>line.includes('15:00:0'+(i+1))),new RegExp('\\x1b\\['+tone+'m\\d\\.\\d+×'))
  }
})

test('stats --watch follows split A/B appends, independent rotation and truncation', {timeout:14000}, async t => {
  const {cwd, env, log} = fixture(t)
  const file = join(cwd,'ab.jsonl')
  writeFileSync(log,event(1))
  const row = jsonl(pair(1,2000,1000))
  writeFileSync(file,row.slice(0,50))
  const child = spawn(binary,['stats',log,'--watch'],{cwd,env,stdio:['ignore','pipe','inherit'],
    timeout:11000,killSignal:'SIGKILL'})
  const closed = once(child,'close')
  const frames = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    if (!/Live \d\d:\d\d:\d\d.*Ctrl-C stops\n/.test(buffer)) return
    frames.push(buffer)
    buffer = ''
    if (frames.length === 1) appendFileSync(file,row.slice(50))
    if (frames.length === 2) {
      appendFileSync(log,event(2))
      renameSync(file,file+'.old')
      writeFileSync(file,jsonl(pair(2,1000,2000),pair(3,1000,2000)))
    }
    if (frames.length === 3) writeFileSync(file,jsonl(pair(4,3000,1000)))
    if (frames.length === 4) child.kill('SIGINT')
  })
  const [code,signal] = await closed
  assert.equal(signal,null)
  assert.equal(code,0)
  assert.match(frames[0],/No completed pairs yet/)
  assert.match(frames[1],/1 pair\b.*\n.*2\.00×/)
  assert.match(frames[2],/2 pairs.*\n.*0\.50×/)
  assert.match(frames[3],/1 pair\b.*\n.*3\.00×/)
  assert.match(frames[3],/2 calls/)
})

test('stats --watch ticks while idle, refreshes after append and exits cleanly on Ctrl-C', {timeout: 12000}, async t => {
  const {cwd, env, log} = fixture(t)
  writeFileSync(log, event(0))
  const child = spawn(binary, ['stats', log, '--watch', '--recent', '1'], {
    cwd, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 9000, killSignal: 'SIGKILL'
  })
  const closed = once(child, 'close')
  let appended = false, interrupted = false, output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    output += chunk
    const clocks = new Set(output.match(/\bLive\s+\d\d:\d\d:\d\d\b/g))
    if (!appended && clocks.size >= 2 && output.includes('code_query:read')) {
      appended = true
      appendFileSync(log, event(1, 'locate'))
    }
    if (!interrupted && output.includes('code_query:locate')) {
      interrupted = true
      child.kill('SIGINT')
    }
  })
  const [status, signal] = await closed
  assert.doesNotMatch(output, /\x1b/)
  assert(appended, 'Expected the live clock to advance without new events')
  assert(interrupted, 'Expected the newly appended event on refresh')
  assert.equal(signal, null)
  assert.equal(status, 0)
})
