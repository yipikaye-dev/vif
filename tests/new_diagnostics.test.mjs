import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

// Synthetic output only. Do not require the respective toolchains or invoke
// package managers in CTest. Feed the same bytes to the streamed and stdin parsers.
function fixture(t, file) {
  const cwd = mkdtempSync(join(tmpdir(), 'vif-build-diagnostics-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  if (file) writeFileSync(join(cwd,file), 'top\nACTIONABLE_SOURCE\nend\n')
  const run = (args,input,status) => {
    const r = spawnSync(binary,args,{cwd,input,encoding:'utf8',timeout:cliTimeout(8000),
      env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:''}})
    assert.ifError(r.error)
    assert.equal(r.status,status,r.stderr || r.stdout)
    return r.stdout
  }
  return {
    check: (raw,status=7) => run(['check','--','/bin/sh','-c','printf "%s" "$1"; exit "$2"',
      'fixture',raw,String(status)],'',status),
    filter: (kind,raw) => run(['filter',kind],raw,0),
    route: command => run(['route','--format','plain',command],'',0).trim(),
    routed: (command,raw) => {
      assert.equal(run(['route','--format','plain',command],'',0).trim(),'vif run -- '+command)
      const [program,...args]=command.split(' ')
      const standIn=join(cwd,program)
      writeFileSync(standIn,'#!/bin/sh\n/bin/cat\nexit 17\n',{mode:0o700})
      return run(['run','--',standIn,...args],raw,17)
    }
  }
}

const noise = 'verbose progress chatter\n'.repeat(130)
const issues = [
  ['golangci-lint','main.go','main.go:2:5: ignored result of Close (errcheck)','ignored result','errcheck'],
  ['go-build','main.go','main.go:2:5: undefined: unresolved','undefined: unresolved'],
  ['go-vet','main.go','vet: main.go:2:5: fmt.Printf format %s has arg count of wrong type int','fmt.Printf format'],
  ['biome','app.ts','app.ts:2:5 lint/suspicious/noExplicitAny ━━━━━━━━━━\n\n  × Unexpected any. Specify a different type.',
    'lint/suspicious/noExplicitAny','Unexpected any'],
  ['prettier',null,'[warn] pretty.ts','pretty.ts','prettier'],
  ['flake8','app.py','app.py:2:5: F401 unused import','unused import','F401'],
  ['pylint','app.py','app.py:2:0: C0114: Missing module docstring (missing-module-docstring)','C0114','Missing module docstring'],
  ['rubocop','app.rb','app.rb:2:5: C: [Correctable] Style/StringLiterals: Prefer single quotes','Style/StringLiterals','Prefer single quotes'],
  ['gradle','Worker.java','Worker.java:2: error: cannot find symbol','cannot find symbol'],
  ['mvn','Worker.java','[ERROR] Worker.java:[2,5] incompatible types','incompatible types'],
  ['dotnet-build','Worker.cs','Worker.cs(2,5): error CS0103: Unbound name queue [Worker.csproj]','CS0103','Unbound name queue'],
  ['prisma','schema.prisma','Error code: P1012\nerror: Field id is already defined\n  -->  schema.prisma:2','P1012','Field id is already defined']
]
for (const [kind,file,example,...probes] of issues) test(kind+' keeps actionable diagnostics and groups repeated failures',t=>{
  const {check,filter}=fixture(t,file)
  const raw=noise+(example+'\n').repeat(8)
  const plain=check(raw)
  if (file) assert.match(plain,/ACTIONABLE_SOURCE/,plain)
  const compact=filter(kind,raw)
  assert.doesNotMatch(compact,/ACTIONABLE_SOURCE/)
  for (const out of [plain,compact]) {
    assert.doesNotMatch(out,/verbose progress chatter/)
    assert.ok(Buffer.byteLength(out)<Buffer.byteLength(raw))
    for (const token of [...probes,'x8']) assert.ok(out.includes(token),token+' missing in '+out)
  }
  assert.equal(filter(kind,example+'\n'),example+'\n')
  assert.equal(filter(kind,noise),noise)
})

const failures = [
  ['rspec','queue_spec.rb','Failures:\n  1) Queue retries\nFailure/Error: expect(attempt).to eq(9)\n  expected: 9\n  got: 2\n  # ./queue_spec.rb:2',
    '24 examples, 1 failure, 3 pending','Queue retries','got: 2'],
  ['phpunit','Test.php','1) QueueTest::testRetry\nFailed asserting that 2 matches expected 9.\nTest.php:2',
    'Tests: 24, Assertions: 42, Failures: 1, Skipped: 3.','QueueTest::testRetry','Failed asserting'],
  ['gradle','Test.java','QueueTest > testRetry FAILED\n  org.opentest4j.AssertionFailedError: expected 9 at Test.java:2',
    '24 tests completed, 1 failed, 3 skipped','QueueTest > testRetry','expected 9'],
  ['mvn','Test.java','[ERROR] QueueTest.testRetry  Time elapsed: 0.1 s  <<< FAILURE!\nAssertionFailedError: expected 9\n  at test(Test.java:2)',
    '[ERROR] Tests run: 24, Failures: 1, Errors: 0, Skipped: 3','QueueTest.testRetry','expected 9'],
  ['dotnet-test','Test.cs','Failed QueueTest.Retry [8 ms]\n  Assert.Equal() Failure\n  Expected: 9\n  Actual: 2\n  at QueueTest.Retry() in Test.cs:line 2',
    'Failed!  - Failed: 1, Passed: 20, Skipped: 3, Total: 24','QueueTest.Retry','Actual: 2']
]
test('every new diagnostic command routes safely and preserves nonzero exit status',t=>{
  const {filter,routed,route}=fixture(t)
  const commands={
    'golangci-lint':'golangci-lint run ./...', 'go-build':'go build', 'go-vet':'go vet ./...',
    biome:'biome lint app.ts', prettier:'prettier --check app.ts', flake8:'flake8 app.py',
    pylint:'pylint app.py', rubocop:'rubocop app.rb', rspec:'rspec', gradle:'gradle test',
    mvn:'mvn test','dotnet-build':'dotnet build','dotnet-test':'dotnet test',
    phpunit:'phpunit', prisma:'prisma validate'
  }
  for (const [kind,command] of Object.entries(commands)) {
    const body=[...issues,...failures].find(([key])=>key===kind)[2]
    const raw=noise+body+'\n'
    const compact=routed(command,raw)
    assert.ok(Buffer.byteLength(compact)<Buffer.byteLength(raw),kind)
    assert.equal(compact,filter(kind,raw),kind)
  }
  for (const command of [
    'go build -o bin/out', 'go vet -fix ./...', 'golangci-lint run --fix',
    'prettier --write app.ts', 'biome check --write .', 'flake8 --output-file log',
    'pylint --output-format json', 'rubocop -A', 'rspec --format json',
    'gradle publish', 'mvn deploy', 'dotnet build --output out', 'dotnet test --logger trx',
    'phpunit --log-junit out.xml', 'prisma migrate deploy'
  ]) assert.equal(route(command),command)
})
for (const [kind,file,body,totals,...probes] of failures) test(kind+' keeps test name, assertion, frame and totals',t=>{
  const {check,filter}=fixture(t,file)
  const raw=noise+body+'\n'+totals+'\n'
  const plain=check(raw)
  assert.match(plain,/ACTIONABLE_SOURCE/,plain)
  for (const out of [plain,filter(kind,raw)]) {
    assert.doesNotMatch(out,/verbose progress chatter/)
    for (const probe of [...probes,totals,file]) assert.ok(out.includes(probe),probe+' missing in '+out)
  }
})

test('success totals exclude skipped tests and retain warnings',t=>{
  const {check}=fixture(t,'Worker.cs')
  for (const summary of [
    '24 examples, 0 failures, 3 pending', '24 tests completed, 3 skipped',
    'Tests: 24, Assertions: 42, Skipped: 3.',
    '[INFO] Tests run: 24, Failures: 0, Errors: 0, Skipped: 3',
    'Passed!  - Failed: 0, Passed: 21, Skipped: 3, Total: 24'
  ]) assert.match(check(noise+summary+'\n',0),/^PASS .*21 passed, 3 skipped/)
  assert.match(check('OK (24 tests, 42 assertions)\n',0),/^PASS .*24 passed/)
  const warning=check('Worker.cs(2,5): warning CS0219: Assigned but never used\n',0)
  assert.match(warning,/0 errors, 1 warning/)
  assert.match(warning,/ACTIONABLE_SOURCE/)
})

for (const [file,body,probe] of [
  ['CMakeLists.txt','CMake Error at CMakeLists.txt:2 (add_library):\n  Cannot find source file','Cannot find source'],
  ['app.cc','app.cc:2:3: fatal error: missing.h file not found','missing.h'],
  ['app.tsx','app.tsx:2:3\nType error: Unknown identifier','Unknown identifier'],
  ['app.js','app.js:2:3: ERROR: Unexpected token','Unexpected token'],
  ['index.js','ERROR in ./index.js 2:4\nModule parse failed: invalid export','invalid export']
]) test('build diagnostic context for '+file,t=>{
  const {check}=fixture(t,file)
  const out=check(noise+body+'\n')
  assert.match(out,/ACTIONABLE_SOURCE/,out)
  assert.ok(out.includes(probe),out)
})

test('successful builds keep only completion and representative warning context',t=>{
  const {check,filter}=fixture(t,'worker.cpp')
  const raw=noise+'worker.cpp:2:5: warning: unused variable [-Wunused-variable]\n'.repeat(40)+'[100%] Built target worker\n'
  const out=check(raw,0)
  for(const token of ['PASS','40 warnings','-Wunused-variable','x40','ACTIONABLE_SOURCE','Built target worker'])
    assert.ok(out.includes(token),out)
  assert.doesNotMatch(out,/verbose progress/)
  for(const [kind,line] of [['gradle','BUILD SUCCESSFUL in 4s'],['mvn','[INFO] BUILD SUCCESS'],
    ['dotnet-build','Build succeeded.'],['prettier','All matched files use Prettier code style!']]) {
    assert.ok(check(noise+line+'\n',0).includes(line))
    assert.equal(filter(kind,noise+line+'\n'),line+'\n')
  }
  assert.match(check('warning: missing release metadata\n',0),/missing release metadata/)
})

test('Gradle summary preserves the reason even without a compiler location',t=>{
  const {check,filter}=fixture(t)
  const raw=noise+'* What went wrong:\nExecution failed for task :test.\n> Missing fixture\n* Try:\n'+noise
  for(const out of [check(raw),filter('gradle',raw)]) {
    assert.match(out,/Execution failed for task :test/)
    assert.match(out,/Missing fixture/)
    assert.doesNotMatch(out,/verbose progress/)
  }
})
