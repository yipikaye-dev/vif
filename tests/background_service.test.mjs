import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'
import {captureKey} from './telemetry_fixture.mjs'

const mac = process.platform === 'darwin'
const read = path => readFileSync(path, 'utf8')

function fixture(t, prefix = mac ? 'vif background & %h "$HOME"-' : 'vif background & %h $HOME-') {
  // No system executable directories on PATH, even if a stub is missing.
  const home = mkdtempSync(join(realpathSync(tmpdir()),prefix))
  t.after(() => rmSync(home, {recursive:true, force:true}))
  const listener = join(home, 'active')
  const calls = join(home, 'calls')
  const program = join(home, 'vif')
  copyFileSync(binary, program)
  copyFileSync(join(dirname(binary),'vifd'), join(home, 'vifd'))
  const launch = mac ? 'launchctl' : 'systemctl'
  writeFileSync(join(home,launch), `#!/bin/sh
echo "sensitive diagnostics"
printf '%s\\n' "$*" >>"$HOME/calls"
case "$1 $2" in
  "print "*|"--user is-active") test -f "$HOME/active";;
  "--user cat"|"--user is-enabled") exit 1;;
  "bootstrap "*|"--user enable")
    if test -f "$HOME/fail"; then exit 1; fi
    : >"$HOME/active";;
  "bootout "*|"--user disable")
    if test -f "$HOME/stop-failure"; then exit 1; fi
    /bin/rm -f "$HOME/active";;
  "--user daemon-reload"|"--user stop") exit 0;;
  *) exit 2;;
esac
`, {mode:0o700})
  const opts = {cwd:home, env:{HOME:home, PATH:home}, encoding:'utf8', timeout:cliTimeout(10000)}
  const invoke = (args, ok=true, extra={}) => {
    const out = spawnSync(program, ['telemetry', ...args], {...opts,env:{...opts.env,...extra}})
    assert.ifError(out.error)
    assert.equal(out.signal, null)
    assert.doesNotMatch(out.stdout+out.stderr, /sensitive diagnostics|example_test_only/)
    if (ok) assert.equal(out.status, 0, out.stderr)
    else assert.notEqual(out.status, 0)
    return out.stdout
  }
  invoke(['on','--mode','heartbeat','--key',captureKey,'--host','http://127.0.0.1:1'])
  const paths = mac ? [join(home,'Library/LaunchAgents/local.vif.heartbeat.plist')] :
    ['service','timer'].map(ext => join(home,'.config/systemd/user/vif-heartbeat.'+ext))
  return {home, listener, calls, program, paths, invoke,
    run:(op,ok,extra) => invoke(['background',op],ok,extra)}
}

test('background reporting schedules a private user tick every five minutes, only on request',t=>{
  const {run, calls, paths, listener, program} = fixture(t)
  assert.equal(JSON.parse(run('status')).installed,false)
  assert.ok(!existsSync(calls))
  run('on')
  assert.ok(existsSync(listener))
  const status = JSON.parse(run('status'))
  assert.equal(status.installed,true)
  assert.equal(status.running,true)
  for (const path of paths) {
    assert.equal(statSync(path).mode & 0o777,0o600)
    assert.doesNotMatch(read(path), /example_test_only|127\.0\.0\.1|POSTHOG|TELEMETRY_ID/)
  }
  const unit = read(paths[0])
  if (mac) {
    const plist = spawnSync('/usr/bin/plutil',['-convert','json','-o','-',paths[0]],{encoding:'utf8'})
    assert.equal(plist.status,0)
    const parsed = JSON.parse(plist.stdout)
    assert.deepEqual(parsed.ProgramArguments,[program,'telemetry','background','tick'])
    assert.equal(parsed.StartInterval,300)
    assert.equal(parsed.KeepAlive,undefined)
    assert.match(read(calls), /bootstrap gui\//)
  } else {
    assert.ok(unit.includes('ExecStart=:"'+program.replaceAll('%','%%')+'" telemetry background tick\n'))
    assert.match(read(paths[1]), /^OnUnitActiveSec=300s$/m)
    assert.match(read(calls), /--user enable --now vif-heartbeat.timer/)
  }
  const before = paths.map(p=>statSync(p).ino)
  run('on')
  assert.deepEqual(paths.map(p=>statSync(p).ino),before)
  run('off')
  run('off')
  assert.ok(!existsSync(listener))
  for (const path of paths) assert.ok(!existsSync(path))
  assert.match(read(calls),mac ? /bootout gui\// : /--user disable --now vif-heartbeat.timer/)
})

test('activation failures roll back files and failed stops can be retried',t=>{
  const {run, home, paths, listener} = fixture(t)
  const fail = join(home,'fail')
  writeFileSync(fail,'')
  run('on',false)
  for (const path of paths) assert.ok(!existsSync(path))
  assert.ok(!existsSync(listener))
  rmSync(fail)
  run('on')
  const stop = join(home, 'stop-failure')
  writeFileSync(stop,'')
  run('off',false)
  for (const path of paths) assert.ok(existsSync(path))
  rmSync(stop)
  run('off')
  assert.ok(!existsSync(listener))
})

test('unmanaged files, symlinks and prior jobs are never adopted or removed',t=>{
  const {home, paths, run, calls, listener} = fixture(t)
  const target = paths.at(-1)
  mkdirSync(dirname(target),{recursive:true,mode:0o700})
  writeFileSync(target,'unmanaged',{mode:0o600})
  run('on',false)
  assert.equal(read(target),'unmanaged')
  rmSync(target)
  const other = join(home,'external')
  writeFileSync(other,'external',{mode:0o600})
  symlinkSync(other,target)
  run('on',false)
  assert.equal(read(other),'external')
  assert.ok(!existsSync(calls))
  rmSync(target)
  writeFileSync(listener,'')
  run('on',false)
  assert.ok(existsSync(listener))
  assert.doesNotMatch(read(calls), /bootstrap|bootout|--user (?:disable|enable)/)
  for(const path of paths) assert.ok(!existsSync(path))
})

test('a different shell state directory cannot silently schedule the login profile',t=>{
  const {home, paths, run, calls} = fixture(t)
  run('on',false,{XDG_STATE_HOME:join(home,'elsewhere')})
  assert.ok(!existsSync(calls))
  for(const path of paths) assert.ok(!existsSync(path))
})

if (!mac) test('systemd rejects executable names containing quotes or backslashes before activation',t=>{
  for(const c of ['"', "'", '\\']) {
    const {run, paths, calls} = fixture(t,'vif unsupported '+c)
    run('on',false)
    assert.ok(!existsSync(calls))
    for (const path of paths) assert.ok(!existsSync(path))
  }
})
