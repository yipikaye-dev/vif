import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, writeFileSync, mkdirSync, renameSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout, server} from './mcp.mjs'

test('CLI watchdog allows cold sanitizer startup without shortening longer timeouts', () => {
  const sanitized = process.env.VIF_TEST_SANITIZED === '1'
  assert.equal(cliTimeout(5000), sanitized ? 25_000 : 5000)
  assert.equal(cliTimeout(45_000), 45_000)
})

test('CLI and MCP report the CMake release version', async t => {
  const version=execFileSync('sh',['packaging/version.sh'],{encoding:'utf8'}).trim()
  assert.equal(execFileSync(binary,['--version'],{encoding:'utf8'}),'vif '+version+'\n')
  const s = server(t,process.cwd())
  const init = await s.call('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})
  assert.deepEqual(init.result.serverInfo,{name:'vif',version})
})

test('stdio lifecycle, schema and frame recovery', async t => {
  const s = server(t,process.cwd())
  const init = await s.call('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})
  assert.equal(init.result.protocolVersion,'2025-06-18')
  s.send({jsonrpc:'2.0',method:'notifications/initialized'})
  const {tools} = (await s.call('tools/list')).result
  assert.deepEqual(tools.map(x=>x.name),['code_query','web_query'])
  for (const tool of tools) {
    assert.ok(tool.annotations.readOnlyHint)
    assert.equal(tool.inputSchema.type,'object')
    assert.ok(tool.inputSchema.properties.max_tokens)
  }
  for (const frame of ['{', '['.repeat(256)+']'.repeat(256), 'z'.repeat(2100000)]) {
    s.send(frame)
    assert.equal((await s.read()).error.code,-32700)
  }
  assert.equal((await s.call('unknown')).error.code,-32601)
  assert.equal((await s.call('tools/call',{name:'bash'})).error.code,-32602)
  for (const name of ['code_query','web_query']) {
    for (const [key,min] of [['max_tokens',64],['max_bytes',256]]) {
      for (const value of [0,-1,min-1,131073,null,256.5,'4096']) {
        const {result}=await s.call('tools/call',{name,arguments:{[key]:value}})
        assert.equal(result.isError,true)
        assert.equal(JSON.parse(result.content[0].text).error,key+' must be an integer from '+min+' to 131072')
      }
    }
  }
  assert.deepEqual((await s.call('ping')).result,{})
})

test('the server holds its original project across a directory rename', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'root')
  mkdirSync(root)
  writeFileSync(join(root,'note'),'original')
  const s=server(t,root)
  await s.call('ping')
  renameSync(root,join(dir,'previous'))
  mkdirSync(root)
  writeFileSync(join(root,'note'),'replacement')
  const value=await s.query('code_query',{op:'read',ranges:[{path:'note'}]})
  assert.match(JSON.stringify(value),/original/)
})

test('budget uses four bytes per estimated token and retains complete and partial ranges', async t=>{
  const root=mkdtempSync(join(tmpdir(),'vif-limit-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const body='a'.repeat(12000)
  writeFileSync(join(root,'medium'),body)
  writeFileSync(join(root,'large'),'🌎"\n'.repeat(20000))
  const s=server(t,root)
  const read=(paths,options={})=>s.query('code_query',{
    op:'read',ranges:paths.map(path=>({path})),...options
  })
  const whole=await read(['medium'])
  assert.equal(whole.truncated,false)
  assert.equal(whole.results[0].text,body)
  const partial=await read(['medium','large'])
  assert.equal(partial.results[0].text,body)
  assert.equal(partial.results[1].partial,true)
  assert.ok(Buffer.byteLength(JSON.stringify(partial))>32000)
  assert.equal(partial.truncated,true)
  for (const [options,ceiling] of [[{max_tokens:64},256],[{max_tokens:250},1000],[{max_tokens:256},1024],
    [{max_bytes:256},256],[{max_tokens:512,max_bytes:600},600],[{max_bytes:131072},32768],
    [{max_tokens:32768,max_bytes:131072},131072],[{max_tokens:131072,max_bytes:131072},131072]]) {
    const result=await read(['large'],options)
    const bytes=Buffer.byteLength(JSON.stringify(result))
    assert.ok(bytes<=ceiling && bytes>ceiling-200)
    assert.ok(result.truncated)
    assert.ok(result.results[0].text.endsWith('\n'))
    assert.ok(!result.results[0].text.includes('�'))
  }
})
