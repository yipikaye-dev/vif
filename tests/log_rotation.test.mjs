import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {existsSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, cliTimeout, server} from './mcp.mjs'
import {mockProxy} from '../eval/proxy_fixture.mjs'

function fixture(t,cap) {
  const cwd=mkdtempSync(join(tmpdir(),'vif-rotate-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const log=join(cwd,'usage.jsonl')
  writeFileSync(join(cwd,'item.txt'),'file contents\n')
  const env={HOME:cwd,PATH:'/usr/bin:/bin',VIF_LOG:log,VIF_LOG_MAX_BYTES:String(cap),VIF_NO_DAEMON:'1'}
  const run=(...args)=>execFileSync(binary,args,{cwd,env,encoding:'utf8',timeout:cliTimeout(10000)})
  return {cwd,env,log,run}
}
function rows(path) {
  assert.equal(statSync(path).mode&0o777,0o600)
  const text=readFileSync(path,'utf8')
  assert.ok(text.endsWith('\n'))
  return text.trimEnd().split('\n').map(JSON.parse)
}
const read=['read','item.txt']
test('fast CLI and a long-running MCP writer use the current file after cross-process rotation',async t=>{
  const {cwd,env,log,run}=fixture(t,100)
  const mcp=server(t,cwd,null,env)
  const search=()=>mcp.call('tools/call',{name:'code_query',arguments:{op:'search',pattern:'file',paths:['item.txt']}})
  await search()
  for(let i=0;i<4;i++) assert.equal(run(...read),'file contents\n')
  await search()
  run(...read)
  assert.deepEqual([log+'.2',log+'.1',log].flatMap(rows).map(r=>r.op),['read','search','read'])
  assert.ok(!existsSync(log+'.3'))
})

test('concurrent writers keep whole rows across exactly two rotations',async t=>{
  const {cwd,env,log}=fixture(t,1900)
  const one=promisify(execFile)
  // Each metadata row here is 170-204 bytes. All 24 rows fit in three logs.
  for(let n=0;n<3;n++) {
    await Promise.all(Array.from({length:8},(_,i)=>
      one(binary,i%2?read:['read','--log',log,'item.txt'],
        {env:{...env,VIF_NO_DAEMON:i%2?'0':'1'},cwd,timeout:cliTimeout(15000)})))
    const files=[log+'.2',log+'.1',log].filter(existsSync)
    assert.equal(files.flatMap(rows).length,8*(n+1),'concurrent create or rotation lost a row')
  }
  const all=[log+'.2',log+'.1',log]
  assert.equal(all.flatMap(rows).length,24)
  for (const path of all) assert.ok(statSync(path).size<=1900)
})

test('unsafe backup names never redirect log writes or break a command',t=>{
  const {log,run,cwd}=fixture(t,100)
  const other=join(cwd,'unrelated')
  writeFileSync(other,'unchanged')
  symlinkSync(other,log+'.1')
  assert.equal(run(...read),'file contents\n')
  assert.equal(run(...read),'file contents\n')
  assert.equal(readFileSync(other,'utf8'),'unchanged')
  assert.equal(rows(log).length,1)
  assert.ok(!existsSync(log+'.2'))
})

test('resident daemon accepts the cap per request, without inheriting it across clients',t=>{
  const {cwd,env,log,run}=fixture(t,100)
  delete env.VIF_NO_DAEMON
  env.VIF_DAEMON_DIR=join(cwd,'d')
  env.VIF_DAEMON_IDLE='1'
  const agg=()=>run('agg','item.txt','--mode','count')
  agg()
  agg()
  assert.equal(rows(log+'.1').length,1)
  env.VIF_LOG_MAX_BYTES='invalid'
  agg()
  assert.equal(rows(log).length,2)
})

test('concurrent proxy callbacks rotate independently of long-lived request state',async t=>{
  const proxy=await mockProxy(undefined,[],true,'',{VIF_LOG_MAX_BYTES:'100'})
  t.after(()=>proxy.close())
  const post=async()=>{
    const res=await fetch(proxy.url+'/v1/responses',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({model:'test',input:[]})})
    await res.text()
    assert.equal(res.status,200)
  }
  await Promise.all(Array.from({length:6},post))
  await proxy.restart()
  const log=join(proxy.home,'usage.jsonl')
  assert.deepEqual([log+'.2',log+'.1',log].flatMap(rows).map(r=>r.kind),['proxy','proxy','proxy'])
  assert.ok(!existsSync(log+'.3'))
})
