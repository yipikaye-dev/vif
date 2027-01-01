// Offline evidence checks. Reading a report never executes the recorded commands.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkArgv, correct, fixtureServer, setup, taskNames, tasks } from './fixtures.mjs'
import { readReport, reportTable } from './report.mjs'

export const reference = fileURLToPath(new URL('./baseline.json', import.meta.url))
const sha = data => createHash('sha256').update(data).digest('hex')

export function binaryHashes(path) {
  // Follow the launcher's real location before looking for its sibling, just
  // like the native client. A link in a PATH directory can have unrelated neighbours.
  const launcher = realpathSync(path)
  const engine = realpathSync(join(dirname(launcher), 'vifd'))
  assert(launcher !== engine && statSync(launcher).isFile() && statSync(engine).isFile(),
    'Expected a launcher and its companion vifd')
  return { binary_sha256: sha(readFileSync(launcher)), engine_sha256: sha(readFileSync(engine)) }
}

export function fixtureRevision() {
  // Pin the runner too. It defines the fixed queries and checks. Use a fixed
  // URL for the generated tasks so a random loopback port cannot cause drift.
  const runner = readFileSync(new URL('./run.mjs', import.meta.url), 'utf8')
  return sha(JSON.stringify([tasks('http://127.0.0.1:12345', 'agent'), checkArgv,
    String(fixtureServer), String(setup), String(correct), runner]))
}

const smokeMetrics = ['queries', 'output_bytes']
const agentMetrics = ['llm_turns', 'input_tokens', 'uncached_input_tokens', 'output_tokens', 'wall_ms']

function rows(report) {
  assert.equal(report.complete, true, 'Incomplete report')
  assert(Array.isArray(report.runs) && report.runs.length, 'Missing runs')
  const smoke = report.suite === 'vif-smoke-v1'
  if (smoke) {
    assert.equal(report.model, 'offline')
    assert.deepEqual(report.runs.map(r => r.task).sort(), taskNames('agent').sort(),
      'Expected exactly one result for each offline task')
  } else {
    // Reuse the paired evaluator's validation of coverage, order, totals and evidence.
    assert.equal(report.suite, 'vif-agent-v1')
    reportTable(report)
  }
  const results = new Map()
  for (const row of report.runs) {
    const key = smoke ? row.task : [row.task, row.arm, row.mode, row.round].join('/')
    assert(!results.has(key), 'Duplicate result for ' + key)
    assert.equal(row.pass, true, 'Failed task ' + key)
    for (const field of smoke ? smokeMetrics : agentMetrics) {
      assert(Number.isSafeInteger(row[field]) && row[field] >= (smoke ? 1 : 0), key + ' invalid ' + field)
    }
    results.set(key, row)
  }
  return results
}

export function gate(baseline, candidate, binary) {
  for (const key of ['binary_sha256', 'engine_sha256', 'fixture_revision']) {
    assert.match(baseline[key] ?? '', /^[a-f0-9]{64}$/, 'Missing or invalid baseline ' + key)
    assert.equal(candidate[key], baseline[key], 'Missing or mismatched ' + key)
  }
  for (const key of ['suite', 'platform', 'model']) {
    assert(typeof baseline[key] === 'string' && baseline[key], 'Missing baseline ' + key)
    assert.equal(candidate[key], baseline[key], 'Mismatched ' + key)
  }
  if (binary) {
    for (const [key, digest] of Object.entries(binaryHashes(binary)))
      assert.equal(candidate[key], digest, 'On-disk mismatch for ' + key)
  }
  const before = rows(baseline), after = rows(candidate)
  assert.equal(after.size, before.size, 'Task coverage changed')
  const metrics = baseline.suite === 'vif-smoke-v1' ? smokeMetrics : agentMetrics
  for (const [key, expected] of before) {
    const actual = after.get(key)
    assert(actual, 'Missing task ' + key)
    for (const field of metrics)
      assert(actual[field] <= expected[field], key + ' regressed on ' + field + ' (' + expected[field] + ' → ' + actual[field] + ')')
  }
  assert.equal(candidate.fixture_revision, fixtureRevision(), 'Current fixture_revision differs from both reports')
  return after.size
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      baseline: { type: 'string' }, binary: { type: 'string' }
    } })
    assert(positionals.length === 1 || (positionals.length === 2 && !values.baseline),
      'Usage: node eval/gate.mjs [--baseline FILE] [--binary FILE] REPORT')
    const result = readReport(positionals.pop())
    const count = gate(readReport(values.baseline ?? positionals[0] ?? reference), result, values.binary)
    console.log('PASS · ' + count + ' results checked individually · launcher, engine and fixtures match')
  } catch (error) {
    console.error('Gate failed: ' + error.message)
    process.exitCode = 1
  }
}
