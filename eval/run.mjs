import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { binaryHashes, fixtureRevision, gate, localPlatform, reference } from './gate.mjs'
import { join, resolve, dirname, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { appendFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { checkArgv, fixtureServer, setup, tasks, taskNames } from './fixtures.mjs'
import { runAgent, curlPages, serverArgs } from './agent.mjs'
import { sameExperiment, suiteField, totals } from './report.mjs'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const json = value => JSON.stringify(value, null, 2) + '\n'

function journal(report, error, flags) {
  const dir = join(rootDir, '.agent')
  const info = lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return
  assert(info.isDirectory(), 'Expected a real .agent directory')
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: rootDir, encoding: 'utf8' })
  const { suite, platform, model, binary_sha256, engine_sha256, fixture_revision, runs } = report
  // Keep the journal bounded and free of raw responses, paths and error messages.
  const metrics = ['task', 'pass', 'queries', 'output_bytes', 'arm', 'mode', 'round',
    'llm_turns', 'input_tokens', 'uncached_input_tokens', 'output_tokens', 'wall_ms']
  const results = runs.map(row =>
    Object.fromEntries(metrics.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])))
  const evidence = { suite, platform, model, build_id: report.build_id, binary_sha256, engine_sha256, fixture_revision,
    requested_suite: flags.suite, requested_task: flags.task ?? 'all',
    complete: report.complete, results, attempts: runs.length, passed: runs.filter(r => r.pass).length,
    failed: [...new Set(runs.filter(r => !r.pass).map(r => r.task))], error: error?.code ?? error?.name }
  const entry = { type: 'experiment', ts: new Date().toISOString(),
    commit: git.status === 0 ? git.stdout.trim() : null, evidence,
    invalidated_when: 'Recheck when either executable, fixture revision, platform or model changes.' }
  if (sameExperiment(dir, entry)) return
  entry.summary = `${suite ?? 'Evaluation'} ${error ? 'failed' : 'finished'} with ${evidence.passed} of ${runs.length} attempts passing.`
  appendFileSync(join(dir, 'journal.jsonl'), JSON.stringify(entry) + '\n', {
    mode: 0o600, flag: constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK
  })
}

