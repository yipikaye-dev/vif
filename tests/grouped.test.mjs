import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'vif-diagnostics-'))
  t.after(() => rmSync(cwd, {recursive:true,force:true}))
  mkdirSync(join(cwd,'src'))
  for (const file of ['example.ts', 'app.py', 'lib.rs', 'spec.js', 'app_test.go'])
    writeFileSync(join(cwd,'src',file), 'first\nSOURCE_2\nthird\nfourth\nfifth\nsixth\nseventh\nSOURCE_8\n')
  return (args,input='',status=0)=>{
    const out=spawnSync(binary,args,{cwd,timeout:cliTimeout(8000),encoding:'utf8',input,
      env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',PATH:cwd+':'+process.env.PATH}})
    assert.ifError(out.error)
    assert.equal(out.status,status,out.stderr||out.stdout)
    return out
  }
}

function check(run,text,options=[],code=1) {
  // check uses /dev/null for stdin. Split each sample over many pipe reads.
  return run(['check',...options,'--','/bin/sh','-c','printf "%s" "$1"; exit "$2"','sample',text,String(code)],'',code).stdout
}

const cases = {
  tsc: [i=>`src/example.ts(${i},4): error TS2322: Type invalid ${i}`,
     'src/example.ts:8:4 - error TS9999: Late issue', 'TS2322', 'TS9999'],
  eslint: [i=>`src/example.ts\n  ${i}:6  error  Unexpected name ${i}    no-undef`,
    'src/example.ts\n  8:3  warning  Unused value   @typescript-eslint/no-unused-vars','no-undef','@typescript-eslint/no-unused-vars'],
  ruff: [i=>`src/app.py:${i}:1: F401 [*] Unused import ${i}`,
    'E402 Module import not at top of file\n --> src/app.py:8:1','F401','E402'],
  mypy: [i=>`src/app.py:${i}: error: Bad type ${i}  [assignment]`,
    'src/app.py:8:4: error: Has no attribute  [attr-defined]','[assignment]','[attr-defined]'],
  'cargo-check': [i=>`error[E0308]: mismatched type ${i}\n  --> src/lib.rs:${i}:9`,
    'error[E0425]: unresolved name\n  --> src/lib.rs:8:3','E0308','E0425'],
  'cargo-clippy': [i=>`warning: issue ${i}\n  --> src/lib.rs:${i}:9\n   |\n   = note: #[warn(clippy::needless_return)] on by default`,
    'error: bad style\n --> src/lib.rs:8:3\n = help: https://rust-lang.github.io/rust-clippy/master/index.html#manual_contains','clippy::needless_return','clippy::manual_contains']
}

for(const [kind,[sample,last,rule,late]] of Object.entries(cases)) test(`${kind} retains each rule, counts repeated examples and expands both locations`, t=>{
  const run=fixture(t)
  const raw=Array.from({length:500},(_,i)=>sample(i+2)).join('\n')+'\n'+last+'\n'
  const plain=check(run,raw,['--max-bytes','1024'])
  const grouped=run(['filter',kind],raw).stdout
  for(const out of [plain,grouped]) {
    for(const token of [rule,late,'x500']) assert.ok(out.includes(token),out.slice(0,500))
    assert.ok(Buffer.byteLength(out)<=1024)
  }
  for (const snippet of ['SOURCE_2','SOURCE_8']) assert.ok(plain.includes(snippet),plain)
  const json=JSON.parse(check(run,raw,['--json']))
  assert.ok(json.diagnostics.some(d=>d.includes(rule)&&d.includes('x500')))
  assert.ok(json.frames.some(f=>f.text.includes('SOURCE_8')))
})

const suites = {
  pytest: ['________ test_retry ________\n> assert delay == 9\nE   assert 2 == 9\nsrc/app.py:2: AssertionError\nFAILED src/app.py::test_retry - assert 2 == 9',
    '=== 1 failed, 19 passed, 2 skipped in 0.1s ===','test_retry','2 == 9','src/app.py:2'],
  'go-test': ['--- FAIL: TestRetry (0.00s)\n    src/app_test.go:2: got 2, want 9\nFAIL\texample.io/worker\t0.001s',
    '', 'TestRetry','got 2, want 9','src/app_test.go:2'],
  jest: ['FAIL  src/spec.js\n  ● queue › delay\n    Expected: 9\n    Received: 2\n    at Object.run (src/spec.js:2:8)',
    'Test Suites: 1 failed, 1 total\nTests: 1 failed, 2 skipped, 19 passed, 22 total','queue › delay','Received: 2','src/spec.js:2'],
  vitest: [' FAIL  src/spec.js > queue > delay\nAssertionError: expected 2 to be 9\n ❯ src/spec.js:2:8',
    'Test Files  1 failed (1)\nTests  1 failed | 19 passed | 2 skipped (22)','queue > delay','expected 2 to be 9','src/spec.js:2'],
  playwright: ['  1) [chromium] › src/spec.js:2:5 › queue › delay \nError: expect(received).toBe(expected)\nExpected: 9\nReceived: 2',
    '1 failed\n2 skipped\n19 passed (2.3s)','queue › delay','Received: 2','src/spec.js:2']
}
for(const [kind,[body,totals,title,assertion,location]] of Object.entries(suites)) test(`${kind} keeps suite, assertion, location, totals and source`, t=>{
  const run=fixture(t)
  const input='ok passing test\n'.repeat(200)+body+'\n'+totals+'\n'
  const plain=check(run,input)
  for(const out of [plain,run(['filter',kind],input).stdout]) {
    for (const text of [title,assertion,location,...totals.split('\n')]) assert.ok(out.includes(text),out)
    assert.doesNotMatch(out,/ok passing test/)
  }
  assert.match(plain,/SOURCE_2/)
})

test('project-wide tsc errors and pytest collection failures survive alongside summaries',t=>{
  const run=fixture(t)
  const global='error TS18003: No inputs were found in config file tsconfig.json.'
  const ts='src/example.ts(2,4): error TS2339: Property absent\n'.repeat(100)+global+'\n'
  const error='ERROR tests/test_main.py - ModuleNotFoundError: No module named unavailable'
  const py='ok normal test\n'.repeat(100)+error+'\n1 error in 0.30s\n'
  for (const out of [check(run,ts),run(['filter','tsc'],ts).stdout]) {
    assert.match(out,/101 errors/)
    assert.match(out,/TS2339.*x100/)
    assert.ok(out.includes(global),out)
    assert.doesNotMatch(out,/:0:/)
  }
  for (const out of [check(run,py),run(['filter','pytest'],py).stdout]) {
    assert.ok(out.includes(error),out)
    assert.match(out,/1 error in 0.30s/)
    assert.doesNotMatch(out,/ok normal test/)
  }
})

test('successful checks keep skipped totals and lint warnings, grouped by file',t=>{
  const run=fixture(t)
  const pass=check(run,'Tests: 2 skipped, 19 passed, 21 total\n',[],0)
  assert.match(pass,/19 passed.*2 skipped/)
  const raw='src/example.ts\n  2:6  warning  Unexpected name   no-undef\nsrc/spec.js\n  8:6  warning  Other name   no-undef\n'
  const out=check(run,raw,[],0)
  assert.match(out,/^PASS/)
  assert.match(out,/src\/example.ts:2/)
  assert.match(out,/src\/spec.js:8/)
  const tap=check(run,'not ok 1 - fails\n# pass 7\n# fail 1\n# skipped 3\n')
  assert.match(tap,/# pass 7\n# fail 1\n# skipped 3/)
})

test('huge diffs include later source and test hunks, rename and deletion metadata, and exact omission counts',t=>{
  const run=fixture(t)
  const files=[
    ['package-lock.json','@@ -1 +1,8000 @@\n'+'+dependency\n'.repeat(8000)],
    ['src/main.js','@@ -1 +1,2000 @@\n+first hunk\n'+'+added\n'.repeat(1999)+'@@ -200 +2200 @@\n-old\n+second hunk\n'],
    ['tests/main.js','@@ -1 +1 @@\n-a\n+important regression\n'],
    ['src/new.js','similarity index 100%\nrename from src/old.js\nrename to src/new.js\n'],
    ['src/gone.js','deleted file mode 100644\n--- a/src/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted\n']
  ]
  const chunks=files.map(([file,body])=>'diff --git a/'+(file==='src/new.js'?'src/old.js':file)+' b/'+file+'\n'+body)
  const out=run(['filter','git-diff'],chunks.join('')).stdout
  assert.ok(Buffer.byteLength(out)<=8192)
  for (const needle of ['+first hunk','+second hunk','+important regression','rename from src/old.js','rename to src/new.js','deleted file mode','-deleted'])
    assert.ok(out.includes(needle),needle)
  for (const block of out.split(/(?=^diff --git )/m).slice(1)) {
    const original=chunks.find(s=>s.startsWith(block.split('\n')[0]))
    const lines=block.trimEnd().split('\n')
    const marker=lines.at(-1).match(/^\[(\d+) diff lines omitted\]$/)
    const missing=marker ? Number(marker[1]) : 0
    assert.equal(lines.length-(marker?1:0)+missing,original.trimEnd().split('\n').length)
  }
})

test('non-zero gh pr checks retains pending and failing URLs, exact status and stderr',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'vif-checks-'))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const path=join(cwd,'gh')
  const raw='unit\tpass\t3s\thttps://example.test/success\n'.repeat(100)+
    'required\tfail\t5s\thttps://example.test/failure\nwaiting\tpending\t0s\thttps://example.test/queued\n'
  writeFileSync(path,'#!/bin/sh\ncat\necho GH >&2\nexit 8\n',{mode:0o700})
  const run=fixture(t)
  const result=run(['run','--',path,'pr','checks'],raw,8)
  assert.equal(result.stderr,'GH\n')
  assert.match(result.stdout,/100 passed/)
  assert.doesNotMatch(result.stdout,/success/)
  assert.match(result.stdout,/required fail 5s https:\/\/example.test\/failure/)
  assert.match(result.stdout,/waiting pending 0s https:\/\/example.test\/queued/)
  for (const text of [raw+'not a checks row\n','pending\tpending\n'])
    assert.equal(run(['run','--',path,'pr','checks'],text,8).stdout,text)
})

