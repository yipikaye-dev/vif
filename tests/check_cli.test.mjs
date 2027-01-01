import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'vif check '))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'a project')
  mkdirSync(root)
  function run(...args) {
    const result=spawnSync(binary,['check','--root',root,...args],{
      timeout:cliTimeout(15000),encoding:'utf8',env:{...process.env,NODE_TEST_CONTEXT:undefined,VIF_LOG:'',VIF_DEMO:'first'}
    })
    assert.ifError(result.error)
    return result
  }
  return {root,run}
}

test('check streams arbitrarily noisy successes and passes argv and environment to the local runner',t=>{
  const {root,run}=fixture(t)
  const log=join(root,'usage.jsonl')
  const code=`
    if(process.argv[1]!=='; touch injected' || process.env.VIF_DEMO!=='first') process.exit(9)
    for(let i=0;i<6000;++i) console.log('ok '+i+' '+ 'x'.repeat(1024))
    console.log('100% tests passed, 0 tests failed out of 376')`
  const result=run('--log',log,'--',process.execPath,'-e',code,'--','; touch injected')
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/^PASS \(exit 0, [\d.]+s\) — 376 passed\n$/)
  assert.equal(existsSync(join(root,'injected')),false)
  const row=JSON.parse(readFileSync(log,'utf8'))
  assert.equal(row.op,'check')
  assert.equal(row.ok,true)
  assert.ok(row.input_bytes>4*1024*1024)
  assert.equal(row.truncated,false)
  assert.doesNotMatch(JSON.stringify(row),/injected|project/)
})

test('check understands common test summaries and produces bounded JSON',t=>{
  const {run}=fixture(t)
  for(const [line,passed] of [['=== 27 passed, 2 skipped in 1.04s ===',27],['ℹ pass 42',42],['# pass 9',9],
    ['test result: ok. 8 passed; 0 failed\ntest result: ok. 2 passed; 0 failed',10]]){
    const r=run('--json','--max-tokens','64','--',process.execPath,'-e','console.log(process.argv[1])',line)
    assert.equal(r.status,0,r.stderr)
    const out=JSON.parse(r.stdout)
    assert.equal(out.exit_code,0)
    assert.ok(out.duration_ms>0)
    assert.equal(out.passed,passed)
    assert.deepEqual(out.diagnostics,[])
    assert.equal(out.truncated,false)
    assert.ok(Buffer.byteLength(r.stdout)<=256)
  }
})

test('late test counts survive a full diagnostic buffer on failure',t=>{
  const {run}=fixture(t)
  const code=`
    console.log('not ok 200 - HTTP 400\\nnot ok 201 - HTTP 500')
    for(let i=0;i<100;i++) console.error('AssertionError: detail '+i)
    console.log('# pass 199\\n# fail 2')
    process.exitCode=1`
  for(const flag of [[],['--json']]){
    const result=run(...flag,'--max-bytes','512','--',process.execPath,'-e',code)
    assert.equal(result.status,1,result.stderr)
    for(const signal of ['# pass 199','# fail 2','HTTP 400','HTTP 500'])
      assert.ok(result.stdout.includes(signal),signal)
    assert.ok(Buffer.byteLength(result.stdout)<=512)
  }
  const tiny=run('--json','--max-bytes','256','--',process.execPath,'-e',code)
  assert.equal(tiny.status,1)
  assert.deepEqual(JSON.parse(tiny.stdout).diagnostics.slice(0,2),['# pass 199','# fail 2'])
  assert.ok(Buffer.byteLength(tiny.stdout)<=256)
})

test('check expands only in-root Python frames and keeps traceback text across chunks',t=>{
  const {root,run}=fixture(t)
  writeFileSync(join(root,'queue.py'),'first\ncall_worker()\nlast\n')
  writeFileSync(join(root,'..','secret.py'),'NOT_LOCAL')
  const code=`
    console.error('  File "queue.py", line 2, in run')
    setTimeout(() => {
      console.error('    call_worker()')
      console.error('  File "../secret.py", line 1, in worker')
      console.error('  File "/usr/lib/python3.13/io.py", line 4, in read')
      console.error('    low_level_io()')
      console.error('ValueError: invalid argument')
      process.exitCode=1
    },10)`
  const result=run('--json','--',process.execPath,'-e',code)
  assert.equal(result.status,1)
  const data=JSON.parse(result.stdout)
  assert.equal(data.frames.length,1)
  assert.equal(data.frames[0].text,'first\ncall_worker()\nlast')
  assert.ok(data.diagnostics.join('\n').includes('File "queue.py", line 2, in run\n    call_worker()'))
  assert.doesNotMatch(result.stdout,/NOT_LOCAL|low_level_io|python3\.13/)
})