function writeBaseline(path, report) {
  // Only a complete, passing run can replace a reference. Keep the previous
  // reference intact if validation, serialization or the write fails.
  gate(report, report)
  mkdirSync(dirname(path), { recursive: true })
  const dir = mkdtempSync(join(dirname(path), '.baseline-'))
  try {
    const tmp = join(dir, 'baseline.json')
    writeFileSync(tmp, json(report), { flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const version = (exe, flag = '--version') => execFileSync(exe, [flag], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

async function smoke(binary, work, name, base, task) {
  const locate = { op: 'locate', query: task.question, paths: ['src', 'tests'] }
  const queries = {
    code: [{ op: 'read', ranges: Object.keys(task.files).filter(path => path.startsWith('src/') || path.startsWith('tests/'))
      .map(path => ({ path, start: 1, end: 20 })) },
      { op: 'trace', pattern: '/v3/exports/:id', paths: ['src', 'tests'] }, locate],
    logs: [
      { op: 'aggregate', paths: Object.keys(task.files), mode: 'rank', top_k: 3,
        pattern: 'region=eu status=5[0-9]{2} path=([^ ]+)', group: 1 },
      { op: 'aggregate', paths: Object.keys(task.files), group_by: 'path', top_k: 3,
        where: { region: 'eu', status: [500, 599] } }
    ],
    web: [
      { urls: [base + '/guide.html'], format: 'markdown', selector: '#retry' },
      { urls: [base + '/releases.json'], format: 'json', path: '$.releases.stable' }
    ],
    repo: [{ op: 'batch', context_lines: 1, queries: [
      { op: 'files', globs: ['**/payouts*.ts'] },
      { op: 'search', paths: ['src', 'tests'], pattern: 'payouts|retryPayouts|E_PAYOUTS_LOCKED' }
    ] }, { op: 'trace', paths: ['src', 'tests'], pattern: '/v1/payouts/replay' }, locate],
    incidents: [
      { op: 'aggregate', paths: Object.keys(task.files), mode: 'rank', top_k: 5,
        pattern: 'env=prod region=us event=failed group=([^ ]+)', group: 1 },
      { op: 'aggregate', paths: Object.keys(task.files), group_by: 'group', top_k: 5,
        where: { env: 'prod', region: 'us', event: 'failed' } }
    ],
    http: [{ requests: [
      { url: base + '/index.html', format: 'markdown' },
      { url: base + '/versions.json', format: 'json', path: '$.stable.version' }
    ], follow_links: { selector: 'main a', pattern: '[.]html$', max_pages: 6 } }],
    manual: [
      { urls: [base + '/manual.html'], format: 'markdown', filter: 'settlement|backoff' },
      { urls: [base + '/manual.html'], format: 'markdown' },
      { urls: [base + '/manual.html'], query: 'EU settlement replays EU deadline', max_bytes: 3000 }
    ],
    check: [{ argv: checkArgv, timeout_ms: 10000 }]
  }[name]
  const env = { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), VIF_FIXTURE_PORT: task.fixturePort ?? '0' }
  if (name === 'check') {
    const baseline = spawnSync(checkArgv[0], checkArgv.slice(1), { cwd: work, env, timeout: 10000, encoding: 'utf8' })
    assert.equal(baseline.status, 1)
    const output = baseline.stdout + baseline.stderr
    assert(output.includes('ERR_ASSERTION') && output.includes(task.expected.test))
  }
  const child = spawn(binary, serverArgs(work, name === 'check'), { cwd: work, env, timeout: 20000 })
  const exited = once(child, 'exit')
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eval', version: '1' } }, 1)
  send('notifications/initialized', {})
  queries.forEach((args, i) => send('tools/call', { name: task.tool, arguments: args }, i + 2))
  child.stdin.end()
  const results = [], bytes = [], clipped = []
  for await (const line of createInterface({ input: child.stdout })) {
    const msg = JSON.parse(line)
    assert(!msg.error && !msg.result.isError, 'MCP request failed for ' + name)
    if (msg.id > 1) {
      const text = msg.result.content[0].text
      const body = JSON.parse(text)
      results.push(name === 'check' ? body : body.results)
      bytes.push(Buffer.byteLength(text))
      clipped.push(body.truncated)
    }
  }
  assert.equal((await exited)[0], 0)
  assert.equal(results.length, queries.length)
  const [items] = results
  if (name === 'code' || name === 'repo') {
    const trace = results[1].map(row => row.text).join('\n')
    for (const value of Object.values(task.expected)) assert(trace.includes(String(value)))
    const located = results[2].map(row => row.text).join('\n')
    for (const value of Object.values(task.expected)) assert(located.includes(String(value)))
    assert(results[2].some(row => row.path === 'src/routes.ts'))
    assert(results[2].some(row => row.path.startsWith('tests/')))
    console.log('Locate returned', results[2].length, 'ranges in', bytes[2], 'bytes.')
    console.log('Trace returned all expected fields in', bytes[1], 'bytes.')
  }
  if (name === 'check') {
    assert.equal(items.exit_code, 1)
    assert.equal(items.timed_out, false)
    assert(items.failures.length > 0)
    assert(JSON.stringify(items).includes(task.expected.test))
    assert(items.frames.some(frame => frame.path.endsWith(checkArgv[2])))
    assert(items.related.some(frame => frame.path === task.expected.path && frame.text.includes(task.expected.function)))
  } else if (name === 'code') {
    assert.equal(items.length, queries[0].ranges.length)
    for (const { path, text } of items) assert.equal(text.trim(), task.files[path].trim())
    assert(results[1].some(row => row.path === 'src/routes.ts'))
  } else if (name === 'http') {
    assert.equal(items.length, 8)
    assert(items.every(item => item.status === 200 && !item.error))
    const evidence = items.map(item => item.data).join('\n')
    for (const value of Object.values(task.expected)) assert(evidence.includes(String(value)))
  } else if (name === 'repo') {
    assert(items[0].results.some(row => row.path === 'src/workers/payouts.ts'))
    assert(items[1].results.some(row => row.before?.length))
    const evidence = items[1].results.map(row => row.text).join('\n')
    for (const value of Object.values(task.expected)) assert(evidence.includes(String(value)))
    assert.equal(clipped[0], false)
    console.log('One repository batch returned', bytes[0], 'bytes.')
  } else if (name === 'logs' || name === 'incidents') {
    for (const rows of results) assert.deepEqual(rows.map(x => [x.value, x.count]), task.expected.top)
    console.log('Regex and field ranking returned', bytes[0], 'and', bytes[1], 'bytes.')
  } else if (name === 'manual') {
    for (const value of Object.values(task.expected)) assert(items[0].data.includes(String(value)))
    assert(items[0].data.includes('Production'))
    assert.deepEqual(clipped.slice(0, 2), [false, true])
    assert(bytes[0] < 2048 && bytes[2] <= 3000)
    const ranked = results[2][0]
    assert(ranked.data.includes('Production'))
    for (const value of Object.values(task.expected)) assert(ranked.data.includes(String(value)))
    assert(ranked.omitted_headings?.length)
    console.log('Ranked manual returned', bytes[2], 'bytes and', ranked.omitted_headings.length, 'omitted headings.')
    const hits = Object.values(task.expected).filter(v => results[1][0].data.includes(String(v))).length
    console.log('Unfiltered manual returned', bytes[1], 'bytes and', hits, 'of the expected values.')
    console.log('Filtered manual returned', bytes[0], 'bytes and all', Object.keys(task.expected).length, 'expected values.')
  } else {
    assert(items[0].data.includes(task.expected.header) && items[0].data.includes(String(task.expected.maxSeconds)))
    assert.deepEqual(results[1][0].data, { version: task.expected.version, pageLimit: task.expected.pageLimit })
  }
  console.log(name + ' verified via MCP. Offline check only.')
  return { task: name, pass: true, queries: results.length, output_bytes: bytes.reduce((a,b) => a+b, 0) }
}

async function main(report, flags) {
  const rounds = Number(flags.rounds), timeout = Number(flags.timeout)
  assert(flags.run !== flags.smoke, 'Choose --smoke or --run')
  assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 100, '--rounds must be 1..100')
  assert(Number.isInteger(timeout) && timeout >= 5 && timeout <= 600, '--timeout must be 5..600 seconds')
  const names = taskNames(flags.suite)
  assert(['cold','warm','both'].includes(flags.mode), 'Expected --mode cold, warm or both')
  const modes = flags.mode === 'both' ? ['cold','warm'] : [flags.mode]
  assert(flags.task == null || names.includes(flags.task), '--task must be one of ' + names.join(', '))
  const write = flags['write-baseline']
  assert(!flags.baseline || write, '--baseline requires --write-baseline')
  const target = resolve(flags.baseline ?? reference)
  if (write) {
    assert(flags.suite === 'agent' && !flags.task, 'A baseline requires --suite agent and all eight tasks')
    assert(target.endsWith('.json'), 'Use a .json baseline file')
    assert(flags.smoke || target !== reference, 'Use a separate --baseline FILE for paid runs')
  }
  const out = (flags.out || flags.run) ? resolve(flags.out ?? 'eval/runs/' + Date.now() + '.json') : null
  assert(out !== reference && out !== target, 'Use --write-baseline to replace a baseline')
  Object.assign(report, { suite: flags.run ? 'vif-agent-v1' : 'vif-smoke-v1',
    platform: localPlatform, model: flags.run ? flags.model : 'offline' })
  const binary = realpathSync(flags.binary ?? ['build/vif', '.build/vif', './vif'].find(existsSync) ?? './vif')
  const hashes = binaryHashes(binary)
  Object.assign(report, hashes, { fixture_revision: fixtureRevision(), vif: version(binary),
    build_id: version(binary, '--build-id') })
  let codex, auth
  if (flags.run) {
    codex = realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim())
    auth = join(process.env.CODEX_HOME || join(process.env.HOME, '.codex'), 'auth.json')
    assert(existsSync(auth), 'Run codex login with file-backed authentication before --run')
    Object.assign(report, { [suiteField]: flags.suite, mode: flags.mode, effort: 'low',
      rounds, task: flags.task ?? 'all', started: new Date().toISOString(), codex: version(codex) })
  } else {
    console.log('No model calls. Smoke results are not agent evaluations.')
  }
  console.log(JSON.stringify({ ...report, runs: undefined, complete: undefined }))
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, json(report), { flag: 'wx' })
  }

  const server = await fixtureServer()
  try {
    const jobs = Object.entries(tasks(server.base, flags.suite))
      .filter(([name]) => !flags.task || flags.task === name).map(([name, task]) => ({ name, task }))
    async function session(mode, round, arm, batch) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'vif-eval-')))
      const work = join(root, 'work')
      try {
        mkdirSync(work)
        mkdirSync(join(root, 'config'))
        function prepare({ task }) {
          for (const entry of readdirSync(work)) rmSync(join(work, entry), { recursive: true, force: true })
          server.select(task)
          return setup(work, task)
        }
        if (!flags.run) {
          const [{ name, task }] = batch
          prepare(batch[0])
          if (task.pages) {
            const data = await curlPages(task, Object.keys(task.pages).map(path => server.base + '/' + path))
            assert.equal(server.coverage().fetched, 8)
            for (const value of Object.values(task.expected)) assert(data.includes(String(value)))
            server.select(task)
          }
          const row = await smoke(binary, work, name, server.base, task)
          if (task.pages) assert.equal(server.coverage().fetched, 8)
          report.runs.push(row)
          return
        }
        function record({ name, task }, position, sample) {
          const row = { round, mode, position: position + 1, task: name, arm, ...sample }
          if (task.pages) {
            row.http = server.coverage()
            row.pass &&= row.http.fetched === row.http.required
          }
          report.runs.push(row)
          report.totals = totals(report.runs)
          writeFileSync(out, json(report))
          console.log(JSON.stringify(row))
          if (!row.llm_turns) throw new Error('No usage. Verify Codex login, model access, sandbox and network. Partial run saved.')
        }
        await runAgent({ root, work, model: flags.model, arm, auth, binary, codex, jobs: batch, timeout, prepare, record })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
    if (!flags.run) {
      for (const job of jobs) {
        try {
          await session('cold', 1, 'smoke', [job])
        } catch (error) {
          report.runs.push({ task: job.name, pass: false })
          if (out) writeFileSync(out, json(report))
          throw error
        }
      }
    } else {
      if (modes.includes('warm')) assert(jobs.length > 1, 'Warm sessions need at least two tasks')
      for (let i = 0; i < rounds; i++) {
        for (const mode of i % 2 ? [...modes].reverse() : modes) {
          // Place the new check after the original seven, preserving their warm
          // conversation positions in both forward and reverse rounds.
          const prior = jobs.filter(job => job.name !== 'check')
          const ordered = [...(i % 2 ? prior.reverse() : prior), ...jobs.filter(job => job.name === 'check')]
          const batches = mode === 'cold' ? jobs.map(job => [job]) : [ordered]
          for (const [j, batch] of batches.entries()) {
            const arms = (i + j) % 2 ? ['vif', 'baseline'] : ['baseline', 'vif']
            for (const arm of arms) await session(mode, i + 1, arm, batch)
          }
        }
      }
      assert.equal(report.runs.length, jobs.length * rounds * 2 * modes.length)
    }
    // An update during a trial invalidates its provenance. Leave the partial
    // report on disk, and never promote it to a reference.
    assert.deepEqual(binaryHashes(binary), hashes, 'Executable pair changed during evaluation')
    assert.equal(fixtureRevision(), report.fixture_revision, 'Evaluation files changed during the run')
    report.complete = true
    if (out) writeFileSync(out, json(report))
    if (write) writeBaseline(target, report)
    if (flags.run) {
      console.table(report.totals)
      console.log('Report saved:', out)
    }
  } finally {
    server.close()
  }
}

const { values: flags } = parseArgs({
  options: {
    smoke: { type: 'boolean' }, run: { type: 'boolean' },
    binary: { type: 'string' }, task: { type: 'string' },
    suite: { type: 'string', default: 'core' },
    mode: { type: 'string', default: 'cold' },
    model: { type: 'string', default: 'gpt-6-astra' },
    rounds: { type: 'string', default: '1' },
    timeout: { type: 'string', default: '120' },
    out: { type: 'string' }, baseline: { type: 'string' },
    'write-baseline': { type: 'boolean' }, 'no-journal': { type: 'boolean' }
  }
})

const report = { complete: false, runs: [] }
let failure
try {
  await main(report, flags)
} catch (error) {
  failure = error
  throw error
} finally {
  if (!flags['no-journal']) journal(report, failure, flags)
}
