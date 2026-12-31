import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary} from './mcp.mjs'

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'vif-demo-'))
  t.after(() => rmSync(home, {recursive: true, force: true}))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  const env = {HOME: home, PATH: process.env.PATH, VIF_LOG: join(home, 'usage.jsonl')}
  const run = (...args) => spawnSync(binary, args, {cwd, env, encoding: 'utf8', timeout: 10000})
  return {cwd, home, env, run}
}

test('demo runs offline, preserves incident details, ranks errors and masks only the synthetic credential', t => {
  const {run, home, cwd} = setup(t)
  assert.equal(run('demo', '--help').status, 0)
  const before = readdirSync(home) // Linux Rosetta can initialize its cache before main.
  const {status, stdout, stderr} = run('demo')
  assert.equal(status, 0, stderr)
  assert.equal(stderr, '')
  assert.match(stdout, /5,471 → 76 tokens \(o200k_base fixture\)/)
  assert.match(stdout, /21408 → \d+ bytes, filtered in \d+\.\d+ ms/)
  assert.match(stdout, /ERROR request=tx719 component=dispatch reason=capacity_exhausted status=429/)
  assert.match(stdout, /delivery\.py", line 83, in submit\n    transport\.post\("\/jobs", job\)/)
  assert.match(stdout, /HTTP Error 429: Too Many Requests/)
  assert.doesNotMatch(stdout, /metrics operation=poll|_call_chain|0000-dummy/)
  assert.match(stdout, /\n3  dispatch\n1  worker\n/)
  assert.match(stdout, /Bearer \[VIF_REDACTED_BEARER_1\]\ncommit=0123456789abcdef0123456789abcdef01234567/)
  assert.equal(run('demo', 'unexpected').status, 1)
  assert.deepEqual(readdirSync(home), before)
  assert.deepEqual(readdirSync(cwd), [])
})

test('interactive setup rejects non-TTY input even with every target specified', t => {
  const {run, cwd} = setup(t)
  assert.match(run('init', '--help').stdout, /--interactive/)
  const result = run('init', '--interactive', '--codex', '--project', '--with-hook')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /requires a terminal/)
  assert.deepEqual(readdirSync(cwd), [])
})

// A real PTY exercises isatty(), prompts and confirmation without weakening
// the non-interactive guard or writing to a developer's agent configuration.
const pty = String.raw`
import errno, os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
answers = sys.stdin.buffer.read()
deadline = time.monotonic() + 8
while True:
    if not select.select([master], [], [], 0.1)[0]:
        if p.poll() is not None: break
        if time.monotonic() > deadline:
            p.kill()
            break
        continue
    try: data = os.read(master, 4096)
    except OSError as e:
        if e.errno == errno.EIO: break
        raise
    if not data: break
    sys.stdout.buffer.write(data)
    if answers:
        os.write(master, answers)
        answers = b''
os.close(slave)
os.close(master)
sys.exit(p.wait())
`
const noPython = spawnSync('python3', ['-B', '--version']).status !== 0
function interactive(context, input, ...opts) {
  const {cwd, env} = context
  const run = spawnSync('python3', ['-B', '-c', pty, binary, 'init', '--interactive', ...opts],
    {cwd, env, input, encoding: 'utf8', timeout: 15000})
  assert.equal(run.status, 0, run.stderr || run.stdout || run.error?.message)
  return run.stdout
}

test('interactive detection and preview honor global scope, hook opt-in, decline and uninstall', {skip:noPython}, t => {
  const context = setup(t)
  const {cwd, home} = context
  mkdirSync(join(home, '.claude'))
  const file = join(home, '.claude', 'CLAUDE.md')
  const settings = join(home, '.claude', 'settings.json')
  writeFileSync(file, '# Existing instructions\n')
  const plan = interactive(context, '\nglobal\ny\n', '--dry-run')
  assert.match(plan, /Detected claude \(home\)/)
  assert.match(plan, /Would update .*CLAUDE\.md/)
  assert.match(plan, /Would create .*settings\.json/)
  assert.doesNotMatch(plan, /Apply these changes/)
  assert.match(interactive(context, '\nglobal\ny\n\n'), /No files changed/)
  assert.equal(readFileSync(file, 'utf8'), '# Existing instructions\n')
  assert.equal(existsSync(settings), false)
  interactive(context, '\nglobal\ny\ny\n')
  assert.match(readFileSync(file, 'utf8'), /BEGIN vif/)
  assert.match(readFileSync(settings, 'utf8'), /route --format claude/)
  interactive(context, 'yes\n', '--global', '--claude', '--with-hook', '--uninstall')
  assert.equal(readFileSync(file, 'utf8'), '# Existing instructions\n')
  assert.equal(existsSync(settings), false)
  assert.deepEqual(readdirSync(cwd), [])
})

test('interactive setup detects project agents, defaults to no hook and respects Cursor scope', {skip:noPython}, t => {
  const context = setup(t)
  const {cwd, home} = context
  mkdirSync(join(cwd, '.codex'))
  mkdirSync(join(home, '.cursor'))
  const output = interactive(context, 'codex\n\n\ny\n')
  assert.match(output, /Detected codex \(project\)/)
  assert.match(output, /Detected cursor \(home\)/)
  assert.equal(existsSync(join(cwd, 'AGENTS.md')), true)
  assert.deepEqual(readdirSync(join(cwd, '.codex')), [])
  const cursor = interactive(context, 'cursor\ny\n')
  assert.doesNotMatch(cursor, /Scope|PreToolUse/)
  const rule = join(cwd, '.cursor', 'rules', 'vif.mdc')
  assert.match(readFileSync(rule, 'utf8'), /alwaysApply: true/)
  interactive(context, 'y\n', '--cursor', '--uninstall')
  assert.equal(existsSync(rule), false)
})
