import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readReport, reportTable, totals } from './report.mjs'
import { taskNames } from './fixtures.mjs'

const count = n => n.toLocaleString('en-US')
const seconds = ms => (ms / 1000).toFixed(3) + ' s'
const targetKeys = ['wall_ms', 'input_tokens', 'uncached_input_tokens']

function difference(left, right, format, absolute, signed = false) {
  if (left == null || right == null) return 'n/a'
  const prefix = signed && left > right ? '+' : ''
  const percent = left > 0 ? prefix + ((left - right) / left * 100).toFixed(1) + '%' : 'n/a'
  return absolute ? prefix + format(left - right) + ', ' + percent : percent
}

function group(label, rows, absolute = false) {
  const { baseline: a, vif: b } = totals(rows)
  function metric(key, format = count) {
    const display = n => n == null ? 'n/a' : format(n)
    return display(a[key]) + ' → ' + display(b[key]) + ' (' + difference(a[key], b[key], format, absolute) + ')'
  }
  const pass = arm => arm.passed + '/' + arm.runs
  const missing = rows.some(row => targetKeys.some(key => !Number.isFinite(row[key]) || row[key] < 0))
  let target = 'Missed'
  if (rows.some(row => row.pass !== true)) target = 'Failed trials'
  else if (missing || !a.wall_ms) target = 'Insufficient data'
  else if (2 * b.wall_ms <= a.wall_ms && b.input_tokens < a.input_tokens &&
           b.uncached_input_tokens < a.uncached_input_tokens) target = 'Met'
  return '| ' + [label, metric('wall_ms', seconds), metric('llm_turns'), metric('input_tokens'),
    metric('uncached_input_tokens'), pass(a) + ' → ' + pass(b), target].join(' | ') + ' |'
}

// reportTable has already checked that each task and round forms exactly one pair.
function firstResponse(rows) {
  const pairs = rows.filter(row => row.arm === 'baseline')
  let difference = 0
  for (const base of pairs) {
    const vif = rows.find(row => row.arm === 'vif' && row.task === base.task && row.round === base.round)
    const a = base.response_tokens?.[0]?.input, b = vif.response_tokens?.[0]?.input
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 'n/a'
    difference += b - a
  }
  return (difference / pairs.length).toLocaleString('en-US', {
    signDisplay: 'exceptZero', minimumFractionDigits: 1, maximumFractionDigits: 1
  })
}

export function compare(previous, current) {
  reportTable(previous)
  reportTable(current)
  if (current.taskSuite === 'agent') return agentComparison(previous, current)
  assert(previous.taskSuite === 'all' && previous.task === 'all' &&
    (previous.mode ?? 'cold') === 'cold', 'Expected the previous six-task cold report')
  assert(current.taskSuite === 'full' && current.task === 'all' &&
    current.mode === 'both', 'Expected a full seven-task report with both modes')
  const cold = current.runs.filter(row => row.mode === 'cold')
  const warm = current.runs.filter(row => row.mode === 'warm')
  const six = cold.filter(row => row.task !== 'http')
  const http = row => row.task === 'http'
  return [
    'Baseline → vif totals with percentage savings in parentheses. Negative savings mean an increase.',
    '',
    '| Group | Wall time | LLM turns | Input tokens | Uncached input | Passed | Target |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    group('Phase 2 cold six', previous.runs),
    group('Phase 3 cold six', six),
    group('Cold HTTP', cold.filter(http)),
    group('Cold seven', cold),
    group('Warm HTTP', warm.filter(http)),
    group('Warm seven including startup', warm),
    '',
    'Mean first-response input difference (vif minus baseline) across the six cold tasks was ' +
      firstResponse(previous.runs) + ' tokens in Phase 2 and ' + firstResponse(six) + ' tokens in Phase 3.',
    '',
    'The target requires at least 50% less wall time, lower total and uncached input, and every trial passing in both arms.'
  ].join('\n')
}

function revisionChanges(before, after) {
  const lines = [
    '#### Phase 4 → 4b savings by arm', '',
    'Positive values mean Phase 4b used less. Negative values mean it used more. Percentages use the Phase 4 total for the same arm.', '',
    '| Task | Arm | Wall time | LLM turns | Input tokens | Uncached input | Passed, 4 → 4b |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |'
  ]
  for (const name of [...taskNames('agent'), 'Total']) {
    const select = rows => totals(name === 'Total' ? rows : rows.filter(row => row.task === name))
    const prior = select(before), next = select(after)
    for (const arm of ['baseline', 'vif']) {
      const a = prior[arm], b = next[arm]
      const savings = (key, format = count) => difference(a[key], b[key], format, true, true)
      const pass = row => row.passed + '/' + row.runs
      lines.push('| ' + [name, arm === 'vif' ? 'vif' : 'Baseline', savings('wall_ms', seconds),
        savings('llm_turns'), savings('input_tokens'), savings('uncached_input_tokens'),
        pass(a) + ' → ' + pass(b)].join(' | ') + ' |')
    }
  }
  return lines
}

