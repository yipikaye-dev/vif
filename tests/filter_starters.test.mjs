import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {binary, cliTimeout} from './mcp.mjs'

const fixtures = fileURLToPath(new URL('./fixtures/filters/', import.meta.url))
const starters = [
  {match: ['helm', 'list'], args: ['--all-namespaces'], read_only: true},
  {match: ['dbt', 'test'], args: ['--select', 'orders'], read_only: false},
  {match: ['bazel', 'test'], args: ['//...'], read_only: false},
  {match: ['nx', 'test'], args: ['storefront'], read_only: false},
  {match: ['flyctl', 'logs', '--no-tail'], args: ['--app', 'checkout-demo'], read_only: true}
]

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'vif-starters-'))
  t.after(() => rmSync(home, {recursive: true, force: true}))
  const env = {...process.env, HOME: home, PATH: home, VIF_PROJECT_FILTERS: '', VIF_LOG: '', VIF_ROUTE_BYPASS: ''}
  function invoke(args, input = '', status = 0, overrides = {}) {
    // The table is a complete snapshot. A scheduling gap in a pipe can
    // otherwise trigger the intentional 200 ms live-stream passthrough.
    const options = {cwd: home, env: {...env, ...overrides}, timeout: cliTimeout(5000)}
    if (args[0] === 'filter' && input) {
      const file = join(home, 'table.txt')
      writeFileSync(file, input)
      const fd = openSync(file, 'r')
      t.after(() => closeSync(fd))
      options.stdio = [fd, 'pipe', 'pipe']
    } else {
      options.input = input
    }
    const result = spawnSync(binary, args, options)
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stderr.toString() || result.stdout.toString())
    return result
  }
  return {home, invoke}
}

test('filter catalog exposes starter argv prefixes and read-only declarations', t => {
  const {invoke} = sandbox(t)
  const catalog = JSON.parse(invoke(['filter', '--list', '--json']).stdout)
  for (const {match, read_only} of starters) {
    const rows = catalog.filter(row => row.name === match[0])
    assert.equal(rows.length, 1, match[0])
    assert.equal(rows[0].source, 'bundled')
    assert.deepEqual(rows[0].match, match)
    assert.equal(rows[0].read_only, read_only)
  }
})

test('filter --test validates the bundled fixtures from outside the checkout', t => {
  const {invoke} = sandbox(t)
  const report = invoke(['filter', '--test', fixtures]).stdout.toString()
  for (const {match} of starters) assert.ok(report.includes(match[0]), report)
})

test('Helm keeps the header and late troubled releases even when the table exceeds its budget', t => {
  const {invoke} = sandbox(t)
  const releases = Array.from({length: 400}, (_, i) => 'api-' + i + '    prod    deployed    api-3.2.1')
  const raw = ['NAME    NAMESPACE    STATUS    CHART', ...releases,
    'worker    prod    pending-rollback    worker-1.2.0', 'queue    prod    failed    queue-4.0.0'].join('\n') + '\n'
  const {stdout} = invoke(['filter', 'helm'], raw)
  assert.ok(stdout.length <= 8192)
  assert.match(stdout.toString(), /^NAME NAMESPACE STATUS CHART\n/)
  assert.match(stdout.toString(), /worker prod pending-rollback worker-1\.2\.0\nqueue prod failed queue-4\.0\.0\n$/)
})

for (const {match, args} of starters) {
  const [name] = match
  test(name + ' applies the golden filter to a real child and preserves argv and exit code', t => {
    const {home, invoke} = sandbox(t)
    const fixture = file => readFileSync(join(fixtures, name, file))
    const {exit_code, min_reduction_pct} = JSON.parse(fixture('meta.json'))
    const raw = fixture('raw.txt')
    // PATH contains only this stand-in. No package scripts, builds or cloud calls can run.
    const stream = name === 'bazel' ? 'stderr' : 'stdout'
    const cat = stream === 'stderr' ? '/bin/cat >&2' : '/bin/cat'
    writeFileSync(join(home, name), '#!/bin/sh\nprintf "%s\\n" "$@" > argv\n' + cat + '\nexit "$RESULT"\n', {mode: 0o700})
    const run = (argv, overrides) => {
      const result = invoke(['run', '--', ...argv], raw, exit_code, {RESULT: String(exit_code), ...overrides})
      assert.equal(result[stream === 'stderr' ? 'stdout' : 'stderr'].length, 0)
      return result[stream]
    }
    const argv = [...match, ...args]
    const output = run(argv)
    assert.deepEqual(output, fixture('expected.txt'))
    assert.equal(readFileSync(join(home, 'argv'), 'utf8'), argv.slice(1).join('\n') + '\n')
    assert.ok(output.length * 100 <= raw.length * (100 - min_reduction_pct))
    assert.deepEqual(run(argv, {VIF_ROUTE_BYPASS: '1'}), raw)
    assert.deepEqual(run([...match.slice(0, -1), match.at(-1) + '-extra', ...args]), raw)
  })
}
