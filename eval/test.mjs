import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { Metrics, config, curlPages, serverArgs } from './agent.mjs'
import { checkArgv, tasks, taskNames, correct, pdfFixture, setup } from './fixtures.mjs'
import { readReport, reportTable, totals } from './report.mjs'
import { compare, withTransportRepeats } from './compare.mjs'

const task = { expected: { a: 4, b: 2 }, tool: 'code_query' }
const usage = (inputTokens, cachedInputTokens) => ({
  method: 'thread/tokenUsage/updated',
  params: { tokenUsage: { total: { inputTokens, cachedInputTokens, outputTokens: 20, totalTokens: inputTokens + 20 } } }
})
const item = value => ({ method: 'item/completed', params: { item: value } })
const finish = { method: 'turn/completed', params: { turn: { status: 'completed' } } }

test('saved reports read only the specified file, including compressed reports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vif-reports-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, 'report.json')
  const archived = JSON.parse(JSON.stringify(comparisonFixture()))
  writeFileSync(file + '.gz', gzipSync(JSON.stringify(archived)))
  assert.deepEqual(readReport(file + '.gz'), archived)
  assert.throws(() => readReport(file), {code:'ENOENT'})
  writeFileSync(file, '{"local":true}')
  assert.deepEqual(readReport(file), {local:true})
})

