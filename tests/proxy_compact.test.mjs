import assert from 'node:assert/strict'
import test from 'node:test'
import {mockProxy, response} from '../eval/proxy_fixture.mjs'

async function setup(t, options = []) {
  const proxy = await mockProxy(undefined, options)
  t.after(() => proxy.close())
  return async (output, prompt = '', name = 'exec_command') => {
    const input = [
      {type: 'function_call', name, call_id: 'one', arguments: '{}'},
      response(output, 'one')
    ]
    if (prompt) input.push({role: 'user', content: prompt})
    const result = await proxy.post('/api/v1/responses', {input})
    assert.equal(result.status, 200)
    return JSON.parse(result.text).input[1].output
  }
}

test('small JSON and Codex Output: keep scalar lexemes, escaped strings, order and array indices', async t => {
  const send = await setup(t)
  const fields = String.raw`"b":184467440737095516160,"a":-0,"float":1.2300e+40,"str":"\\ \" } \u2705","arr":[null,[],{},false,0,""]`
  const raw = '{\n' + ' '.repeat(1024) + fields + ', "nil":null, "empty": [], "unused": {}, "nested":{"nil":null} }'
  const expected = '{' + fields + '}'
  for (const envelope of ['', 'Output:\n', 'Chunk ID: abcd\nWall time: 0.2 seconds\nExit code: 0\nOutput:\n']) {
    const text = envelope + raw
    const compact = await send(text)
    assert.equal(compact, envelope + expected)
    assert.equal(await send(text, 'And what about the other records?'), compact)
  }
})

test('whitespace folds at 512 bytes, optional empty-field cleanup at 1024, ambiguous input passes through', async t => {
  const send = await setup(t)
  const payload = size => '{ "id":7, "unused":null }'.padEnd(size)
  assert.equal(await send(payload(1024)), '{"id":7}')
  for (const n of [512,1023]) assert.equal(await send(payload(n)), '{"id":7,"unused":null}')
  for (const raw of [payload(511), payload(1500) + 'trailing text', payload(1200) + '{}',
    '{"a":null,"\\u0061":42}'.padEnd(1200), '[{"id":7,"id":8}]'.padEnd(1200),
    '{"x":"\\uD800"}'.padEnd(1200), '{"malformed": '.padEnd(1200),
    JSON.stringify({body: 'unchanged'.repeat(150)})]) assert.equal(await send(raw), raw)
})

test('pretty tool JSON is minified before sampling with an intact Codex envelope and exact scalars', async t => {
  const send=await setup(t)
  const header='Chunk ID: abc\nProcess exited with code 0\nOutput:\n'
  const data={jobs:Array.from({length:33},(_,i)=>({id:i,active:false,extra:null,notes:[],name:'a  b'}))}
  const raw=JSON.stringify(data,null,2).replace('"id": 0','"id": 123456789012345678901234')
  assert.ok(raw.length>3072 && raw.length<8192)
  assert.equal(await send(header+raw),header+JSON.stringify(data).replace('"id":0','"id":123456789012345678901234'))
})

test('AX snapshots remove hidden subtrees and empty wrappers, never clipping visible controls', async t => {
  const send = await setup(t, ['--max-bytes', '1024'])
  const root = '[0] AXWebArea "Checkout"'
  const visible = [
    '[1] heading "Choose a product"', '[2] container "Product list"', '[3] link "Compare"',
    '[4] button "Opacity: 0" (opacity: 0.6)', '[5] input value="hidden: true" [hidden: false]',
    '[6] button "Submit" (opacity: 0.01)', '[7] container', '[8] button "Continue"'
  ]
  const rows = Array.from({length: 160}, (_, i) => '    [' + (100 + i) + '] button "Add item ' + i + ' to cart"')
  const raw = [
    root, '  container', ...visible.map(v => '    ' + v),
    '  [80] group [hidden]', '    [81] button "Hidden descendant"',
    '  [82] group (opacity: 0)', '    [83] button "Invisible"', '      [84] container "Invisible label"',
    '  [85] group aria-hidden=true', '    [86] link "Collapsed"',
    '  [87] group opacity: 0.00',
    '  container:', ...rows.flatMap(row => [row, '      Secondary Actions: Focus, Scroll']),
    '  [999] text "End of visible content"'
  ].join('\n')
  const result = await send(raw, '', 'cua_repl')
  assert.match(result,/vif blob [a-f0-9]{16} --search/)
  assert.ok(Buffer.byteLength(result) < Buffer.byteLength(raw))
  for (const line of [root, ...visible, ...rows, '[999] text "End of visible content"']) assert.ok(result.includes(line), line)
  assert.doesNotMatch(result, /\[8[0-7]\]|^\s*container:?$/m)
  assert.equal(result.match(/Secondary Actions:/g)?.length, 1)
  assert.equal(await send(raw, 'Check the last item', 'cua_repl'), result)
  // Already clean snapshots stay intact even above the normal pruning limit.
  const clean = [root, ...rows, ...rows.map(r => r.replace('Add', 'Remove'))].join('\n')
  assert.equal(await send(clean, '', 'cua_repl'), clean)
})