test('lint output is confined to the project and stdin filters never open a referenced file',t=>{
  const run=fixture(t)
  const line='src/example.ts:2:4: Unexpected name [Error/no-undef]\n'
  const input=line.repeat(50)+'../src/example.ts:8: error: invalid [test-rule]\n'
  const plain=check(run,input)
  assert.match(plain,/src\/example.ts:2:4: error no-undef: Unexpected name \(x50\)/)
  assert.match(plain,/SOURCE_2/)
  assert.doesNotMatch(plain,/SOURCE_8/)
  const grouped=run(['filter','eslint'],input).stdout
  assert.match(grouped,/x50/)
  assert.doesNotMatch(grouped,/SOURCE_/)
  const raw='a'.repeat(1100)+'\n'
  assert.equal(run(['filter','eslint'],raw).stdout,raw)
})

test('long assertion differences cannot crowd out the project frame or subsequent suites',t=>{
  const run=fixture(t)
  const input='FAIL src/spec.js\n ● first assertion\n'+
    Array.from({length:100},(_,i)=>'Expected: a very long text here '+i).join('\n')+
    '\n at Object.test (src/spec.js:2:5)\nFAIL src/example.ts\n ● second assertion\n'+
    'Expected: true\nReceived: false\n at Object.test (src/example.ts:8:5)\nTests: 2 failed, 30 passed, 1 skipped\n'
  const out=JSON.parse(check(run,input,['--json']))
  assert.equal(out.passed,30)
  assert.equal(out.skipped,1)
  assert.equal(out.truncated,true)
  assert.ok(out.frames.some(f=>f.line===2&&f.path==='src/spec.js'))
  assert.ok(out.frames.some(f=>f.line===8&&f.path==='src/example.ts'))
  assert.ok(out.failures.some(f=>f.includes('first assertion')))
  assert.ok(out.failures.some(f=>f.includes('second assertion')&&f.includes('Received: false')))
})