test('the PDF question targets the exact option in the selected CMake file', t => {
  assert.equal(pdfFixture('').option, 'VIF_ENABLE_PDF')
  const dir = mkdtempSync(join(tmpdir(), 'vif-pdf-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'CMakeLists.txt')
  const archived = 'option(VIF_ENABLE_PDF "PDF extraction" OFF)\n'
  writeFileSync(path, archived)
  const pdf = pdfFixture(path)
  assert.equal(pdf.files['CMakeLists.txt'], archived)
  assert.match(pdf.question, /VIF_ENABLE_PDF/)
  assert.throws(() => pdfFixture(path, true), /this checkout/)
  writeFileSync(path, archived.replace(' OFF)', ' ON)'))
  assert.throws(() => pdfFixture(path), /default-off/)
})

test('count distinct model responses, not user turns or individual parallel tools', () => {
  const stats = new Metrics()
  stats.accept(usage(960, 0))
  stats.accept(usage(960, 0))
  for (let i = 0; i < 3; i++)
    stats.accept(item({ type: 'mcpToolCall', server: 'vif', tool: 'code_query', status: 'completed' }))
  stats.accept(item({ type: 'agentMessage', text: '{"b":2,"a":4}' }))
  stats.accept(usage(2100, 700))
  stats.accept(finish)
  const row = stats.result(task, 'vif', 2000)
  assert.equal(row.llm_turns, 2)
  assert.equal(row.input_tokens, 2100)
  assert.equal(row.uncached_input_tokens, 1400)
  assert.equal(row.successful_calls.code_query, 3)
  assert.equal(row.pass, true)
  assert.equal(stats.result(task, 'baseline', 2000).pass, false)
})

test('incorrect answers, failed tools and missing telemetry never become speedups', () => {
  const stats = new Metrics()
  stats.accept(item({ type: 'mcpToolCall', server: 'vif', tool: 'code_query', status: 'failed' }))
  stats.accept(item({ type: 'agentMessage', text: JSON.stringify(task.expected) }))
  stats.accept(finish)
  const row = stats.result(task, 'vif', 1)
  assert.equal(row.pass, false)
  assert.equal(row.input_tokens, null)
  assert.equal(row.llm_turns, null)
  assert.equal(correct('{"a":4,"b":"2"}', task), false)
  assert.equal(correct('{"a":4,"b":2,"c":1}', task), false)
})

test('three deterministic fixtures expose only task data', () => {
  const suite = tasks('http://127.0.0.1:12345')
  assert.deepEqual(Object.keys(suite), ['code', 'logs', 'web'])
  assert.deepEqual(suite.logs.expected.top, [['/v2/auth', 181], ['/v2/mail', 172], ['/v2/sync', 168]])
  assert.deepEqual(suite.web.expected.version, JSON.parse(suite.web.files['releases.json']).releases.stable.version)
  for (const value of Object.values(suite)) assert(!Object.values(value.files).includes(JSON.stringify(value.expected)))
})

test('scale fixtures cover multiple files, multi-megabyte logs and a late section', () => {
  const { repo, incidents, manual } = tasks('http://127.0.0.1:12345', 'scale')
  assert.deepEqual(taskNames('all'), ['code', 'logs', 'web', 'repo', 'incidents', 'manual'])
  assert.throws(() => taskNames('other'))
  assert(Object.keys(repo.files).length >= 50)
  assert.equal(Object.keys(incidents.files).length, 4)
  const logs = Object.values(incidents.files).join('')
  assert(logs.length > 6_000_000)
  assert.equal(logs.split('\n').length - 1, 64000)
  assert.deepEqual(incidents.expected.top, [
    ['identity/connection_reset', 122], ['fraud/rate_limit', 121], ['identity/unavailable', 111],
    ['payments/timeout', 108], ['shipping/rate_limit', 108]
  ])
  assert.equal(manual.fixturePort, '12345')
  assert(manual.files['manual.html'].indexOf(manual.expected.header) > 90000)
})

test('diagnostics retain only known operator names, sizes and token increments', () => {
  const stats = new Metrics()
  const secret = 'private content'
  stats.accept(usage(900, 0))
  stats.accept(usage(900, 0))
  stats.accept(item({ type: 'commandExecution', command: secret, aggregatedOutput: '🌍', exitCode: 0 }))
  stats.accept(item({ type: 'mcpToolCall', server: 'vif', tool: 'code_query', status: 'completed',
    arguments: { op: 'batch', queries: [{ op: 'search', pattern: secret }, { op: secret }] },
    result: { content: [{ type: 'text', text: secret }] } }))
  stats.accept(item({ type: 'mcpToolCall', server: 'vif', tool: 'web_query', status: 'failed',
    arguments: { filter: secret }, error: secret }))
  stats.accept(usage(2300, 600))
  stats.accept(item({ type: 'agentMessage', text: secret }))
  const row = stats.result(task, 'vif', 4)
  assert(!JSON.stringify(row).includes(secret))
  assert.deepEqual(row.tool_calls, [
    { tool: 'shell', bytes: 4, ok: true },
    { tool: 'code_query', op: 'batch', ops: ['search', 'unknown'], bytes: 15, ok: true },
    { tool: 'web_query', filtered: true, bytes: null, ok: false }
  ])
  assert.deepEqual(row.response_tokens, [
    { input: 900, cached: 0, output: 20 }, { input: 1400, cached: 600, output: 0 }
  ])
})

test('report accepts legacy core data and validates pairs before splitting suites', () => {
  function fixture(suite) {
    const runs = taskNames(suite).flatMap(task => ['baseline', 'vif'].map(arm =>
      ({ round: 1, task, arm, wall_ms: 50, llm_turns: 2, pass: true })))
    return { complete: true, suite: 'vif-agent-v1', taskSuite: suite, task: 'all',
      rounds: 1, runs, totals: totals(runs) }
  }
  const old = fixture()
  delete old.taskSuite
  assert.match(reportTable(old), /### Core/)
  assert.doesNotMatch(reportTable(old), /### Scale/)
  const both = fixture('all')
  const text = reportTable(both, true)
  assert.match(text, /### Combined/)
  assert.match(text, /Uncached input/)
  assert.match(text, /6\/6 → 6\/6/)
  assert.match(text, /### Scale/)
  assert.match(text, /### Session diagnostics/)
  assert.equal(text.match(/3\/3 → 3\/3/g).length, 2)
  both.runs[0] = both.runs[1]
  assert.throws(() => reportTable(both), /Unpaired/)
})

test('batch diagnostics show argument placement without retaining any arguments or errors', () => {
  const stats = new Metrics()
  for (const data of [{results: [{error:'private input'}, {results:[]}]},
                     {error:'Unexpected code_query argument: private input'}]) {
    stats.accept(item({type:'mcpToolCall', server:'vif', tool:'code_query', status:'completed',
      arguments:{op:'batch', context_lines:5, queries:[{op:'search', pattern:'private input'}]},
      result:{content:[{type:'text',text:JSON.stringify(data)}], isError:!!data.error}}))
  }
  assert.equal(stats.calls[0].subquery_errors,1)
  assert.equal(stats.calls[0].shared_context,true)
  assert.equal(stats.calls[1].issue,'batch_error')
  assert(!JSON.stringify(stats.calls).includes('private input'))
})

test('warm turns subtract previous token totals and start with fresh tool evidence', () => {
  const first = new Metrics()
  first.accept(usage(1300, 200))
  first.accept(item({ type: 'commandExecution', exitCode: 0 }))
  const next = new Metrics(first.total)
  next.accept(usage(1300, 200))
  next.accept(usage(3000, 600))
  next.accept(usage(5600, 1000))
  next.accept(item({ type: 'agentMessage', text: JSON.stringify(task.expected) }))
  next.accept(finish)
  const row = next.result(task, 'baseline', 20)
  assert.equal(row.pass, false)
  assert.equal(row.llm_turns, 2)
  assert.equal(row.input_tokens, 4300)
  assert.equal(row.cached_input_tokens, 800)
  assert.equal(row.uncached_input_tokens, 3500)
})

test('HTTP and structured query diagnostics do not store request contents', () => {
  const stats = new Metrics()
  const query = (tool, args) => stats.accept(item({ type: 'mcpToolCall', server: 'vif', tool,
    status: 'completed', arguments: args }))
  query('web_query', { requests: [{ url: 'private', filter: 'private' }], follow_links: { pattern: 'private' } })
  query('code_query', { op: 'trace', pattern: 'private' })
  query('code_query', { op: 'aggregate', where: { service: 'private' } })
  query('code_query', { op: 'aggregate', group_by: 'private' })
  query('code_query', { op: 'batch', queries: [{ op: 'aggregate', group_by: 'private' }] })
  assert.equal(stats.calls[0].requests, 1)
  assert(stats.calls[0].filtered && stats.calls[0].follow_links)
  assert.equal(stats.calls[1].op, 'trace')
  assert(stats.calls.slice(2).every(call => call.structured))
  assert(!JSON.stringify(stats.calls).includes('private'))
})

test('log diagnostics distinguish rank expansion, successful counts and schema recovery without logging rows', () => {
  const stats = new Metrics()
  const call = (args, data) => stats.accept(item({ type:'mcpToolCall', server:'vif', tool:'code_query',
    status:'completed', arguments:{op:'aggregate',...args},
    result:{content:[{type:'text',text:JSON.stringify(data)}]} }))
  call({unique_by:'private',top_k:7},{matches:12,results:[{value:'private'}],tied_at_cutoff:true})
  call({mode:'count',where:{key:'private'}},{matches:12,results:[]})
  call({mode:'filter',pattern:'private'},{matches:0,fields:['private'],samples:['private'],results:[]})
  call({mode:'private',top_k:'private'},{error:'private'})
  const [rank, count, miss] = stats.calls
  assert.equal(rank.mode,'rank')
  assert.equal(rank.top_k,7)
  assert(rank.unique && rank.structured && rank.tied_at_cutoff)
  assert.equal(count.mode,'count')
  assert.equal(count.matches,12)
  assert.equal(miss.matches,0)
  assert(miss.schema)
  assert(!JSON.stringify(stats.calls).includes('private'))
})

test('HTTP has no local files and curl rejects arbitrary URLs before execution', async () => {
  const base = 'http://127.0.0.1:43210'
  const { http } = tasks(base, 'http')
  assert.deepEqual(taskNames('full'), [...taskNames('all'), 'http'])
  assert.equal(http.delay, 80)
  assert.equal(Object.keys(http.pages).length, 8)
  assert.deepEqual(http.files, {})
  for (const url of ['file:///tmp/x', 'http://example.invalid', base + '/unknown', '--help']) {
    await assert.rejects(curlPages(http, [base + '/index.html', url]))
  }
})

test('verification separates modes and rejects false HTTP passes', () => {
  const runs = []
  for (const mode of ['cold', 'warm']) for (const arm of ['baseline','vif']) {
    taskNames('full').forEach((task, i) => runs.push({
      round: 1, mode, arm, task, position: mode === 'warm' ? i + 1 : 1,
      http: task === 'http' ? { required: 8, fetched: 8 } : undefined, pass: true
    }))
  }
  const report = { suite: 'vif-agent-v1', taskSuite: 'full', task: 'all', rounds: 1,
    mode: 'both', complete: true, runs, totals: totals(runs) }
  const result = reportTable(report, true)
  assert.match(result, /Cold threads/)
  assert.match(result, /Warm threads/)
  assert.match(result, /8\/8 pages/)
  runs.at(-1).http.fetched = 7
  assert.throws(() => reportTable(report), /Incomplete HTTP/)
})

function comparisonFixture(previous = false) {
  const runs = [], taskSuite = previous ? 'all' : 'full'
  for (const mode of previous ? [undefined] : ['cold', 'warm']) {
    for (const round of [1, 2]) for (const arm of ['baseline', 'vif']) {
      const baseline = arm === 'baseline'
      taskNames(taskSuite).forEach((task, i) => runs.push({
        round, mode, arm, task, position: mode === 'warm' ? i + 1 : 1, pass: true,
        wall_ms: baseline ? 1000 : 500, llm_turns: baseline ? 3 : 2,
        input_tokens: baseline ? 300 : 200, uncached_input_tokens: baseline ? 120 : 100,
        response_tokens: [{ input: baseline ? 80 : 80 + round + (previous ? 10 : i) }],
        http: task === 'http' ? { required: 8, fetched: 8 } : undefined
      }))
    }
  }
  return { suite: 'vif-agent-v1', taskSuite, task: 'all', mode: previous ? undefined : 'both',
    rounds: 2, complete: true, runs, totals: totals(runs) }
}

test('saved arm comparisons preserve input data and reject inconsistent totals or unknown formats', () => {
  const previous = comparisonFixture(true), current = comparisonFixture()
  const archive = JSON.parse(JSON.stringify(previous))
  const before = JSON.stringify(archive)
  assert.equal(reportTable(archive, true), reportTable(previous, true))
  assert.equal(compare(archive, current), compare(previous, current))
  assert.equal(JSON.stringify(archive), before)
  assert.throws(() => reportTable({...archive, suite:'other'}), /Expected/)
  archive.totals.vif.wall_ms++
  assert.throws(() => reportTable(archive), /Inconsistent/)
})

test('comparison measures all trials and averages paired first inputs only across cold six', () => {
  const old = comparisonFixture(true), current = comparisonFixture()
  const summary = compare(old, current)
  assert.match(summary, /12\.000 s → 6\.000 s \(50\.0%\)/)
  assert.match(summary, /Warm seven including startup \| 14\.000 s → 7\.000 s/)
  assert.match(summary, /\+11\.5 tokens in Phase 2 and \+4\.0 tokens in Phase 3/)
  assert.equal(summary.match(/\| Met \|/g).length, 6)
  current.complete = false
  assert.throws(() => compare(old, current), /complete/)
  current.complete = true
  old.totals.vif.input_tokens++
  assert.throws(() => compare(old, current), /Inconsistent/)
})

test('comparison excludes partial passes, missing telemetry, ties and rounded threshold misses', () => {
  const old = comparisonFixture(true), current = comparisonFixture()
  const treatment = current.runs.filter(row => row.mode === 'cold' && row.arm === 'vif')
  const cold = () => {
    current.totals = totals(current.runs)
    return compare(old, current).split('\n').find(line => line.includes('Phase 3 cold six'))
  }
  treatment[0].wall_ms++
  assert.match(cold(), /50\.0%.*Missed/)
  treatment[0].wall_ms--
  treatment[0].uncached_input_tokens += 240
  assert.match(cold(), /0\.0%.*Missed/)
  treatment[0].uncached_input_tokens -= 240
  treatment[0].input_tokens += 2400
  assert.match(cold(), /-33\.3%.*Missed/)
  treatment[0].input_tokens = null
  treatment[0].response_tokens = []
  assert.match(cold(), /n\/a.*Insufficient data/)
  assert.match(compare(old, current), /n\/a tokens in Phase 3/)
  treatment[0].pass = false
  assert.match(cold(), /12\/12 → 11\/12.*Failed trials/)
  treatment[0].pass = true
  treatment[0].input_tokens = 200
  current.runs[0].pass = false
  assert.match(cold(), /11\/12 → 12\/12.*Failed trials/)
})

test('curl transport is usable in read-only, non-interactive Codex sessions', () => {
  const script = fileURLToPath(new URL('./agent.mjs', import.meta.url))
  const frame = JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/list'}) + '\n'
  const reply = execFileSync(process.execPath, [script, '--curl', '12345'], {input:frame, timeout:10000})
  const {tools} = JSON.parse(reply).result
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'curl')
  assert.deepEqual(tools[0].annotations, {readOnlyHint:true, openWorldHint:false})
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['urls'])
  assert.equal(tools[0].inputSchema.additionalProperties, false)
})

test('transport repeats require a blocked baseline, same binary and full matching threads', () => {
  const original = comparisonFixture()
  function repeat(mode, taskSuite) {
    const runs = original.runs.filter(r => r.round === 1 && r.mode === mode &&
      (mode === 'warm' || r.task === 'http')).map(r => ({...r, wall_ms: 321}))
    return {...original, mode, taskSuite, rounds: 1, runs, totals:totals(runs)}
  }
  const warm = repeat('warm', 'full'), http = repeat('cold', 'http')
  assert.throws(() => withTransportRepeats(original, http, warm), /blocked/)
  for (const row of original.runs)
    if (row.round === 1 && row.task === 'http' && row.arm === 'baseline') {
      row.pass = false
      row.http = {fetched:0,required:8}
    }
  original.totals = totals(original.runs)
  const result = withTransportRepeats(original, http, warm)
  assert.equal(result.runs.filter(r => r.wall_ms === 321).length, 16)
  assert.equal(original.runs.filter(r => !r.pass).length, 2)
  assert.equal(result.runs.filter(r => !r.pass).length, 0)
  assert.throws(() => withTransportRepeats(original, {...http,binary_sha256:'different'}, warm), /Mismatched/)
  assert.throws(() => withTransportRepeats(original, http, {...warm,runs:warm.runs.slice(1)}))
})

test('only the synthetic checkout suite opts into its fixed Node test', t => {
  assert.deepEqual(taskNames('agent'), [...taskNames('full'), 'check'])
  const { check } = tasks('http://127.0.0.1:12345', 'check')
  const work = mkdtempSync(join(tmpdir(), 'vif-check-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const base = ['mcp', '--root', work]
  assert.deepEqual(serverArgs(work, false), base)
  assert.deepEqual(serverArgs(work, true), [...base, '--allow-exec', '--check-argv',
    '["node","--test","tests/checkout.test.mjs"]'])
  for (const arm of ['baseline', 'vif']) for (const enabled of [false, true]) {
    const settings = config('/codex', '/vif', work, arm, null, false, enabled)
    assert.equal(settings.includes('VIF_ROUTE_BYPASS="1"'),arm==='baseline')
    const approved = arm === 'vif' && enabled
    assert.equal(settings.includes('[mcp_servers.vif.tools.run_check]\napproval_mode="approve"'), approved)
    assert.equal(settings.includes('--allow-exec'), approved)
    assert.equal(settings.includes('--check-argv'), approved)
    assert(settings.includes('[permissions.fixture.network]\nenabled=false'))
  }
  const prompt = setup(work, check)
  assert(prompt.includes(checkArgv.join(' ')))
  const result = spawnSync(process.execPath, checkArgv.slice(1), { cwd: work, env: {}, timeout: 10000, encoding: 'utf8' })
  assert.equal(result.status, 1)
  const output = result.stdout + result.stderr
  assert(output.includes(check.expected.test))
  assert(check.files[check.expected.path].split('\n')[check.expected.line - 1].includes('subtotal >'))
  const stats = new Metrics()
  stats.accept(item({ type: 'agentMessage', text: JSON.stringify(check.expected) }))
  stats.accept(finish)
  const execution = { type: 'commandExecution', exitCode: 1, command: "/bin/zsh -lc '" + checkArgv.join(' ') + "'" }
  stats.accept(item({ ...execution, aggregatedOutput: 'could not start runtime' }))
  assert.equal(stats.result(check, 'baseline', 1).pass, false)
  stats.accept(item({ ...execution, aggregatedOutput: output }))
  assert.equal(stats.result(check, 'baseline', 1).pass, true)
  assert.equal(stats.result(check, 'vif', 1).pass, false)
})

test('check evidence requires the allowlisted argv and a real failure, without logging details', () => {
  const { check } = tasks('http://127.0.0.1:12345', 'check')
  const stats = new Metrics()
  stats.accept(item({ type: 'agentMessage', text: JSON.stringify(check.expected) }))
  stats.accept(finish)
  const call = (argv, result) => stats.accept(item({
    type: 'mcpToolCall', server: 'vif', tool: 'run_check', status: 'completed', arguments: { argv },
    result: { content: [{ type: 'text', text: JSON.stringify(result) }] }
  }))
  const failure = { exit_code: 1, timed_out: false, failures: ['private diagnostic'], frames: [{ path: 'private' }] }
  call(checkArgv, { ...failure, timed_out: true })
  call(['other'], failure)
  call(checkArgv, { ...failure, failures: [] })
  assert.equal(stats.result(check, 'vif', 2).pass, false)
  call(checkArgv, failure)
  const row = stats.result(check, 'vif', 2)
  assert(row.pass && row.reproduced_failure)
  assert.equal(row.tool_calls.at(-1).frames, 1)
  assert(!JSON.stringify(row).includes('private'))
  assert(!JSON.stringify(row).includes('checkout.test'))
})

function agentFixture(old = comparisonFixture()) {
  const runs = []
  for (const row of old.runs) {
    runs.push({ ...row })
    if (row.task === 'http') runs.push({
      ...row, task: 'check', position: row.mode === 'cold' ? 1 : 8,
      reproduced_failure: true, tool_calls: [{ tool: row.arm === 'vif' ? 'run_check' : 'shell', expected_failure: true }]
    })
  }
  return { ...old, taskSuite: 'agent', runs, totals: totals(runs) }
}

test('Phase 4 comparison isolates the eighth task, preserving prior positions and failures', () => {
  const old = comparisonFixture(), current = agentFixture(old)
  const { runs } = current
  const text = compare(old, current)
  assert.match(text, /Phase 4 eight \| 16\.000 s → 8\.000 s \(8\.000 s, 50\.0%\)/)
  assert.match(text, /Phase 4 matched seven \| 14\.000 s → 7\.000 s/)
  assert.match(text, /Phase 3 matched seven \| 14\.000 s → 7\.000 s/)
  const check = runs.find(row => row.task === 'check')
  check.reproduced_failure = false
  assert.throws(() => compare(old, current), /not reproduced/)
  check.pass = false
  current.totals = totals(runs)
  assert.match(compare(old, current), /check .*Failed trials/)
  runs[0].position++
  assert.throws(() => compare(old, current), /Changed position/)
})

test('two agent reports compare each matched task and both arms in each mode via CLI', t => {
  const prior = agentFixture(), next = agentFixture()
  for (const row of next.runs) {
    if (row.mode === 'cold' && row.task === 'check') {
      row.wall_ms += row.arm === 'baseline' ? 100 : -100
      if (row.arm === 'vif') row.llm_turns--
    }
    if (row.mode === 'warm' && row.task === 'repo' && row.arm === 'vif') {
      row.input_tokens += 40
      row.uncached_input_tokens -= 12
      if (row.round === 1) row.pass = false
    }
  }
  next.totals = totals(next.runs)
  const dir = mkdtempSync(join(tmpdir(), 'vif-comparison-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ['phase4.json', 'phase4b.json'].map(name => join(dir, name))
  writeFileSync(files[0], JSON.stringify(prior))
  writeFileSync(files[1], JSON.stringify(next))
  const script = fileURLToPath(new URL('./compare.mjs', import.meta.url))
  const output = execFileSync(process.execPath, [script, ...files], { encoding: 'utf8', timeout: 10000 })
  const [cold, warm] = output.split('### Warm including startup')
  assert.match(cold, /Phase 4b total \| 16\.200 s → 7\.800 s .*16\/16 → 16\/16 \| Met/)
  assert(cold.includes('| check | Baseline | -0.200 s, -10.0%'))
  assert(cold.includes('| check | vif | +0.200 s, +20.0% | +2, +50.0%'))
  assert(cold.includes('| Total | vif | +0.200 s, +2.5%'))
  assert.match(warm, /Phase 4b total .*16\/16 → 15\/16 \| Failed trials/)
  assert(warm.includes('| repo | vif | 0.000 s, 0.0% | 0, 0.0% | -80, -20.0% | +24, +12.0% | 2/2 → 1/2 |'))
  for (const mode of [cold, warm]) {
    for (const label of [...taskNames('agent'), 'Total']) {
      assert(mode.includes('| ' + label + ' | Baseline |'))
      assert(mode.includes('| ' + label + ' | vif |'))
    }
  }
  assert.doesNotMatch(output, /Phase 3|transport repeats/)
})

test('matched agent comparison checks all task positions and missing telemetry', () => {
  const prior = agentFixture(), next = agentFixture()
  const check = next.runs.find(row => row.task === 'check' && row.arm === 'vif')
  check.position++
  assert.throws(() => compare(prior, next), /Changed position for check/)
  check.position--
  check.input_tokens = null
  next.totals = totals(next.runs)
  const text = compare(prior, next)
  assert.match(text, /check \| vif .*n\/a/)
  assert.match(text, /Phase 4b total .*Insufficient data/)
  assert.throws(() => compare(prior, { ...next, effort: 'high' }), /Unmatched effort/)
})

test('proxy reporting separates actual cached tokens from local tool-summary hits', async () => {
  const {proxyStats} = await import('./proxy_live.mjs')
  const {table, totals} = await import('./proxy_report.mjs')
  const p = proxyStats([{
    ok:true, raw_bytes:3900, compressed_bytes:1200, tool_outputs:3, replaced:2, cache_hits:1, elapsed_us:83
  }])
  assert.deepEqual(p,{requests:1,tool_outputs:3,replaced:2,memo_hits:1,raw_bytes:3900,
    compressed_bytes:1200,transform_us:83,errors:0,request_us:[83]})
  const trial={task:'shell',arm:'proxy',round:1,input_tokens:90,cached_input_tokens:18,
    uncached_input_tokens:72,llm_turns:1,wall_ms:770,pass:true,proxy:p,responses:[{input:90,cached:18}]}
  assert.equal(totals([trial]).rate,'20.0%')
  assert.throws(()=>totals([{...trial,cached_input_tokens:null}]))
  assert.throws(()=>totals([{...trial,proxy:{...p,requests:0}}]))
  assert.throws(()=>table({trials:[trial]}))
  const trials=['direct','proxy','proxy','direct'].map((arm,i)=>({...trial,arm,round:i<2?1:2,pass:i!==2}))
  assert.match(table({trials}),/Total \| proxy \| 1.540 \| 2 \| 180 \| 36 \| 20.0% \| 144 \| 1\/2/)
})

test('live proxy repair oracle checks the actual operator and unchanged callers and tests', async t => {
  const {fixtures:{repair}} = await import('./proxy_workloads.mjs')
  const work=mkdtempSync(join(tmpdir(),'vif-repair-'))
  t.after(()=>rmSync(work,{recursive:true,force:true}))
  for(const [f,data] of Object.entries(repair.files))writeFileSync(join(work,f),data)
  const stats={calls:[{ok:false},{ok:true}]}
  assert.equal(repair.verify(stats,work),false)
  writeFileSync(join(work,'retry.mjs'),repair.files['retry.mjs'].replace('> 500','>= 500'))
  assert.equal(repair.verify(stats,work),true)
  writeFileSync(join(work,'queue.test.mjs'),'')
  assert.equal(repair.verify(stats,work),false)
})
