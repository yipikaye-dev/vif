import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {resolve} from 'node:path'

export const binary = resolve(process.env.VIF_BIN || 'build/vif')
// Only for outer process watchdogs. Cold instrumented launches can include
// the launcher, daemon and standalone fallback, even with a minimal child env.
export function cliTimeout(ms) {
  return process.env.VIF_TEST_SANITIZED === '1' ? Math.max(ms, 25_000) : ms
}

export function server(t, root, fixturePort, extraEnv={}, args=[]) {
  const env = {...process.env,VIF_LOG:undefined,...extraEnv}
  if (fixturePort == null) delete env.VIF_FIXTURE_PORT
  else env.VIF_FIXTURE_PORT = String(fixturePort)
  const child = spawn(binary, ['mcp', '--root', root, ...args], {
    env,
    stdio: ['pipe','pipe','inherit']
  })
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const exit = once(child,'exit')
  t.after(async () => {
    child.stdin.end()
    const timer = setTimeout(()=>child.kill(), 3000)
    try { assert.equal((await exit)[0],0) } finally { clearTimeout(timer) }
  })
  let counter = 0
  function send(message) {
    child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message))+'\n')
  }
  async function read() {
    const line = await lines.next()
    assert.equal(line.done, false, 'MCP closed unexpectedly')
    return JSON.parse(line.value)
  }
  async function call(method,params={}) {
    const id = 'test-'+(++counter)
    send({jsonrpc:'2.0', id, method, params})
    const message = await read()
    assert.equal(message.id, id)
    assert.equal(message.jsonrpc, '2.0')
    return message
  }
  async function query(name,args) {
    const {result,error} = await call('tools/call',{name,arguments:args})
    assert.ifError(error)
    const text = result.content[0].text
    assert.ok(!result.isError, text)
    assert.ok(Buffer.byteLength(text) <= Math.min(4 * (args.max_tokens ?? 8192), args.max_bytes ?? 32768))
    return JSON.parse(text)
  }
  return {send,read,call,query}
}