test('check preserves failure status, filters passing noise and confines source excerpts',t=>{
  const {root,run}=fixture(t)
  const lines=['a','b','c','  indented','e','f','g']
  writeFileSync(join(root,'local.cc'),lines.join('\n'))
  writeFileSync(join(root,'..','outside.cc'),'NOT_LOCAL')
  symlinkSync('../outside.cc',join(root,'link.cc'))
  const code=`
    console.log('PASS unrelated')
    for(let n=0;n<10;n++) console.error('local.cc:4:1: error: too many arguments')
    console.error('../outside.cc:1:2: error: invalid')
    console.error('link.cc:1:2: error: invalid')
    process.exitCode=7`
  const args=['--',process.execPath,'-e',code]
  const plain=run(...args)
  assert.equal(plain.status,7)
  assert.match(plain.stdout,/FAIL \(exit 7,/)
  assert.match(plain.stdout,/local\.cc:2-6\nb\nc\n  indented\ne\nf/)
  assert.doesNotMatch(plain.stdout,/NOT_LOCAL|unrelated/)
  const data=JSON.parse(run('--json',...args).stdout)
  assert.equal(data.exit_code,7)
  assert.equal(data.diagnostics.length,3)
  assert.equal(data.frames.length,1)
  assert.equal(data.frames[0].text,lines.slice(1,6).join('\n'))
  const small=run('--json','--max-bytes','256',...args)
  assert.equal(small.status,7)
  assert.ok(Buffer.byteLength(small.stdout)<=256)
  assert.equal(JSON.parse(small.stdout).truncated,true)
})

test('check extracts a real failed Node test with non-overlapping source windows and no absolute root',t=>{
  const {root,run}=fixture(t)
  writeFileSync(join(root,'js.test.mjs'),[
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('broken contract',()=>{",
    "  const actual = 2",
    "  assert.equal(actual,3)",
    "})",
    "// eof"
  ].join('\n'))
  const result=run('--json','--',process.execPath,'--test','js.test.mjs')
  assert.equal(result.status,1,result.stderr)
  const data=JSON.parse(result.stdout)
  assert.ok(data.failures.some(s=>s.includes('broken contract')))
  assert.equal(data.frames.length,1)
  assert.match(data.frames[0].text,/assert\.equal\(actual,3\)/)
  assert.doesNotMatch(result.stdout,/vif%20check|vif check /)
})

test('check requires -- before a command, rejects invalid budgets and terminates long jobs',t=>{
  const {run}=fixture(t)
  for(const args of [['--'],['node','--test'],['--max-bytes','10','--','make'],['--timeout-ms','0','--','ctest']]){
    const r=run(...args)
    assert.notEqual(r.status,0)
    assert.match(r.stderr,/vif:/)
  }
  const slow=run('--json','--timeout-ms','100','--',process.execPath,'-e','setInterval(()=>{},1000)')
  assert.equal(slow.status,124)
  assert.equal(JSON.parse(slow.stdout).timed_out,true)
})

test('check distinguishes output EOF from exit and preserves the delayed status',t=>{
  const {run}=fixture(t)
  const r=run('--json','--','/bin/sh','-c','exec >&- 2>&-; sleep 0.2; exit 23')
  assert.equal(r.status,23,r.stderr)
  const data=JSON.parse(r.stdout)
  assert.equal(data.exit_code,23)
  assert.equal(data.timed_out,false)
  assert.ok(data.duration_ms>=180)
})

// A runner can exit before its worker closes the pipe, or both can close
// the pipe and remain alive. Check the worker itself in either case.
const worker='sleep 10 & echo "$!" > worker.pid'
async function assertWorkerStopped(root) {
  const pid=Number(readFileSync(join(root,'worker.pid'),'utf8'))
  assert.ok(pid>1)
  for(let i=0;i<100;++i) {
    try {
      process.kill(pid,0)
      // A container's PID 1 may leave an orphaned zombie unreaped.
      if(process.platform==='linux' && /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`,'utf8'))) return
    } catch(e) {
      if(e.code==='ESRCH'||e.code==='ENOENT') return
      throw e
    }
    await wait(10)
  }
  assert.fail('check left a worker running')
}

test('check detects fast exit even when a worker inherits the output pipe',async t=>{
  const {root,run}=fixture(t)
  const r=run('--timeout-ms','2000','--','/bin/sh','-c',worker+'; exit 0')
  assert.equal(r.status,0,r.stderr)
  assert.match(r.stdout,/^PASS \(exit 0,/)
  await assertWorkerStopped(root)
})

test('check drains a final diagnostic even when a descendant keeps the pipe open',async t=>{
  const {root,run}=fixture(t)
  const r=run('--timeout-ms','2000','--','/bin/sh','-c',worker+'; sleep 0.02; echo "error: late diagnostic" >&2; exit 7')
  assert.equal(r.status,7,r.stderr)
  assert.match(r.stdout,/error: late diagnostic/)
  await assertWorkerStopped(root)
})

test('check still times out the entire group after output EOF',async t=>{
  const {root,run}=fixture(t)
  const r=run('--timeout-ms','500','--','/bin/sh','-c','exec >&- 2>&-; '+worker+'; wait')
  assert.equal(r.status,124,r.stderr)
  assert.match(r.stdout,/^TIMEOUT \(exit 124,/)
  await assertWorkerStopped(root)
})

test('check still cancels the entire group on Ctrl-C after output EOF',async t=>{
  const {root}=fixture(t)
  const child=spawn(binary,['check','--root',root,'--timeout-ms','5000',
    '--','/bin/sh','-c','exec >&- 2>&-; '+worker+'; wait'],{
    env:{...process.env,VIF_LOG:''},timeout:8000,killSignal:'SIGKILL'
  })
  const done=once(child,'close')
  // The shell opens the file before echo writes the PID. Wait for the
  // complete record before signalling the process group, even under TSan.
  const pidFile=join(root,'worker.pid')
  while(child.exitCode===null && !child.signalCode &&
    !(existsSync(pidFile) && /^[1-9]\d*\n$/.test(readFileSync(pidFile,'utf8')))) await wait(10)
  child.kill('SIGINT')
  assert.deepEqual(await done,[130,null])
  await assertWorkerStopped(root)
})
