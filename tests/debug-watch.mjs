import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, lstatSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {binary, cliTimeout} from './mcp.mjs'

// Read the public command from a separate process. Wait for the ready line
// before starting a producer, and make the test fail if the watcher hangs.
export async function withWatch(env, exercise) {
  const dir = join(env.XDG_STATE_HOME || join(env.HOME,'.local/state'), 'vif/debug')
  const channel = join(dir, 'events')
  const child = spawn(binary, ['debug','--watch'], {cwd:env.HOME, env, stdio:['ignore','pipe','pipe']})
  let stdout='', stderr=''
  child.stdout.on('data',chunk=>{ stdout+=chunk })
  child.stderr.on('data',chunk=>{ stderr+=chunk })
  const closed=once(child,'close')
  const live=()=>child.exitCode===null && child.signalCode===null
  async function until(pattern) {
    const end = Date.now()+cliTimeout(5000)
    while(live() && !pattern.test(stdout) && Date.now()<end) await delay(10)
    assert.ok(live(), 'debug watcher exited early')
    assert.match(stdout,pattern)
    return stdout
  }
  try {
    await until(/Waiting for/i)
    assert.match(stdout,/vif debug --watch/)
    assert.equal(lstatSync(dir).mode & 0o777,0o700)
    const pipe=lstatSync(channel)
    assert.ok(pipe.isFIFO())
    assert.equal(pipe.mode & 0o777,0o600)
    await exercise({until,channel,output:()=>stdout})
    assert.ok(child.kill('SIGINT'))
    const watchdog=setTimeout(()=>child.kill('SIGKILL'),cliTimeout(3000))
    try {
      assert.deepEqual(await closed,[0,null])
    } finally { clearTimeout(watchdog) }
    assert.equal(existsSync(channel),false)
    assert.equal(stderr,'')
    assert.doesNotMatch(stdout,/CANARY|private-|adoption-demo|upgrade-test|phc_|127\.0\.0\.1|https?:\/\/|\x1b/)
    assert.ok(!stdout.includes(env.HOME))
    return stdout
  } finally {
    if(live()) child.kill('SIGKILL')
    await closed
  }
}
