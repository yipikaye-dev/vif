import assert from 'node:assert/strict'
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { taskNames } from './fixtures.mjs'

// Keep new evaluations compatible with the existing report format.
export const suiteField = 'taskSuite'

// Read just the last JSONL record. Older observations stay in the journal even
// when an earlier build is tested again after an intervening decision.
function lastRecord(dir) {
  let fd
  try {
    fd = openSync(join(dir, 'journal.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    assert(stat.isFile(), 'Expected a regular journal file')
    let end = stat.size
    const chunks = []
    while (end) {
      const block = Buffer.alloc(Math.min(end, 4096))
      end -= block.length
      assert.equal(readSync(fd, block, 0, block.length, end), block.length, 'Journal truncated during read')
      const start = block.lastIndexOf(10, chunks.length ? -1 : -2)
      chunks.unshift(block.subarray(start + 1))
      if (start >= 0) break
    }
    const line = Buffer.concat(chunks).toString('utf8').trim()
    return line ? JSON.parse(line) : null
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function sameExperiment(dir, entry) {
  const last = lastRecord(dir)
  if (!last || last.type !== entry.type || last.commit !== entry.commit) return false
  const fields = ['binary_sha256', 'engine_sha256', 'fixture_revision', 'suite', 'model', 'platform',
    'requested_suite', 'requested_task', 'complete', 'attempts', 'passed', 'failed', 'error', 'results']
  const key = evidence => JSON.stringify(fields.map(field => evidence[field]))
  return key(last.evidence) === key(entry.evidence)
}

export function readReport(path) {
  const bytes = readFileSync(path)
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes, {maxOutputLength: 16 * 1024 * 1024}) : bytes)
}

const labels = {
  code: 'Trace an API route and its permission check', logs: 'Rank EU 5xx paths',
  web: 'Extract retry policy and release metadata', repo: 'Trace a replay through a worker queue',
  incidents: 'Group failures by service and reason', manual: 'Find production settlement rules',
  http: 'Read eight HTTP documents', check: 'Diagnose a checkout test failure'
}
const arms = ['baseline', 'vif']
const number = n => n == null ? 'n/a' : n.toLocaleString('en-US')
const duration = ms => ms == null ? 'n/a' : (ms / 1000).toFixed(3) + ' s'

export function totals(runs) {
  return Object.fromEntries(arms.map(arm => {
    const rows = runs.filter(row => row.arm === arm)
    const n = rows.length
    const sum = key => n && rows.every(row => Number.isFinite(row[key])) ? rows.reduce((a, row) => a + row[key], 0) : null
    const passed = rows.filter(row => row.pass).length
    return [arm, {
      runs: n, passed, pass_rate: n ? passed / n : null,
      wall_ms: sum('wall_ms'), llm_turns: sum('llm_turns'), input_tokens: sum('input_tokens'),
      cached_input_tokens: sum('cached_input_tokens'), uncached_input_tokens: sum('uncached_input_tokens'),
      output_tokens: sum('output_tokens')
    }]
  }))
}

function comparison(label, { baseline: a, vif: b }) {
  const pair = key => number(a[key]) + ' → ' + number(b[key])
  const pass = x => x.passed + '/' + x.runs
  return '| ' + [label, duration(a.wall_ms), duration(b.wall_ms), pair('llm_turns'),
    pair('input_tokens'), pair('uncached_input_tokens'), pass(a) + ' → ' + pass(b)].join(' | ') + ' |'
}

export function reportTable(report, details = false) {
  assert(report.complete && report.suite === 'vif-agent-v1', 'Expected a complete vif agent report')
  const combined = totals(report.runs)
  function verifyTotals() {
    for (const arm of arms) for (const [key, value] of Object.entries(combined[arm]))
      assert.equal(value, report.totals[arm][key], 'Inconsistent report total for ' + key)
  }
  if (report.mode === 'both') {
    verifyTotals()
    assert(report.runs.every(row => row.mode === 'cold' || row.mode === 'warm'))
    return ['cold', 'warm'].map(mode => {
      const runs = report.runs.filter(row => row.mode === mode)
      return reportTable({ ...report, mode, runs, totals: totals(runs) }, details)
    }).join('\n\n')
  }
  if (report.mode) assert(report.runs.every(row => row.mode === report.mode))
  const names = taskNames(report[suiteField] ?? 'core')
  const tasks = report.task === 'all' ? names : [report.task]
  assert(tasks.every(name => names.includes(name)), 'Unknown task')
  assert(Number.isInteger(report.rounds) && report.rounds > 0)
  assert.equal(report.runs.length, arms.length * tasks.length * report.rounds)
  for (const task of tasks) {
    for (const arm of arms) {
      for (let round = 1; round <= report.rounds; round++)
        assert.equal(report.runs.filter(r => r.arm === arm && r.round === round && r.task === task).length, 1, 'Unpaired report')
    }
  }
  verifyTotals()
  for (const row of report.runs) {
    if (row.task === 'http' && row.pass)
      assert(row.http?.required === 8 && row.http?.fetched === 8, 'Incomplete HTTP coverage')
    if (row.task === 'check' && row.pass) {
      const required = row.arm === 'baseline' ? 'shell' : 'run_check'
      assert(row.reproduced_failure && row.tool_calls?.some(call =>
        call.tool === required && call.expected_failure === true), 'Test failure was not reproduced')
    }
  }
  if (report.mode === 'warm') {
    for (let round = 1; round <= report.rounds; round++) {
      const ordered = arms.map(arm => report.runs.filter(r => r.round === round && r.arm === arm))
      for (const rows of ordered)
        assert(rows.every((r, i) => r.position === i + 1), 'Invalid warm turn order')
      assert.deepEqual(ordered[0].map(r => r.task), ordered[1].map(r => r.task), 'Unmatched warm order')
    }
  }

  const header = [
    '| Task | Shell time | vif time | LLM turns, shell → vif | Input tokens, shell → vif | Uncached input, shell → vif | Passed, shell → vif |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |'
  ]
  const lines = []
  if (report.mode) lines.push(report.mode === 'warm' ? '## Warm threads' : '## Cold threads', '')
  if (['all', 'full', 'agent'].includes(report[suiteField]) && report.task === 'all')
    lines.push('### Combined', '', ...header, comparison('All tasks', combined), '')
  for (const suite of ['core', 'scale', 'http', 'check']) {
    const selected = taskNames(suite).filter(name => tasks.includes(name))
    if (!selected.length) continue
    const runs = report.runs.filter(row => selected.includes(row.task))
    const aggregate = totals(runs)
    lines.push({ core: '### Core', scale: '### Scale', http: '### HTTP with native curl baseline',
      check: '### Failing test' }[suite], '', ...header)
    for (const name of selected)
      lines.push(comparison(labels[name], totals(runs.filter(row => row.task === name))))
    lines.push(comparison('Total', aggregate), '')
    for (const key of ['cached_input_tokens', 'uncached_input_tokens', 'output_tokens'])
      lines.push(key + ' ' + arms.map(arm => number(aggregate[arm][key])).join(' → '))
    lines.push('')
  }
  if (details) {
    lines.push('### Session diagnostics', '',
      '| Round | Task | Arm | Input per model response | Tool and returned bytes |',
      '| ---: | --- | --- | --- | --- |')
    for (const row of report.runs) {
      const inputs = row.response_tokens?.map(step => number(step.input)).join(' → ') || 'n/a'
      const calls = row.tool_calls?.map(call => {
        const label = call.ops ? 'batch(' + call.ops.join('+') + ')'
          : call.op ?? (call.filtered ? 'web_query (filter)' : call.tool)
        const flags = [call.ranked && 'ranked', call.follow_links && 'links', call.requests && 'mixed',
          call.structured && 'field', call.mode, call.top_k && 'K=' + call.top_k, call.unique && 'unique',
          call.matches != null && number(call.matches) + ' matches', call.schema && 'schema',
          call.tied_at_cutoff === true && 'cutoff tie', call.issue,
          call.subquery_errors && call.subquery_errors + ' subquery errors'].filter(Boolean)
        const detail = flags.length ? ' (' + flags.join(', ') + ')' : ''
        return label + (call.expected_failure ? ' (reproduced) ' : call.ok ? ' ' : ' failed ') + number(call.bytes) + detail
      }).join(', ') || 'n/a'
      const coverage = row.http ? ' [' + row.http.fetched + '/' + row.http.required + ' pages]' : ''
      lines.push('| ' + [row.round, row.task, row.arm, inputs, calls + coverage].join(' | ') + ' |')
    }
  }
  return lines.join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const file = args.find(arg => arg !== '--details')
  assert(file, 'Usage: node eval/report.mjs RESULTS.json [--details]')
  console.log(reportTable(readReport(file), args.includes('--details')))
}
