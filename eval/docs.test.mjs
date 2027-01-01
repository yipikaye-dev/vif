import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {cliTimeout} from '../tests/mcp.mjs'
import {fixtureRevision} from './gate.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(join(root, file), 'utf8')
const facts = JSON.parse(read('docs/facts.json'))
const readme = read('README.md')
const guide = read('docs/queries.md')
const installer = read('packaging/install.sh')
const binary = resolve(process.env.VIF_BIN || join(root, 'build/vif'))
function nativeChecks(available, env) {
  if (available) return {}
  assert(env.VIF_REQUIRE_BINARY !== '1', 'VIF_REQUIRE_BINARY=1 requires a built Vif binary')
  assert(!env.VIF_BIN, 'VIF_BIN points to a missing executable')
  return {skip: 'build/vif not built'}
}
const native = nativeChecks(existsSync(binary), process.env)

test('only an optional, unconfigured build can skip native documentation checks', () => {
  assert.ok(nativeChecks(false, {}).skip)
  assert.throws(() => nativeChecks(false, {VIF_REQUIRE_BINARY: '1'}), /VIF_REQUIRE_BINARY=1/)
  assert.throws(() => nativeChecks(false, {VIF_BIN: 'missing'}), /VIF_BIN/)
  assert.ok(!nativeChecks(true, {VIF_REQUIRE_BINARY: '1'}).skip)
})

// Test the actual launcher with no inherited credentials, configuration or workers.
function freshCLI(t) {
  const home = mkdtempSync(join(tmpdir(), 'vif-docs-'))
  t.after(() => rmSync(home, {recursive: true, force: true}))
  return (args, env = {}) => execFileSync(binary, args, {
    cwd: home, encoding: 'utf8', timeout: cliTimeout(5000),
    env: {HOME: home, PATH: process.env.PATH, VIF_NO_DAEMON: '1', VIF_NO_AUTO_UPDATE: '1', ...env}
  })
}

test('release metadata and canonical links agree with docs/facts.json', () => {
  const {version, urls} = facts
  assert.equal(execFileSync('sh', ['packaging/version.sh'], {cwd: root, encoding: 'utf8'}).trim(), version)
  assert.equal(installer.match(/^version=(.+)$/m)?.[1], version)
  assert.equal(read('packaging/vif.rb').match(/^  version "(.+)"$/m)?.[1], version)
  assert.equal(readme.match(/^Vif (\S+) is /m)?.[1], version)
  assert.ok(guide.startsWith('# vif v' + version + ' '))
  assert.ok(readme.includes('[v' + version + ' release files](' + urls.releases + ')'))
  assert.ok(readme.includes('](' + urls.docs + ')'))
  assert.ok(readme.includes('](' + urls.installer + ')'))
  assert.ok(guide.includes(urls.manifest))
  for (const doc of [readme, guide])
    assert.ok(doc.includes("curl -fsSL -H 'DNT: 1' " + urls.installer + ' | DO_NOT_TRACK=1 sh'))
})

