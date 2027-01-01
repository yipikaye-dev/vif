import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { binary, cliTimeout } from '../tests/mcp.mjs'
import { sameExperiment } from './report.mjs'

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const contract = `version: 1
protected_acceptance:
  protected_paths:
    - eval/extra-check.mjs
`

function denied(result, reason) {
  assert(result.status > 0, result.stdout + result.stderr)
  assert.match(result.stderr, reason)
}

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
  const invokeWithEnv = (env, script, ...args) => {
    const r = spawnSync(process.execPath, ['eval/' + script + '.mjs', ...args], {
      cwd, encoding: 'utf8', timeout: cliTimeout(45000),
      env: {PATH: process.env.PATH, HOME: cwd, VIF_NO_AUTO_UPDATE: '1', DO_NOT_TRACK: '1',
        GIT_CEILING_DIRECTORIES: dirname(realpathSync(cwd)), GIT_CONFIG_NOSYSTEM: '1', ...env}
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null, r.stderr)
    return r
  }
  const invoke = (...args) => invokeWithEnv({}, ...args)
  const baseline = join(cwd, 'eval', 'baseline.json')
  const report = join(cwd, 'report.json')
  const compare = (ref, ...args) => invoke('gate', '--baseline', ref, ...args, report)
  const gate = (...args) => compare(baseline, ...args)
  const verify = (...args) => gate('--binary', launcher, ...args)
  const pinned = (digest, ...args) => invokeWithEnv({EVAL_CONTRACT_SHA256: digest},
    'gate', '--baseline', baseline, '--binary', launcher, ...args, report)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', env: {HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1'}
  }).trim()
  return {cwd, launcher, report, baseline, invoke, invokeWithEnv, compare, gate, verify, pinned, git}
}

