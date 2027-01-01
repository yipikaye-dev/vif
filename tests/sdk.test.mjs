import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {join, resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {VifClient} from '../sdk/node/vif-client.mjs'
import {binary, cliTimeout} from './mcp.mjs'

const unusual = "λ 'quoted' %0A\r\n 100%.txt"

function fixture(t, idle = 5) {
  const root = mkdtempSync('/tmp/vif-sdk-')
  const cwd = join(root, 'project %25')
  const dir = join(root, '.run')
  const log = join(root, 'launches')
  const bin = join(root, 'client')
  const env = {...process.env}
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env, env)
    rmSync(root, {recursive:true, force:true})
  })
  mkdirSync(cwd)
  writeFileSync(join(cwd, unusual), 'alpha\r\nλ 100%\nend')
  writeFileSync(join(cwd, 'src.js'), 'function rateLimit() { return 10 }\n')
  writeFileSync(join(root, 'src.js'), 'outside\n')
  writeFileSync(join(cwd, 'huge'), 'a\n'.repeat(65536))
  writeFileSync(join(cwd, 'binary'), 'abc\0def')
  // Count discovery and fallback launches so CLI parity alone cannot mask a broken socket.
  writeFileSync(bin, '#!/bin/sh\necho "$1" >>"$SDK_LAUNCHES"\nexec "$SDK_BIN" "$@"\n', {mode:0o700})
  Object.assign(process.env, {SDK_LAUNCHES:log, SDK_BIN:binary, VIF_BIN:bin, HOME:root,
    VIF_DAEMON_IDLE:String(idle), VIF_DAEMON_DIR:dir, VIF_REQUIRE_COMPLETE:'1',
    VIF_LOG:'', VIF_AB_LOG:'', VIF_BLOB_DIR:root})
  delete process.env.VIF_NO_DAEMON
  delete process.env.CODEX_SANDBOX
  delete process.env.VIF_DAEMON_TRACE
  function direct(args) {
    const {status, stdout, stderr, error} = spawnSync(binary, args, {
      cwd, env:{...process.env, VIF_NO_DAEMON:'1'}, timeout:cliTimeout(5000),
    })
    assert.ifError(error)
    return {status, stdout, stderr}
  }
  const launches = () => readFileSync(log, 'utf8').trimEnd().split('\n')
  const endpoint = () => join(dir, readdirSync(dir).find(n => n.endsWith('.sock')))
  return {root, cwd, dir, bin, direct, launches, endpoint}
}

test('Node reuses a single socket, preserves bytes and status, serializes concurrent calls across roots', async t => {
  const {cwd, root, direct, launches, endpoint} = fixture(t)
  const client = new VifClient()
  t.after(() => client.close())
  const got = await client.read(unusual + ':2-3', {cwd})
  assert.deepEqual(got, direct(['read', unusual + ':2-3']))
  assert.equal(got.stdout.toString(), 'λ 100%\nend')
  const path = endpoint()
  renameSync(path, path + '.hold')
  try {
    const results = await Promise.all([
      client.read('src.js', {cwd:root}), client.search('rateLimit|100%', 'src.js', {cwd}),
      client.read('missing', {cwd}), client.pack('rateLimit', {cwd}),
    ])
    assert.equal(results[0].stdout.toString(), 'outside\n')
    assert.deepEqual(results[1], direct(['search', 'rateLimit|100%', 'src.js']))
    assert.deepEqual(results[2], direct(['read', 'missing']))
    assert.deepEqual(results[3], direct(['pack', 'rateLimit']))
    const blob = 'first\nsecond\n'
    const id = createHash('sha256').update(blob).digest('hex').slice(0,16)
    writeFileSync(join(root, id+'.txt'), blob, {mode:0o600})
    for (const args of [
      ['read', 'huge'], ['read', 'huge', '--max-bytes', '131072', '--max-tokens', '32768'],
      ['read', 'binary'], ['search', 'absent', 'src.js'], ['blob', id, '--head', '1'],
      ['stats', '--json'],
      ['code_query', JSON.stringify({op:'read', ranges:[{path:'src.js'}]}, null, 2)],
    ]) assert.deepEqual(await client.exec(args, {cwd}), direct(args))
  } finally {
    renameSync(path + '.hold', path)
  }
  assert.deepEqual(launches(), ['daemon'])
})

test('Node restarts an expired daemon, falls back in sandboxes, rejects invalid and mutating operations', async t => {
  const {cwd, bin, direct, launches, endpoint} = fixture(t, 1)
  const client = new VifClient({bin})
  t.after(() => client.close())
  for (const args of [['read', 'bad\0path'], ['run', 'ls'], ['blob', '--gc'], ['stats', '--watch'],
    ['code_query'], ['read', 'x'.repeat(2 << 20)]]) await assert.rejects(client.exec(args, {cwd}))
  const expected = direct(['read', 'src.js'])
  const read = () => client.read('src.js', {cwd})
  assert.deepEqual(await read(), expected)
  const path = endpoint()
  for (let i = 0; i < 80 && existsSync(path); i++) await wait(50)
  assert.ok(!existsSync(path), 'idle daemon closed')
  assert.deepEqual(await read(), expected)
  for (const key of ['VIF_NO_DAEMON', 'CODEX_SANDBOX']) {
    process.env[key] = '1'
    await assert.rejects(client.read('src.js', {cwd, fallback:false}), /VIF1 unavailable/)
    assert.deepEqual(await read(), expected)
    delete process.env[key]
  }
  assert.deepEqual(launches(), ['daemon', 'daemon', 'read', 'read'])
})

