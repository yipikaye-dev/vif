import assert from 'node:assert/strict'
import {readFileSync, realpathSync} from 'node:fs'
import test from 'node:test'
import {mockProxy, response} from '../eval/proxy_fixture.mjs'

async function project(t, raw, limit) {
  const proxy = await mockProxy(undefined, ['--max-bytes', String(limit)])
  t.after(() => proxy.close())
  const input = [
    {role: 'user', content: 'Find the indigo-relay record'},
    {type: 'function_call', name: 'mcp__local__query', call_id: 'lookup', arguments: '{}'},
    response(raw, 'lookup')
  ]
  const send = async () => {
    const res = await proxy.post('/api/v1/responses', {input})
    assert.equal(res.status, 200)
    return JSON.parse(res.text).input[2].output
  }
  const output = await send()
  assert.ok(Buffer.byteLength(output) <= limit)
  assert.equal(proxy.stats().at(-1).replaced, 1)
  const blob = output.match(/ \| full: (.+)\]$/)?.[1]
  assert.ok(blob && realpathSync(blob).startsWith(realpathSync(proxy.blobs) + '/'))
  assert.equal(readFileSync(blob, 'utf8'), raw)
  input.push({role: 'user', content: 'Instead find the last record'})
  assert.equal(await send(), output)
  return output.split('\n[vif proxy:')[0]
}

test('structured JSON keeps the query, a rare category, a failed check, extrema and boundaries', async t => {
  const rows = Array.from({length: 300}, (_, id) => ({
    id, service: id === 73 ? 'indigo-relay' : 'standard',
    ok: id !== 96, state: id === 112 ? 'warming' : 'ready',
    count: id === 170 ? -50 : id === 236 ? 65536 : 7
  }))
  const summary = JSON.parse(await project(t, JSON.stringify({results: rows}), 1800)).results
  assert.equal(summary.count, rows.length)
  assert.deepEqual(summary.fields, Object.keys(rows[0]))
  assert.deepEqual(summary.items, [0, 73, 96, 112, 170, 236, 298, 299].map(id => rows[id]))
})

for (const [format, header, make, count] of [
  ['CSV', 'id,status,trace', (id, value) => id + ',200,"test, ' + value + '"', '750 rows'],
  ['TSV', 'id\tstatus\ttrace', (id, value) => id + '\t200\t' + value, '750 rows'],
  ['YAML', 'services:', (id, value) => '  job_' + id + ': ' + value, '751 keys'],
  ['TOML', '[services]', (id, value) => 'job_' + id + ' = "' + value + '"', '750 keys']
]) test(format + ' pruning retains original records, exact counts and a stable tool output', async t => {
  const rows = Array.from({length: 750}, (_, id) => make(id,
    id === 105 ? 'indigo-relay' : id === 297 ? 'ERROR' : 'routine'))
  const packet = await project(t, [header, ...rows].join('\n'), 650)
  assert.ok(packet.startsWith(header + '\n'))
  for (const id of [0, 105, 297, 749]) assert.ok(packet.split('\n').includes(rows[id]), rows[id])
  assert.ok(packet.includes(format + ': ' + count))
})
