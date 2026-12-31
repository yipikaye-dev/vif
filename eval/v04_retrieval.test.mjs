import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'
import {binary} from '../tests/mcp.mjs'
import {fixtureServer, setup, tasks} from './fixtures.mjs'
import {mockProxy, response} from './proxy_fixture.mjs'
import {v04Tasks} from './v04_tasks.mjs'

const run = promisify(execFile)

function assertIncident(output) {
  assert.match(output,/ERROR request=tx719 component=dispatch reason=capacity_exhausted status=429/)
  assert.match(output,/Traceback \(most recent call last\):/)
  assert.ok(output.includes('File "/srv/queue/delivery.py", line 83, in submit\n    transport.post("/jobs", job)'))
  assert.match(output,/HTTPError: HTTP Error 429/)
}

test('check retains the application frame and endpoint in a failed Python incident', async t => {
  const cwd = mkdtempSync(join(tmpdir(),'vif-incident-'))
  t.after(() => rmSync(cwd,{recursive:true,force:true}))
  setup(cwd,v04Tasks('http://127.0.0.1:1').debug)
  await assert.rejects(run(binary,['check','--','node','diagnose.mjs'],{
    cwd, env:{...process.env,VIF_LOG:''}
  }), error => {
    assert.equal(error.code,1)
    assertIncident(error.stdout)
    assert.doesNotMatch(error.stdout,/_call_chain|metrics operation=poll/)
    assert.ok(Buffer.byteLength(error.stdout)<512)
    return true
  })
})

test('Codex command envelopes preserve the failing operation and its specific retry delay across turns', async t => {
  const proxy = await mockProxy()
  t.after(() => proxy.close())
  const task = v04Tasks(proxy.url).debug
  const input = [{role:'user',content:[{type:'input_text',text:task.prompt}]}]
  async function call(cmd, file, exit) {
    const header = 'Chunk ID: test0001\nWall time: 0.123 seconds\nProcess exited with code '+exit+'\nOutput:\n'
    input.push({type:'function_call',name:'exec_command',call_id:file,arguments:JSON.stringify({cmd})},
      response(header+task.files[file],file))
    const result = await proxy.post('/api/v1/responses',{input})
    assert.equal(result.status,200)
    const items = JSON.parse(result.text).input
    const output = items.at(-1).output
    assert.match(output,/\n\[vif proxy:/)
    assert.ok(Buffer.byteLength(output)<=8192)
    return {items,output,header}
  }
  const log = await call('node diagnose.mjs','delivery.log',1)
  assertIncident(log.output)
  const spec = await call('node schema.mjs dispatch','dispatch.json',0)
  assert.equal(spec.items[2].output,log.output)
  assert.ok(spec.output.startsWith(spec.header))
  const {paths} = JSON.parse(spec.output.slice(spec.header.length,spec.output.indexOf('\n[vif proxy:')))
  const operation = (paths.items ?? paths)['/jobs'].post
  assert.equal(operation.operationId,'enqueue')
  assert.equal(operation.responses['429'].headers['Retry-After'].schema.default,37)
})

test('pack returns all seven trace facts even when the query only names the route', async t => {
  const {repo} = tasks('http://127.0.0.1:1', 'scale')
  const cwd = mkdtempSync(join(tmpdir(), 'vif-trace-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  setup(cwd, repo)
  const {stdout} = await run(binary, ['pack', 'POST /v1/payouts/replay'], {
    cwd, env:{...process.env, VIF_LOG:''}
  })
  const {scope, topic, handler, retries, status, code, test} = repo.expected
  assert.ok(stdout.includes(`authorize("${scope}"), enqueue("${topic}")`))
  assert.ok(stdout.includes(`register("${topic}", { handler: "${handler}", retries: ${retries} }`))
  assert.ok(stdout.includes(`fail(${status}, "${code}")`))
  assert.ok(stdout.includes(`it("${test}"`))
  assert.doesNotMatch(stdout, /payouts\.archive/)
})

test('one web invocation retains six production settings and the linked stable version', async t => {
  const server = await fixtureServer()
  t.after(() => server.close())
  const {http} = v04Tasks(server.base)
  server.select(http)
  const {stdout} = await run(binary, ['web', server.base+'/index.html', '--follow', '8', '--query', http.prompt], {
    env:{...process.env, VIF_LOG:'', VIF_WEB_CACHE:'0', VIF_FIXTURE_PORT:http.fixturePort}
  })
  assert.equal(server.coverage().fetched, 8)
  const {auth, page, retry, hours, signature, rpm, version} = http.expected
  for (const [label, value] of [
    ['Production authorization header', auth], ['Maximum records per page', page],
    ['Minimum retry delay in seconds', retry], ['Export retention in hours', hours],
    ['Webhook signature header', signature], ['Requests per minute', rpm]
  ]) assert.ok(stdout.includes(`${label}: ${value}.`), label)
  assert.ok(stdout.includes(`"stable":{"version":"${version}"}`))
})