test('Node cancels a stalled exchange without fallback, then reconnects on a new socket', async t => {
  const {root,cwd,bin,launches} = fixture(t)
  const path = join(root,'stall.sock')
  const server = createServer()
  const client = new VifClient({bin})
  t.after(async () => { await client.close(); server.close() })
  writeFileSync(bin, '#!/bin/sh\necho "$1" >>"$SDK_LAUNCHES"\necho "'+path+'"\n')
  server.listen(path)
  await once(server,'listening')
  const stop = new AbortController()
  const connected = once(server,'connection')
  const stalled = client.read('src.js',{cwd,signal:stop.signal})
  const [socket] = await connected
  await once(socket,'data')
  const closed = once(socket,'close')
  stop.abort()
  await assert.rejects(stalled, {name:'AbortError'})
  await closed
  server.once('connection', socket => {
    socket.once('data', () => socket.end('VIF10000000000300000000ok\n'))
  })
  const next = await client.read('src.js',{cwd,fallback:false})
  assert.deepEqual(next,{status:0,stdout:Buffer.from('ok\n'),stderr:Buffer.alloc(0)})
  assert.deepEqual(launches(),['daemon','daemon'])
})

test('Node can retrieve a full blob larger than the socket frame through the direct CLI', async t => {
  const {root, cwd, launches} = fixture(t)
  const client = new VifClient()
  t.after(() => client.close())
  const bytes = Buffer.alloc((2 << 20) + 1, 0x61)
  const id = createHash('sha256').update(bytes).digest('hex').slice(0,16)
  writeFileSync(join(root, id+'.txt'), bytes, {mode:0o600})
  const result = await client.exec(['blob', id], {cwd})
  assert.equal(result.status, 0, result.stderr.toString())
  assert.ok(result.stdout.equals(bytes))
  assert.equal(launches().at(-1), 'blob')
})

test('Python stdlib client preserves CLI results, reuses its socket and rejects unsupported operations', t => {
  if (spawnSync('python3', ['-B', '--version']).status !== 0) return t.skip('No Python 3 installed')
  const {cwd, root, launches} = fixture(t)
  const script = `
import os, subprocess, sys
sys.path.insert(0, sys.argv[1])
from vif_client import VifClient
cwd, filename = sys.argv[2:]
def direct(*args):
    p = subprocess.run([os.environ['SDK_BIN'], *args], cwd=cwd, capture_output=True,
                       env=dict(os.environ, VIF_NO_DAEMON='1'), timeout=${cliTimeout(5000) / 1000})
    return dict(status=p.returncode, stdout=p.stdout, stderr=p.stderr)
with VifClient() as client:
    assert client.read(filename, cwd=cwd) == direct('read', filename)
    sock = client._socket
    assert sock is not None
    assert client.search('rateLimit', 'src.js', cwd=cwd) == direct('search', 'rateLimit', 'src.js')
    assert client.pack('rateLimit', cwd=cwd) == direct('pack', 'rateLimit')
    for spec in ['huge', 'missing', 'binary', '../src.js']:
        assert client.exec(['read', spec], cwd=cwd) == direct('read', spec)
    assert sock is client._socket
    sock.close()
    assert client.read('src.js', cwd=cwd) == direct('read', 'src.js')
    for args in [['run'], ['stats', '--watch'], ['blob', '--gc'], ['code_query'], ['read', chr(0)]]:
        try:
            client.exec(args)
        except (TypeError, ValueError):
            continue
        raise AssertionError('Unexpected query accepted')
    for key in ['VIF_NO_DAEMON', 'CODEX_SANDBOX']:
        os.environ[key] = '1'
        assert client.read('src.js', cwd=cwd) == direct('read', 'src.js')
        del os.environ[key]
assert client._socket is None
`
  // Ten reference CLI calls plus four discovery/fallback launches run serially.
  // Bound each reference above, but allow for repeated sanitizer initialization.
  const timeout = process.env.VIF_TEST_SANITIZED==='1' ? 45000 : 10000
  const p = spawnSync('python3', ['-B', '-c', script, resolve('sdk/python'), cwd, unusual],
    {cwd:root, encoding:'utf8', timeout})
  assert.ifError(p.error)
  assert.equal(p.status, 0, p.stderr)
  assert.deepEqual(launches(), ['daemon', 'daemon', 'read', 'read'])
})