function agentComparison(previous, current) {
  const matched = previous.taskSuite === 'agent'
  assert((matched || previous.taskSuite === 'full') && [previous, current].every(report =>
    report.task === 'all' && report.mode === 'both'), 'Expected all tasks with both cold and warm modes')
  for (const key of ['model', 'effort', 'rounds'])
    assert.equal(previous[key], current[key], 'Unmatched ' + key)
  const lines = [
    (matched ? 'Phase 4b baseline' : 'Baseline') + ' → vif totals. Parentheses show absolute and percentage savings. Negative values mean an increase.',
    'The target requires at least 50% less wall time, lower total and uncached input, and every trial passing in both arms.'
  ]
  for (const mode of ['cold', 'warm']) {
    const before = previous.runs.filter(row => row.mode === mode)
    const after = current.runs.filter(row => row.mode === mode)
    const comparable = matched ? after : after.filter(row => row.task !== 'check')
    for (const row of before) {
      const pair = comparable.find(r => r.round === row.round && r.task === row.task && r.arm === row.arm)
      assert.equal(row.position, pair.position, 'Changed position for ' + row.task)
    }
    lines.push('', mode === 'cold' ? '### Cold' : '### Warm including startup', '',
      '| Task | Wall time | LLM turns | Input tokens | Uncached input | Passed | Target |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- |')
    for (const task of taskNames('agent'))
      lines.push(group(task, after.filter(row => row.task === task), true))
    if (matched) {
      lines.push(group('Phase 4b total', after, true), '', ...revisionChanges(before, after))
      continue
    }
    lines.push(group('Phase 4 eight', after, true), group('Phase 4 matched seven', comparable, true),
      group('Phase 3 matched seven', before, true), '',
      'Savings from Phase 3 to Phase 4 across the seven matched tasks', '',
      '| Arm | Wall time | LLM turns | Input tokens | Uncached input | Passed |',
      '| --- | ---: | ---: | ---: | ---: | ---: |')
    for (const arm of ['baseline', 'vif']) {
      const a = totals(before)[arm], b = totals(comparable)[arm]
      const delta = (key, format = count) => difference(a[key], b[key], format, true)
      const pass = result => result.passed + '/' + result.runs
      lines.push('| ' + [arm, delta('wall_ms', seconds), delta('llm_turns'), delta('input_tokens'),
        delta('uncached_input_tokens'), pass(a) + ' → ' + pass(b)].join(' | ') + ' |')
    }
    if (mode === 'cold') lines.push('', 'Mean first-response input difference across the seven cold tasks was ' +
      firstResponse(before) + ' tokens in Phase 3 and ' + firstResponse(comparable) + ' tokens in Phase 4.')
  }
  return lines.join('\n')
}

// The first round's curl server could not run under the evaluator's approval
// policy. Repeat the whole affected pair, including all preceding warm turns.
// Never replace a wrong answer or select individual timings based on speed.
export function withTransportRepeats(original, http, warm) {
  for (const report of [original, http, warm]) {
    reportTable(report)
    for (const key of ['model','effort','codex','platform','binary_sha256'])
      assert.equal(report[key], original[key], 'Mismatched ' + key)
  }
  assert.equal(original.mode, 'both')
  assert.equal(original.taskSuite, 'full')
  assert.equal(http.mode, 'cold')
  assert.equal(http.taskSuite, 'http')
  assert.equal(warm.mode, 'warm')
  assert.equal(warm.taskSuite, 'full')
  assert([http,warm].every(r => r.rounds === 1 && r.task === 'all'))
  for (const mode of ['cold','warm']) {
    const failed = original.runs.find(r => r.round === 1 && r.mode === mode &&
      r.arm === 'baseline' && r.task === 'http')
    assert(failed && !failed.pass && failed.http.fetched === 0 && !failed.used_expected_tool,
      'Expected a blocked first-round curl transport')
  }
  const runs = original.runs.map(row => {
    if (row.round !== 1 || (row.mode === 'cold' && row.task !== 'http')) return row
    const repeat = row.mode === 'warm' ? warm : http
    const result = repeat.runs.find(r => r.task === row.task && r.arm === row.arm)
    assert.equal(result.position, row.position, 'Changed position in repeat')
    return result
  })
  return { ...original, runs, totals: totals(runs) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter(arg => arg !== '--details')
  assert([2,4].includes(args.length), 'Usage: node eval/compare.mjs previous.json current.json [http.json warm.json] [--details]')
  let [previous, current, http, warm] = args.map(readReport)
  if (current.taskSuite === 'agent' && previous.taskSuite === 'agent') {
    assert(!http && !warm, 'Matched agent reports do not require transport repeats')
  } else if (current.taskSuite === 'agent') {
    assert(http && warm, 'Include both Phase 3 transport repeats after the Phase 4 report')
    previous = withTransportRepeats(previous, http, warm)
  } else if (http) current = withTransportRepeats(current, http, warm)
  if (http) console.log('Replaced the blocked Phase 3 round-one HTTP pair and both complete round-one warm threads.\n')
  console.log(compare(previous, current))
  if (process.argv.includes('--details')) console.log(reportTable(current, true))
}