test('offline gate checks real launcher and engine hashes, task results and journal integrity', async t => {
  const {cwd, launcher, report, baseline, invoke, invokeWithEnv, compare, gate, verify, pinned, git} = checkout(t)
  const dir = join(cwd, '.agent'), journal = join(dir, 'journal.jsonl')
  const ordinary = invoke('run', '--smoke', '--task', 'code', '--binary', launcher)
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert(!existsSync(dir))
  assert(!existsSync(baseline))

  mkdirSync(dir)
  const policy = join(dir, 'contract.yaml')
  writeFileSync(policy, contract)
  const run = invoke('run', '--smoke', '--suite', 'agent', '--binary', launcher,
    '--out', report, '--write-baseline', '--baseline', baseline)
  assert.equal(run.status, 0, run.stderr)
  const before = readFileSync(baseline, 'utf8')
  const original = readFileSync(report, 'utf8')
  const frames = ['fixtures', 'run', 'report', 'agent'].flatMap(name => {
    const path = 'eval/' + name + '.mjs'
    const bytes = readFileSync(join(cwd, path))
    return [Buffer.from(path + '\0' + bytes.length + '\0'), bytes]
  })
  const revision = createHash('sha256').update(Buffer.concat(frames)).digest('hex')
  for (const record of [JSON.parse(original), JSON.parse(before)]) {
    assert.equal(record.binary_sha256, hash(binary))
    assert.equal(record.engine_sha256, hash(join(dirname(realpathSync(binary)), 'vifd')))
    assert.match(record.fixture_revision, /^[0-9a-f]{64}$/)
    assert.equal(record.fixture_revision, revision)
    assert.equal(record.platform, process.platform + '-' + process.arch)
    assert.equal(record.model, 'offline')
    assert.equal(record.complete, true)
    assert.equal(record.runs.length, 8)
    assert(record.runs.every(row => row.pass === true && row.queries > 0))
  }
  await t.test('source archives need explicit approval and candidate verification', () => {
    denied(verify(), /--allow-no-git/)
    denied(verify('--allow-protected-changes'), /--allow-no-git/)
    denied(gate('--allow-no-git'), /--binary/)
    for (const ok of [verify('--allow-no-git'), gate('--allow-no-git', '--same-binary')])
      assert.equal(ok.status, 0, ok.stderr)
  })
  const first = readFileSync(journal, 'utf8')
  assert.equal(first.trim().split('\n').length, 1)
  const repeat = () => invoke('run', '--smoke', '--suite', 'agent', '--binary', launcher)
  const repeated = repeat()
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(readFileSync(journal, 'utf8'), first, 'deduplicate consecutive identical successes')

  const lone = join(cwd, 'orphan', 'vif')
  mkdirSync(dirname(lone))
  copyFileSync(binary, lone)
  denied(gate('--allow-no-git', '--binary', lone), /vifd|ENOENT/)
  denied(gate('--allow-no-git', '--same-binary', '--binary', lone), /vifd|ENOENT/)
  const fail = () => invoke('run', '--smoke', '--binary', lone, '--suite', 'agent', '--write-baseline')
  assert(fail().status > 0)
  assert.equal(readFileSync(baseline, 'utf8'), before)
  const log = readFileSync(journal, 'utf8')
  assert(fail().status > 0)
  assert.equal(readFileSync(journal, 'utf8'), log, 'deduplicate consecutive identical failures')
  assert(log.startsWith(first))
  const events = log.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events.length, 2)
  assert.equal(events[0].evidence.complete, true)
  assert.deepEqual(events[0].evidence.results, JSON.parse(original).runs)
  assert.equal(events[1].evidence.complete, false)
  for (const event of events) {
    assert.equal(event.type, 'experiment')
    assert(Number.isFinite(Date.parse(event.ts)))
    assert.equal(typeof event.summary, 'string')
    assert(event.summary.trim().length > 0)
    for (const key of ['commit', 'evidence', 'invalidated_when']) assert(Object.hasOwn(event, key))
  }
  assert(!sameExperiment(dir, events[0]), 'an earlier match must not suppress the next success')
  const recovered = repeat()
  assert.equal(recovered.status, 0, recovered.stderr)
  const recoveryLog = readFileSync(journal, 'utf8')
  assert(recoveryLog.startsWith(log))
  assert.equal(recoveryLog.trim().split('\n').length, 3, 'record recovery after a failure')
  assert.equal(JSON.parse(recoveryLog.slice(log.length)).evidence.passed, 8)
  await t.test('journal deduplication compares the full key, ignoring timestamps and prose', () => {
    const event = events[0]
    assert(sameExperiment(dir, {...event, ts: 'other', summary: 'Different description'}))
    assert(!sameExperiment(dir, {...event, type: 'state'}))
    assert(!sameExperiment(dir, {...event, commit: 'a'.repeat(40)}))
    for (const key of ['binary_sha256', 'engine_sha256', 'fixture_revision', 'passed', 'failed']) {
      const value = key === 'passed' ? 7 : key === 'failed' ? ['code'] : 'a'.repeat(64)
      assert(!sameExperiment(dir, {...event, evidence: {...event.evidence, [key]: value}}), key)
    }
    for (const [field, next] of Object.entries({
      suite: 'other', model: 'model-b', platform: 'platform-b', complete: false,
      attempts: 1, error: 'ENOENT', requested_suite: 'core', requested_task: 'logs'
    })) {
      assert(!sameExperiment(dir, {...event, evidence: {...event.evidence, [field]: next}}), field)
    }
    for (const field of ['queries', 'output_bytes']) {
      const changed = JSON.parse(first)
      changed.evidence.results[0][field]++
      assert(!sameExperiment(dir, changed), field)
    }
  })
  await t.test('different single-task outcomes stay distinct and --no-journal suppresses appends', () => {
    const single = (task, ...args) => invoke('run', '--smoke', '--task', task, '--binary', launcher, ...args)
    const quiet = single('code', '--no-journal')
    assert.equal(quiet.status, 0, quiet.stderr)
    denied(invoke('run', '--smoke', '--binary', lone, '--no-journal'), /vifd|ENOENT/)
    assert.equal(readFileSync(journal, 'utf8'), recoveryLog)
    for (const task of ['code', 'logs']) {
      const trial = single(task)
      assert.equal(trial.status, 0, trial.stderr)
    }
    const updated = readFileSync(journal, 'utf8')
    assert(updated.startsWith(recoveryLog))
    const entries = updated.slice(recoveryLog.length).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(entries.map(e => e.evidence.results.map(r => r.task)), [['code'], ['logs']])
  })

  git('init', '-q')
  writeFileSync(join(cwd, 'eval', 'docs.test.mjs'), '// Documentation checks\n')
  mkdirSync(join(cwd, 'docs'))
  writeFileSync(join(cwd, 'docs', 'facts.json'), '{}\n')
  writeFileSync(join(cwd, '.node-version'), '22.12.0\n')
  git('add', 'eval', 'docs/facts.json', '.agent/contract.yaml', '.node-version')
  git('commit', '-qm', 'Fixture')
  const base = git('rev-parse', 'HEAD')
  await t.test('a Git checkout without origin/main must supply an explicit review base', () => {
    denied(verify(), /--base/)
    denied(verify('--allow-protected-changes', '--allow-no-git'), /--base/)
    const local = verify('--base', base)
    assert.equal(local.status, 0, local.stderr)
  })
  git('update-ref', 'refs/remotes/origin/main', base)
  denied(gate(), /--binary/)
  for (const ok of [verify(), gate('--same-binary'), verify('--same-binary')])
    assert.equal(ok.status, 0, ok.stderr)
  await t.test('the gate requires Node 22.12 or newer', () => {
    const withNode = version => {
      const code = `Object.defineProperty(process.versions, 'node', {value: '${version}'})`
      return invokeWithEnv({NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(code)},
        'gate', '--binary', launcher, report)
    }
    denied(withNode('22.11.9'), /22\.12/)
    const supported = withNode('22.12.0')
    assert.equal(supported.status, 0, supported.stderr)
  })
  await t.test('the explicit base and origin/main must be ancestors even with approval', () => {
    // Identical trees on two branches yield an empty diff despite divergent histories.
    const divergent = git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'Divergent review')
    git('update-ref', 'refs/heads/divergent', divergent)
    git('commit', '--allow-empty', '-qm', 'New candidate')
    denied(verify('--base', 'divergent'), /ancestor/i)
    denied(verify('--base', 'divergent', '--allow-protected-changes'), /ancestor/i)
    git('update-ref', 'refs/remotes/origin/main', divergent)
    try {
      denied(verify(), /ancestor/i)
      denied(verify('--allow-protected-changes'), /ancestor/i)
    } finally {
      git('update-ref', 'refs/remotes/origin/main', base)
    }
  })

  const other = join(cwd, 'other-reference.json')
  const reference = (change, ...args) => {
    const ref = JSON.parse(before)
    change(ref)
    writeFileSync(other, JSON.stringify(ref))
    return compare(other, ...args)
  }
  const alternate = key => r => { r[key] = createHash('sha256').update(key).digest('hex') }
  const hashes = ['binary_sha256', 'engine_sha256']
  await t.test('a foreign platform can be compared offline but cannot attest local executables', () => {
    const platform = process.platform + '-' + (process.arch === 'arm64' ? 'x64' : 'arm64')
    writeFileSync(report, JSON.stringify({...JSON.parse(original), platform}))
    try {
      const replay = reference(r => { r.platform = platform }, '--same-binary')
      assert.equal(replay.status, 0, replay.stderr)
      denied(compare(other, '--binary', launcher), /platform/i)
      denied(compare(other, '--binary', launcher, '--same-binary'), /platform/i)
    } finally {
      writeFileSync(report, original)
    }
  })
  await t.test('a new build can pass against a previous build while verifying both installed files', () => {
    const different = r => hashes.forEach(key => alternate(key)(r))
    const checked = reference(different, '--binary', launcher)
    assert.equal(checked.status, 0, checked.stderr)
    denied(compare(other, '--same-binary', '--binary', launcher), /binary_sha256/)
    for (const key of hashes) {
      const singleChange = reference(alternate(key), '--binary', launcher)
      assert.equal(singleChange.status, 0, singleChange.stderr)
      denied(compare(other, '--same-binary'), new RegExp(key))
      denied(reference(r => { delete r[key] }, '--binary', launcher), new RegExp(key))
      denied(reference(r => { r[key] = 'z'.repeat(64) }, '--binary', launcher), new RegExp(key))
    }
  })

  // Independent candidate copies let all negative cases share the same offline run.
  async function rejects(label, change, reason, ...args) {
    await t.test(label, () => {
      const candidate = JSON.parse(original)
      change(candidate)
      writeFileSync(report, JSON.stringify(candidate))
      denied(args.length ? gate(...args) : verify(), reason)
    })
  }
  await rejects('one extra query despite fewer total queries', ({runs}) => {
    const code = runs.find(row => row.task === 'code')
    assert(code.queries >= 3)
    code.queries -= 2
    runs.find(row => row.task === 'logs').queries++
  }, /logs regressed on queries/)
  await rejects('one larger response despite fewer total bytes', ({runs}) => {
    runs[0].output_bytes -= 2
    runs[1].output_bytes++
  }, /regressed on output_bytes/)
  await rejects('failed task', r => { r.runs[0].pass = false }, /failed task/i)
  await rejects('missing task', r => { r.runs.pop() }, /exactly one result/i)
  await rejects('duplicate task', r => { r.runs[0] = r.runs[1] }, /exactly one result/i)
  await rejects('incomplete report', r => { r.complete = false }, /incomplete report/i)
  await rejects('different suite', r => { r.suite = 'other-suite' }, /suite/)
  await rejects('different platform', r => { r.platform = 'another-platform' }, /platform/)
  await rejects('different model', r => { r.model = 'another-model' }, /model/)
  for (const key of hashes) {
    await rejects('missing ' + key, r => { delete r[key] }, new RegExp(key))
    await rejects('invalid ' + key, r => { r[key] = 'z'.repeat(64) }, new RegExp(key))
    await rejects('strict mismatch for ' + key, alternate(key), new RegExp(key), '--same-binary')
    await rejects('on-disk mismatch for ' + key, alternate(key), new RegExp(key), '--binary', launcher)
  }
  await rejects('missing fixture_revision', r => { delete r.fixture_revision }, /fixture_revision/)
  await rejects('mismatched fixture_revision', r => { r.fixture_revision = '0'.repeat(64) }, /fixture_revision/)
  writeFileSync(report, original)
  const protectedChange = (...args) => {
    denied(verify(...args), /--allow-protected-changes/)
    const allowed = verify('--allow-protected-changes', ...args)
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.match(allowed.stdout, /allow_protected_changes: true/)
  }
  await t.test('Git protection covers unstaged, staged and untracked evaluation files', () => {
    writeFileSync(policy, contract.replace('version: 1', 'version: 2'))
    protectedChange()
    git('add', '.agent/contract.yaml')
    protectedChange()
    // Working copy matches HEAD but the index still contains a different version.
    writeFileSync(policy, contract)
    protectedChange()
    git('add', '.agent/contract.yaml')
    const untracked = join(cwd, 'eval', 'gate.test.mjs')
    writeFileSync(untracked, '// New gate tests\n')
    protectedChange()
    rmSync(untracked)
    const restored = verify()
    assert.equal(restored.status, 0, restored.stderr)
  })
  await t.test('a nonexistent base is never treated as an empty diff', () => {
    const ref = 'no-such-reference'
    denied(verify('--base', ref), /base|reference|revision/i)
    denied(verify('--base', ref, '--allow-protected-changes'), /base|reference|revision/i)
  })
  await t.test('the contract rejects duplicate sections and nested path lists even with approval', () => {
    try {
      writeFileSync(policy, contract + 'protected_acceptance:\n  protected_paths: [eval/run.mjs]\n')
      denied(verify('--allow-protected-changes'), /protected_acceptance/)
      writeFileSync(policy, 'protected_acceptance:\n  nested:\n    protected_paths: [eval/run.mjs]\n')
      denied(verify('--allow-protected-changes'), /protected_paths/)
    } finally {
      writeFileSync(policy, contract)
    }
  })
  await t.test('documentation and Node version are protected independently of the fixture digest', () => {
    for (const file of ['eval/docs.test.mjs', 'docs/facts.json', '.node-version']) {
      const path = join(cwd, file)
      const source = readFileSync(path, 'utf8')
      try {
        writeFileSync(path, source + '\n')
        protectedChange()
      } finally {
        writeFileSync(path, source)
      }
    }
  })
  await t.test('shifting bytes between adjacent files invalidates the fixture digest', () => {
    const left = join(cwd, 'eval', 'fixtures.mjs')
    const right = join(cwd, 'eval', 'run.mjs')
    const a = readFileSync(left), b = readFileSync(right)
    assert.equal(a.at(-1), 10)
    try {
      writeFileSync(left, a.subarray(0, -1))
      writeFileSync(right, Buffer.concat([a.subarray(-1), b]))
      denied(verify('--allow-protected-changes'), /fixture_revision/)
    } finally {
      writeFileSync(left, a)
      writeFileSync(right, b)
    }
  })
  for (const [file, from, to] of [
    ['fixtures.mjs', 'Legacy policy for v', 'Another policy for v'],
    ['run.mjs', "pattern: '/v3/exports/:id'", "pattern: '/v4/exports/:id'"],
    ['agent.mjs', '\n', '\r\n'],
    ['report.mjs', '\n', '\r\n']
  ]) {
    await t.test(file + ' edits invalidate two otherwise identical reports even with Git approval', () => {
      const path = join(cwd, 'eval', file)
      const source = readFileSync(path, 'utf8')
      assert(source.includes(from))
      try {
        writeFileSync(path, source.replace(from, to))
        denied(verify(), /--allow-protected-changes/)
        denied(verify('--allow-protected-changes'), /fixture_revision/)
      } finally {
        writeFileSync(path, source)
      }
    })
  }
  await t.test('committed protected changes are compared with origin/main or the explicit base', () => {
    // This file is protected only by the local contract, not the built-in list.
    const extra = 'eval/extra-check.mjs'
    writeFileSync(join(cwd, extra), '// Added after origin/main\n')
    protectedChange()
    git('add', extra)
    git('commit', '-qm', 'Change a protected file')
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
    protectedChange()
    const same = verify('--base', 'HEAD')
    assert.equal(same.status, 0, same.stderr)
    // Once origin/main catches up, only an explicit older base detects the edit.
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    const clean = verify()
    assert.equal(clean.status, 0, clean.stderr)
    protectedChange('--base', base)
  })
  await t.test('a checkout without a private contract protects the built-in paths', () => {
    git('rm', '-q', '.agent/contract.yaml')
    git('commit', '-qm', 'Use the built-in protection list')
    const clean = verify('--base', 'HEAD')
    assert.equal(clean.status, 0, clean.stderr)
    const path = join(cwd, 'eval', 'gate.test.mjs')
    writeFileSync(path, '// Untracked protected file\n')
    denied(verify('--base', 'HEAD', '--allow-no-git'), /--allow-protected-changes/)
    rmSync(path)
  })
  await t.test('optional CLI and environment pins verify an ignored contract independently', () => {
    mkdirSync(join(cwd, '.git', 'info'), {recursive: true})
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '/.agent/\n')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    const digest = createHash('sha256').update(contract).digest('hex')
    denied(verify('--contract-sha256', digest), /contract/i)
    writeFileSync(policy, contract)
    assert.equal(git('check-ignore', '.agent/contract.yaml'), '.agent/contract.yaml')
    for (const ok of [verify(), verify('--contract-sha256', digest), pinned(digest),
      pinned(digest, '--contract-sha256', digest)])
      assert.equal(ok.status, 0, ok.stderr)
    writeFileSync(policy, contract + '# Local edit\n')
    assert.equal(git('status', '--porcelain', '--', '.agent/contract.yaml'), '')
    const current = hash(policy)
    denied(verify('--contract-sha256', digest), /contract/i)
    denied(pinned(digest), /contract/i)
    denied(pinned(current, '--contract-sha256', digest, '--allow-protected-changes'), /contract/i)
    denied(pinned(digest, '--contract-sha256', current, '--allow-protected-changes'), /contract/i)
    const accepted = pinned(current)
    assert.equal(accepted.status, 0, accepted.stderr)
  })
  assert.equal(readFileSync(baseline, 'utf8'), before)
})
