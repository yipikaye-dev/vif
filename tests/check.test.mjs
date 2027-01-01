import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, dirname, delimiter} from 'node:path'
import {spawnSync} from 'node:child_process'
import {binary, cliTimeout} from './mcp.mjs'
import {tasks,setup,checkArgv} from '../eval/fixtures.mjs'

function project(t) {
  const dir=mkdtempSync(join(tmpdir(),'vif check '))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'root')
  mkdirSync(root)
  return root
}

const call=args=>({method:'tools/call',params:{name:'run_check',arguments:args}})
function ask(root, messages, flags=['--allow-exec']) {
  const result=spawnSync(binary,['mcp','--root',root,...flags],{
    env:{PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(delimiter),VIF_TEST_PRIVATE:'hidden-in-parent'},
    input:messages.map((msg,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,...msg})+'\n').join(''),
    timeout:cliTimeout(18000),encoding:'utf8'
  })
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr)
  const responses=result.stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(responses.map(msg=>msg.id),messages.map((_,i)=>i+1))
  return responses
}
function decode(msg, max_bytes=32768){
  assert(!msg.error && !msg.result.isError, JSON.stringify(msg))
  const text=msg.result.content[0].text
  assert(Buffer.byteLength(text)<=max_bytes)
  return JSON.parse(text)
}
const ping={method:'ping'}
const list={method:'tools/list'}

test('MCP execution requires explicit startup opt-in, never a query parameter',t=>{
  const root=project(t)
  const [schema,denied,after]=ask(root,[list,call({argv:['make'],allow_exec:true}),ping],[])
  assert.deepEqual(schema.result.tools.map(tool=>tool.name),['code_query','web_query'])
  assert.equal(denied.error.code,-32602)
  assert(after.result)
  const [enabled]=ask(root,[list])
  const check=enabled.result.tools.find(tool=>tool.name==='run_check')
  assert.equal(check.annotations.readOnlyHint,false)
  assert.equal(check.annotations.destructiveHint,true)
  for (const args of [['--check-argv','["make"]'],['--allow-exec','--check-argv','null']])
    assert.notEqual(spawnSync(binary,['mcp','--root',root,...args],{input:''}).status,0)
})

test('rejects shell, command strings, unsafe switches, traversal and non-pinned argv',t=>{
  const root=project(t)
  writeFileSync(join(root,'../outside.js'),'throw Error("outside")')
  symlinkSync('../outside.js',join(root,'link.js'))
  const bad = [
    {argv:'make test'}, {argv:[]}, {argv:['sh','-c','echo hi']}, {argv:['node','-e','0']},
    {argv:['node','--test','../outside.js']}, {argv:['node','--test','link.js']},
    {argv:['node','--test','--help']}, {argv:['node','--test','/etc/passwd']},
    {argv:['make','-f','other']}, {argv:['npm','test','; echo hi']},
    {argv:['cc','-fsyntax-only','@args']}, {argv:['make'],cwd:'/tmp'}, {argv:['make'],env:{}},
    {argv:['make'],timeout_ms:0}, {argv:['make'],timeout_ms:120001}
  ]
  for(const msg of ask(root,bad.map(call))) assert.equal(msg.result.isError,true)
  const locks=['--allow-exec','--check-argv',JSON.stringify(checkArgv)]
  for(const msg of ask(root,[call({argv:['make']}),call({argv:checkArgv})],locks))
    assert.equal(msg.result.isError,true)
})

test('returns a failing assertion with the test frame and related implementation in one call',t=>{
  const root=project(t)
  const task=tasks('http://127.0.0.1:12345','check').check
  setup(root,task)
  const [msg,small,after]=ask(root,[call({argv:checkArgv}),call({argv:checkArgv,max_bytes:256}),ping],
    ['--allow-exec','--check-argv',JSON.stringify(checkArgv)])
  const result=decode(msg)
  assert.equal(result.exit_code,1)
  assert.equal(result.timed_out,false)
  assert(result.failures.includes(task.expected.test))
  assert(result.frames.some(f=>f.path===checkArgv[2] && f.text.includes('assert.equal')))
  assert(result.related.some(f=>f.path===task.expected.path && f.text.includes('subtotal > offer.minimumCents')))
  assert(!JSON.stringify(result).includes('adds multiple items without a voucher'))
  assert(decode(small,256).truncated)
  assert(after.result)
})

test('compiler locations are confined, exact and independent of passing noise',t=>{
  const root=project(t)
  writeFileSync(join(root,'main.cpp'),'void f() {\n  unknown();\n}\n')
  writeFileSync(join(root,'../secret.cc'),'PRIVATE_CONTENT')
  symlinkSync('../secret.cc',join(root,'secret.cc'))
  writeFileSync(join(root,'failed.mjs'),[
    "console.error('main.cpp:2:3: error: undeclared identifier')",
    "console.error('secret.cc:1:1: error: cannot open')",
    "console.error('../secret.cc:1:1: error: invalid')",
    "console.error('PASS noise')",
    "process.exitCode=1"
  ].join('\n'))
  const result=decode(ask(root,[call({argv:['node','--test','failed.mjs']})])[0])
  assert(result.frames.some(f=>f.path==='main.cpp' && f.line===2 && f.text==='  unknown();'))
  assert(!JSON.stringify(result).includes('PRIVATE_CONTENT'))
})

test('a timeout terminates the runner group, output limits hold and MCP stays live',t=>{
  const root=project(t)
  writeFileSync(join(root,'stall.mjs'),'setInterval(()=>{},1000)')
  writeFileSync(join(root,'flood.mjs'),"for(let n=0;n<3000;++n)console.log('x'.repeat(2048))")
  writeFileSync(join(root,'clean.mjs'),"if(process.env.VIF_TEST_PRIVATE)process.exitCode=1")
  const run=(file,opts={})=>call({argv:['node','--test',file+'.mjs'],...opts})
  const [slow,flood,clean,after]=ask(root,[run('stall',{timeout_ms:250}),
    run('flood',{timeout_ms:8000,max_tokens:256}),run('clean'),ping])
  assert.equal(decode(slow).timed_out,true)
  assert.equal(decode(flood,1024).truncated,true)
  const good=decode(clean)
  assert.equal(good.exit_code,0)
  assert.deepEqual(good.frames,[])
  assert.deepEqual(good.diagnostics,[])
  assert(after.result)
})

test('evidence caps mark a response incomplete even with a generous byte budget',t=>{
  const root=project(t)
  writeFileSync(join(root,'many.mjs'),
    "for(let i=0;i<90;i++)console.error('error: failure '+i)\nprocess.exitCode=1")
  const result=decode(ask(root,[call({argv:['node','--test','many.mjs']})])[0])
  assert.equal(result.truncated,true)
  assert.equal(result.diagnostics.length,64)
})

test('fallback tail stays valid UTF-8 and retains line boundaries',t=>{
  const root=project(t)
  writeFileSync(join(root,'Makefile'),"check:\n\t@printf '%s\\n' '"+'Ω'.repeat(1400)+"' 'runner ended' && exit 1\n")
  const result=decode(ask(root,[call({argv:['make','check']})])[0])
  assert.equal(result.truncated,true)
  assert(result.diagnostics.some(line=>line.includes('\nrunner ended\n')))
  assert(!JSON.stringify(result).includes('�'))
})
