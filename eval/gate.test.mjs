import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { binary, cliTimeout } from '../tests/mcp.mjs'

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function checkout(t) {
  // Never exercise baseline writes or journal appends against the real checkout.
  const cwd = mkdtempSync(join(tmpdir(), 'vif gate '))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  mkdirSync(join(cwd, 'eval'))
  for (const name of ['agent', 'fixtures', 'gate', 'report', 'run'])
    copyFileSync(new URL('./' + name + '.mjs', import.meta.url), join(cwd, 'eval', name + '.mjs'))
  copyFileSync(new URL('../CMakeLists.txt', import.meta.url), join(cwd, 'CMakeLists.txt'))
  const launcher = join(cwd, 'vif')
  symlinkSync(binary, launcher)
  writeFileSync(join(cwd, 'vifd'), 'decoy next to the symlink')
  const invoke = (script, ...args) => {
    const r = spawnSync(process.execPath, ['eval/' + script + '.mjs', ...args], {
      cwd, encoding: 'utf8', timeout: cliTimeout(45000),
      env: {PATH: process.env.PATH, HOME: cwd, VIF_NO_AUTO_UPDATE: '1', DO_NOT_TRACK: '1'}
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null, r.stderr)
    return r
  }
  const baseline = join(cwd, 'eval', 'baseline.json')
  const report = join(cwd, 'report.json')
  const gate = (...args) => invoke('gate', '--baseline', baseline, ...args, report)
  return {cwd, launcher, report, baseline, invoke, gate}
}

test('offline gate checks real launcher and engine hashes, task results and journal integrity', async t => {
  const {cwd, launcher, report, baseline, invoke, gate} = checkout(t)
  const dir = join(cwd, '.agent'), journal = join(dir, 'journal.jsonl')
  const ordinary = invoke('run', '--smoke', '--task', 'code', '--binary', launcher)
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert(!existsSync(dir))
  assert(!existsSync(baseline))

  mkdirSync(dir)
  const run = invoke('run', '--smoke', '--suite', 'agent', '--binary', launcher,
    '--out', report, '--write-baseline', '--baseline', baseline)
  assert.equal(run.status, 0, run.stderr)
  const before = readFileSync(baseline, 'utf8')
  const original = readFileSync(report, 'utf8')
  for (const record of [JSON.parse(original), JSON.parse(before)]) {
    assert.equal(record.binary_sha256, hash(binary))
    assert.equal(record.engine_sha256, hash(join(dirname(realpathSync(binary)), 'vifd')))
    assert.match(record.fixture_revision, /^[0-9a-f]{64}$/)
    assert.equal(record.platform, process.platform + '-' + process.arch)
    assert.equal(record.model, 'offline')
    assert.equal(record.complete, true)
    assert.equal(record.runs.length, 8)
    assert(record.runs.every(row => row.pass === true && row.queries > 0))
  }
  for (const ok of [gate(), gate('--binary', launcher)]) assert.equal(ok.status, 0, ok.stderr)
  const first = readFileSync(journal, 'utf8')
  assert.equal(first.trim().split('\n').length, 1)

  const lone = join(cwd, 'orphan', 'vif')
  mkdirSync(dirname(lone))
  copyFileSync(binary, lone)
  assert(gate('--binary', lone).status > 0)
  const failed = invoke('run', '--smoke', '--binary', lone, '--suite', 'agent', '--write-baseline')
  assert(failed.status > 0)
  assert.equal(readFileSync(baseline, 'utf8'), before)
  const log = readFileSync(journal, 'utf8')
  assert(log.startsWith(first))
  const events = log.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events.length, 2)
  assert.equal(events[0].evidence.complete, true)
  assert.equal(events[1].evidence.complete, false)
  for (const event of events) {
    assert.equal(event.type, 'experiment')
    assert(Number.isFinite(Date.parse(event.ts)))
    for (const key of ['commit', 'evidence', 'invalidated_when']) assert(Object.hasOwn(event, key))
  }

  // Independent candidate copies let all negative cases share the same offline run.
  async function rejects(label, change) {
    await t.test(label, () => {
      const candidate = JSON.parse(original)
      change(candidate)
      writeFileSync(report, JSON.stringify(candidate))
      const r = gate()
      assert(r.status > 0, r.stdout + r.stderr)
    })
  }
  await rejects('one extra query despite fewer total queries', ({runs}) => {
    const code = runs.find(row => row.task === 'code')
    assert(code.queries >= 3)
    code.queries -= 2
    runs.find(row => row.task === 'logs').queries++
  })
  await rejects('one larger response despite fewer total bytes', ({runs}) => {
    runs[0].output_bytes -= 2
    runs[1].output_bytes++
  })
  await rejects('failed task', r => { r.runs[0].pass = false })
  await rejects('missing task', r => { r.runs.pop() })
  await rejects('duplicate task', r => { r.runs[0] = r.runs[1] })
  await rejects('incomplete report', r => { r.complete = false })
  await rejects('different platform', r => { r.platform = 'another-platform' })
  await rejects('different model', r => { r.model = 'another-model' })
  for (const key of ['binary_sha256', 'engine_sha256', 'fixture_revision']) {
    await rejects('missing ' + key, r => { delete r[key] })
    await rejects('mismatched ' + key, r => { r[key] = '0'.repeat(64) })
  }
  await t.test('local fixture edits invalidate two otherwise identical reports', () => {
    writeFileSync(report, original)
    const file = join(cwd, 'eval', 'fixtures.mjs')
    const source = readFileSync(file, 'utf8')
    assert(source.includes('Legacy policy for v'))
    writeFileSync(file, source.replace('Legacy policy for v', 'Another policy for v'))
    const result = gate()
    assert(result.status > 0)
    assert.match(result.stderr, /fixture_revision/)
  })
  assert.equal(readFileSync(baseline, 'utf8'), before)
})