for (const kind of ['jest','vitest']) test(`${kind} deep equality keeps both sides of an asymmetric diff`,t=>{
  const run=fixture(t)
  const title=kind==='jest'?'FAIL src/spec.js\n ● queue › retry':'FAIL src/spec.js > queue > retry'
  const input=[title,'expect(received).toEqual(expected)','- Expected  - 1','+ Received  + 1',
    '- 1234 '+ '🦀'.repeat(500),'+ 5678','at Object.run (src/spec.js:2:8)',
    'Tests: 1 failed, 9 passed, 10 total'].join('\n')
  const cli=check(run,input)
  for(const output of [cli,run(['filter',kind],input).stdout]) {
    for(const line of ['- Expected','+ Received','- 1234','+ 5678','src/spec.js:2:8','9 passed','[truncated]'])
      assert.ok(output.includes(line),output)
    assert.doesNotMatch(output,/�/)
    assert.ok(Buffer.byteLength(output)<1024)
  }
  assert.match(cli,/SOURCE_2/)
})

test('verbose Go output counts test events without inventing totals in quiet runs', t=>{
  const run=fixture(t)
  const body='--- FAIL: TestRetry (0.10s)\n    src/app_test.go:2: got 2, want 9\n'
  const text='--- PASS: TestOne (0.0s)\n'.repeat(100)+body+'--- SKIP: TestOffline (0.00s)\n'
  for (const out of [check(run,text),run(['filter','go-test'],text).stdout]) {
    assert.match(out,/Go test events: 100 passed, 1 failed, 1 skipped/)
    assert.match(out,/TestRetry/)
  }
  assert.doesNotMatch(check(run,body),/Go test events:/)
})