test('documented smoke suite, task count and fixture revision match the complete reference', () => {
  const baseline = JSON.parse(read('eval/baseline.json'))
  assert.equal(baseline.complete, true)
  assert.equal(new Set(baseline.runs.map(run => run.task)).size, baseline.runs.length)
  assert.match(baseline.fixture_revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(facts.baseline, {
    suite: baseline.suite, task_count: baseline.runs.length, fixture_revision: baseline.fixture_revision
  })
})

test('the documented fixture revision matches the live evaluation files', () => {
  assert.equal(facts.baseline.fixture_revision, fixtureRevision(), 'Live evaluation files differ from docs/facts.json')
})

// Capture code examples and help alternatives, including "vif run ... | vif bypass ...".
function commands(text) {
  const matches = text.matchAll(/(?:^|\|\s+|`|\$\(|\.\/(?:build\/)?)vif[ \t]+([a-z][\w-]*)\b/gm)
  return [...new Set(Array.from(matches, m => m[1]))].sort()
}

test('README examples cover primary commands and use known CLI names', () => {
  const examples = commands(readme)
  assert.ok(facts.primary_commands.length)
  for (const name of facts.primary_commands) assert.ok(examples.includes(name), 'missing example for vif ' + name)
  for (const name of examples) assert.ok(facts.commands.includes(name), 'unknown example vif ' + name)
})

test('the built version and full command catalog agree with docs/facts.json', native, t => {
  const vif = freshCLI(t)
  assert.equal(vif(['--version']).trim(), 'vif ' + facts.version)
  assert.deepEqual(commands(vif(['--help'])), [...facts.commands].sort())
})

test('manual and hosted consent defaults and opt-outs stay distinct', () => {
  const {source_manual, hosted, opt_out_env, opt_out_command} = facts.telemetry
  assert.deepEqual(source_manual, {enabled: false, auto_bugreport: false})
  assert.deepEqual(hosted, {enabled: true, install_ping: true, auto_bugreport: true,
    mode: 'heartbeat', heartbeat_interval_seconds: 300})
  assert.deepEqual(opt_out_env, {DO_NOT_TRACK: '1', VIF_NO_TELEMETRY: '1', VIF_AUTO_BUGREPORT: '0'})
  assert.equal(opt_out_command, 'vif telemetry off')
  const comments = installer.split('\n').filter(line => line.startsWith('# ')).join('\n')
  for (const [file, text] of [['README.md', readme], ['docs/queries.md', guide], ['packaging/install.sh', comments]]) {
    const doc = text.replace(/^# /gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '').replace(/\s+/g, ' ')
    assert.match(doc, /Source builds and manual installs.{0,90}leave remote telemetry and automatic failure snapshots off by default/, file)
    assert.match(doc, /hosted one-line installer.{0,90}sends an install ping and enables 5-minute heartbeat telemetry, local (failure )?snapshots and redacted automatic failure summaries by default/, file)
    assert.ok(text.includes(facts.urls.installer), file)
    for (const [name, value] of Object.entries(opt_out_env))
      assert.ok(doc.includes(name + '=' + value + ' '), file + ' missing opt-out ' + name)
    assert.ok(doc.includes(opt_out_command + ' stops remote reporting'), file)
  }
  assert.doesNotMatch(installer.replace(/^#.*$/gm, ''), /\btelemetry\b|VIF_POSTHOG_KEY|VIF_AUTO_BUGREPORT/)
})

test('fresh CLI consent and heartbeat defaults agree with the documented policy', native, t => {
  const vif = freshCLI(t)
  const status = env => JSON.parse(vif(['telemetry', 'status'], env))
  const {enabled, auto_bugreport, mode, heartbeat_interval_seconds} = status()
  const {source_manual, hosted, opt_out_env} = facts.telemetry
  assert.deepEqual({enabled, auto_bugreport}, source_manual)
  assert.equal(mode, hosted.mode)
  assert.equal(heartbeat_interval_seconds, hosted.heartbeat_interval_seconds)
  assert.equal(status({DO_NOT_TRACK: opt_out_env.DO_NOT_TRACK}).opted_out_reason, 'do_not_track')
  assert.equal(status({VIF_NO_TELEMETRY: opt_out_env.VIF_NO_TELEMETRY}).opted_out_reason, 'env_disabled')
})

test('tracked documentation contains no personal paths, private contacts or obsolete hosts', () => {
  const git = spawnSync('git', ['ls-files', '-z', '--', 'docs/'], {cwd: root, encoding: 'utf8'})
  // Source archives do not include .git. Scan their shipped docs directly.
  const docs = git.status === 0 ? git.stdout.split('\0').filter(Boolean)
    : readdirSync(join(root, 'docs'), {recursive: true, withFileTypes: true})
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(root.length))
  assert.ok(docs.includes('docs/queries.md'))
  for (const file of ['README.md', 'AGENTS.md', ...docs]) {
    const content = read(file)
    if (content.includes('\0')) continue
    for (const [i, line] of content.split('\n').entries()) {
      const where = file + ' line ' + (i + 1)
      assert.ok(!/\.onrender\.com|\/Users\/|@gmail\.com/i.test(line), 'private or obsolete reference in ' + where)
      for (const address of line.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi) || [])
        assert.ok(['gtn@yipikaye.dev', 'gaetan@juvin.net'].includes(address) && /contact|security|report|support/i.test(line),
          'unexpected email in ' + where)
    }
  }
})

test('vif demo runs offline and keeps compact diagnostic, aggregate and masking evidence', native, t => {
  const output = freshCLI(t)(['demo'])
  assert.ok(Buffer.byteLength(output) < 1500)
  for (const marker of ['Offline, synthetic data', 'vif check', 'delivery.py", line 83', '/jobs',
    'status=429', 'vif agg', '4 matches, 2 distinct', 'vif shield', '[VIF_REDACTED_BEARER_1]'])
    assert.ok(output.includes(marker), 'demo missing ' + marker)
})
