// Offline evidence checks. Reading a report never executes the recorded commands.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { taskNames } from './fixtures.mjs'
import { readReport, reportTable } from './report.mjs'

const [major, minor] = process.versions.node.split('.').map(Number)
if (!(major > 22 || (major === 22 && minor >= 12)))
  throw Error('Vif evaluation requires Node.js >=22.12. Found ' + process.versions.node + '. See .node-version.')

export const localPlatform = process.platform + '-' + process.arch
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

const specFiles = ['fixtures.mjs', 'run.mjs', 'report.mjs', 'agent.mjs']

export function fixtureRevision() {
  const hash = createHash('sha256')
  for (const file of specFiles) {
    const bytes = readFileSync(new URL(file, import.meta.url))
    // Frame each payload by its repository path and decimal byte length.
    hash.update(`eval/${file}\0${bytes.length}\0`).update(bytes)
  }
  return hash.digest('hex')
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

export function gate(baseline, candidate, binary, { sameBinary = false } = {}) {
  for (const key of ['binary_sha256', 'engine_sha256', 'fixture_revision']) {
    for (const [label, report] of [['baseline', baseline], ['candidate', candidate]])
      assert.match(report[key] ?? '', /^[a-f0-9]{64}$/i, 'Missing or invalid ' + label + ' ' + key)
    if (key === 'fixture_revision')
      assert.equal(candidate[key], baseline[key], 'Mismatched fixture_revision')
    else if (sameBinary)
      assert.equal(candidate[key].toLowerCase(), baseline[key].toLowerCase(), 'Mismatched ' + key + ' (--same-binary)')
  }
  for (const key of ['suite', 'platform', 'model']) {
    assert(typeof baseline[key] === 'string' && baseline[key], 'Missing baseline ' + key)
    assert.equal(candidate[key], baseline[key], 'Mismatched ' + key)
  }
  if (binary) {
    assert.equal(candidate.platform, localPlatform, 'Candidate platform differs from this Node runtime')
    for (const [key, digest] of Object.entries(binaryHashes(binary)))
      assert.equal(candidate[key].toLowerCase(), digest, 'On-disk mismatch for ' + key)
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

const requiredPaths = [
  '.agent/contract.yaml', '.node-version', 'eval/baseline.json', 'eval/gate.mjs', 'eval/gate.test.mjs',
  'eval/docs.test.mjs', 'docs/facts.json', ...specFiles.map(file => 'eval/' + file)
]
const root = fileURLToPath(new URL('../', import.meta.url))

// Accept the contract's flat block and inline path lists without a YAML runtime.
// A local contract can extend the minimum set, never remove its own protection.
function protectedPaths(options) {
  const pins = [options['contract-sha256'], process.env.EVAL_CONTRACT_SHA256]
    .filter(pin => pin !== undefined)
  let bytes
  try {
    bytes = readFileSync(join(root, '.agent/contract.yaml'))
  } catch (err) {
    if (err.code === 'ENOENT' && !pins.length) return requiredPaths
    throw err
  }
  for (const pin of pins) {
    assert.match(pin, /^[0-9a-f]{64}$/i, 'Invalid contract SHA-256 pin')
    assert.equal(sha(bytes), pin.toLowerCase(), 'Contract SHA-256 mismatch')
  }
  const lines = bytes.toString('utf8').split(/\r?\n/).map(line => line.replace(/(^|\s)#.*$/, '').trimEnd()).filter(Boolean)
  const sections = lines.filter(line => /^\s*['"]?protected_acceptance['"]?\s*:/.test(line))
  assert(sections.length === 1 && sections[0] === 'protected_acceptance:',
    'Expected exactly one top-level protected_acceptance: section in .agent/contract.yaml')
  const fields = []
  for (let i = lines.indexOf(sections[0]) + 1; lines[i]?.startsWith(' '); i++) fields.push(lines[i])
  const keys = lines.filter(line => /^\s*['"]?protected_paths['"]?\s*:/.test(line))
  assert(keys.length === 1 && fields.includes(keys[0]) && keys[0].startsWith('  protected_paths:'),
    'Expected one protected_paths: key indented two spaces under protected_acceptance:')
  const value = keys[0].slice('  protected_paths:'.length).trim()
  const paths = []
  if (value) {
    assert(value.startsWith('[') && value.endsWith(']'), 'Expected a protected_paths list')
    paths.push(...value.slice(1, -1).split(',').map(item => item.trim()))
  } else {
    for (const line of fields.slice(fields.indexOf(keys[0]) + 1)) {
      const item = /^ +- +(.+)$/.exec(line)
      if (!item) break
      paths.push(item[1])
    }
  }
  assert(paths.length, 'Empty protected_paths list')
  const all = new Set(requiredPaths)
  for (const entry of paths) {
    const path = entry.replace(/^(['"])(.*)\1$/, '$2')
    assert(/^[a-zA-Z0-9_.-][a-zA-Z0-9_./ -]*$/.test(path) && !path.split('/').includes('..'),
      'Invalid repository-relative protected path: ' + entry)
    all.add(path)
  }
  return [...all]
}

function checkProtectedPaths(options) {
  const allow = options['allow-protected-changes']
  if (allow) console.log('allow_protected_changes: true')
  const paths = ['--no-renames', '--', ...protectedPaths(options)]
  const git = args => {
    const result = spawnSync('git', ['--literal-pathspecs', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' }
    })
    if (result.error && result.error.code !== 'ENOENT') throw result.error
    return result
  }
  const checked = (...args) => {
    const result = git(args)
    if (result.status !== 0) throw Error('Cannot verify protected paths: ' + result.stderr.trim())
    return result.stdout.trimEnd()
  }

  const probe = git(['rev-parse', '--is-inside-work-tree'])
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    if (probe.status && !probe.stderr.startsWith('fatal: not a git repository'))
      throw Error('Cannot verify Git checkout: ' + probe.stderr.trim())
    assert(options.base === undefined, 'Cannot resolve --base outside a Git checkout')
    assert(options['allow-no-git'], 'Git checkout required. Use --allow-no-git for a source archive.')
    console.log('allow_no_git: true')
    return
  }

  let ref = options.base
  if (ref === undefined) {
    const remote = git(['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'])
    assert.equal(remote.status, 0, 'No verified origin/main. Pass --base with the pre-loop commit.')
    ref = 'refs/remotes/origin/main'
  }
  const revision = git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
  assert(ref && revision.status === 0, 'Invalid --base ref: ' + ref)
  const base = revision.stdout.trim()
  const ancestry = git(['merge-base', '--is-ancestor', base, 'HEAD'])
  assert.equal(ancestry.status, 0, '--base must be a verified ancestor of HEAD: ' + ref)
  // Porcelain includes both index and working tree, even when they cancel out.
  const status = checked('status', '--porcelain=v1', '--untracked-files=all', ...paths)
  const committed = checked('diff', '--name-only', base + '..HEAD', ...paths)
  if (status || committed) {
    const detail = [status, committed && 'Committed since ' + ref + ':\n' + committed].filter(Boolean).join('\n')
    if (!allow) throw Error('Protected paths changed. Use --allow-protected-changes only for approved edits.\n' + detail)
    console.log(detail)
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      baseline: { type: 'string' }, binary: { type: 'string' }, base: { type: 'string' },
      'same-binary': { type: 'boolean' }, 'allow-protected-changes': { type: 'boolean' },
      'allow-no-git': { type: 'boolean' }, 'contract-sha256': { type: 'string' }
    } })
    assert(positionals.length === 1 || (positionals.length === 2 && !values.baseline),
      'Usage: node eval/gate.mjs [--baseline FILE] (--binary FILE | --same-binary) [--base REF] ' +
      '[--contract-sha256 HEX] [--allow-protected-changes] [--allow-no-git] REPORT')
    checkProtectedPaths(values)
    assert(values.binary || (values.binary === undefined && values['same-binary']),
      'Require --binary FILE to verify both candidate executables, or --same-binary for exact report comparison')
    const result = readReport(positionals.pop())
    const count = gate(readReport(values.baseline ?? positionals[0] ?? reference), result, values.binary, { sameBinary: values['same-binary'] })
    console.log('PASS · ' + count + ' results checked individually · fixtures match' +
      (values.binary ? ' · candidate launcher and engine verified on disk' : '') +
      (values['same-binary'] ? ' · same pair as baseline' : ''))
  } catch (error) {
    console.error('Gate failed: ' + error.message)
    process.exitCode = 1
  }
}
