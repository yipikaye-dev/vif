import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, cliTimeout} from './mcp.mjs'

function invoke(args,input='',env={},status=0) {
  const r=spawnSync(binary,args,{timeout:cliTimeout(10000),input,encoding:'utf8',maxBuffer:8*1024*1024,
    env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',...env}})
  assert.ifError(r.error)
  assert.equal(r.status,status,r.stderr)
  return r
}

test('only finite, literal, reviewed argv are eligible for workflow hooks',()=>{
  const route=(cmd,env)=>invoke(['route',cmd],'',env).stdout.trimEnd()
  for(const cmd of [
    'git add --dry-run .','git commit --dry-run','git branch -vv','git show HEAD','git stash list',
    'gh run view 228 --log-failed','gh run list --limit 10','npm audit','pnpm audit','npm outdated',
    'cargo build --locked','cmake --build build','make -j4','ninja','next build','vite build','webpack','turbo run build',
    'docker build .','docker images','docker compose ps','docker compose logs --tail 20 api',
    'kubectl describe pod app','kubectl events -A','kubectl -n prod top pods','terraform plan -input=false',
    'aws ec2 describe-instances'
  ]) {
    assert.equal(route(cmd),'vif run -- '+cmd)
    assert.equal(route(cmd,{VIF_ROUTE_BYPASS:'1'}),cmd)
  }
  assert.equal(route('cargo test'),'vif check -- cargo test')
  for(const cmd of [
    'git commit -n','git branch new','git branch -D dev','git fetch','git add .','git commit -m push','git stash pop','git push',
    'git pull','git show --ext-diff','git show --output=out','gh run view --web','gh run view 33 --json status',
    'gh run rerun 12','gh run-view 1','gh run view 42 | head','docker compose logs -f','docker build --push .',
    'kubectl events --watch','kubectl top pods -o yaml','terraform apply','terraform plan -out=foo',
    'aws s3 rm file','aws ec2 terminate-instances','aws ec2 describe-instances --profile prod',
    'pnpm audit --fix','npm audit fix','npm install','pip install demo','uv sync','make deploy','make -f other',
    'cmake -P build.cmake','cargo test --manifest-path ../other','prisma migrate deploy','prettier --write src',
    'head README.md','cat README.md','sed -n 1p README.md'
  ]) {
    assert.equal(route(cmd),cmd)
    assert.equal(invoke(['route','--format','codex',cmd]).stdout,'',cmd)
  }
})

const progress='remote: Counting objects:  90% (900/1000)\r'.repeat(90)
const timestamp='2026-05-06T02:00:10.001Z '
const job='lint\tRun checks\t'+timestamp
const commands=[
  ['git add -v .',"add 'file.ts'\n".repeat(130),"add 'file.ts'"],
  ['git commit -m release','[main bbb111] release\n'+' create mode 100644 lib/api.ts\n'.repeat(120),'release'],
  ['git push origin main',progress+'! [rejected] main -> main\nerror: failed to push some refs\n','[rejected]'],
  ['git pull',progress+'CONFLICT (content): Merge conflict in lib/api.ts\n','CONFLICT'],
  ['git fetch',progress+'From example\n  010..191 main -> origin/main\n','origin/main'],
  ['git branch -vv','* main        133aa  [origin/main] active\n'+'  release     114bb  preview\n'.repeat(55),'* main'],
  ['git show HEAD','commit '+ 'f'.repeat(40)+'\nAuthor: Vif\n\n    feature\n\ndiff --git a/src/a b/src/a\n@@ -0 +1,1400 @@\n'+'+changed\n'.repeat(1400),'feature'],
  ['git stash list',Array.from({length:100},(_,i)=>'stash@{'+i+'}: WIP on main\n').join(''),'WIP on main'],
  ['gh run list','completed\tfailure\tLint\tCheck\tmain\tpush\t71723\t1m\t2026-04-01T00:00:00Z\n'.repeat(35),'71723'],
  ['gh run view 42','X lint run 42\nJOBS\n'+'  X   lint   in   10s\n'.repeat(100),'lint run 42'],
  ['gh run view 42 --log-failed',(job+'##[group]Set up job\n').repeat(100)+job+'\x1b[31m##[error]app.ts:32: wrong type\x1b[0m\n','app.ts:32: wrong type']
]
const builds=[
  ['cargo build','Compiling lib v0.0.1','Finished `dev` profile in 2s'],
  ['cargo test','test parser::works ... ok','test result: ok. 200 passed; 0 failed; 0 ignored'],
  ['cmake --build build','[ 23%] Building CXX object source.o','[100%] Built target cli'],
  ['make','cc -O2 -c main.c','Linked cli'],
  ['ninja','[41/80] Building CXX object lib.o','[80/80] Linking CXX executable cli'],
  ['next build','Generating static pages (2/5)','✓ Compiled successfully'],
  ['vite build','transforming (42) src/view.ts','✓ built in 456ms'],
  ['webpack','Building module src/worker.ts','webpack compiled successfully'],
  ['turbo run build','Building task frontend','Tasks: 28 successful, 28 total']
]
const kind=cmd=>({'git':'git-'+cmd.split(' ')[1],gh:'gh-run-'+cmd.split(' ')[2],
  cargo:'cargo-'+cmd.split(' ')[1],next:'next-build',vite:'vite-build'}[cmd.split(' ')[0]]||cmd.split(' ')[0])

function mocks(t) {
  const dir=mkdtempSync(join(tmpdir(),'vif-workflows-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for (const [cmd] of [...commands,...builds]) {
    const [exe]=cmd.split(' ')
    writeFileSync(join(dir,exe),`#!/bin/sh
if [ "$STREAM" = both ]; then
  while read -r line; do echo "$line"; echo "$line" >&2; done
elif [ "$STREAM" = stderr ]; then
  cat >&2
else
  printf '%s\\n' "$@" >&2
  cat
fi
exit "$EXIT"
`,{mode:0o700})
  }
  return {PATH:dir+':'+process.env.PATH,EXIT:'0'}
}

test('Git and Actions keep refs, conflicts and failure details with exact status',t=>{
  const env=mocks(t)
  for(const [cmd,raw,probe] of commands) {
    const args=cmd.split(' ')
    for (const exit of [0,19]) {
      const {stdout,stderr}=invoke(['run','--',...args],raw,{...env,EXIT:String(exit)},exit)
      assert.equal(stderr,args.slice(1).join('\n')+'\n')
      assert.ok(stdout.includes(probe),cmd+' missed '+probe)
      assert.ok(Buffer.byteLength(stdout)<Buffer.byteLength(raw),cmd)
      assert.equal(stdout,invoke(['filter',kind(cmd)],raw).stdout)
      if(cmd.includes('--log-failed')) {
        assert.match(stdout,/Run checks/)
        assert.doesNotMatch(stdout,/Set up job|2026-|\x1b/)
      }
    }
    for (const text of ['error: small!\n','unknown content\n'.repeat(150),'binary\0'.repeat(200)]) {
      assert.equal(invoke(['filter',kind(cmd)],text).stdout,text)
    }
    assert.equal(invoke(['run','--',...args],raw,{...env,VIF_ROUTE_BYPASS:'1'}).stdout,raw)
  }
})

test('build summaries retain final results and keep failures and warnings actionable on stderr',t=>{
  const env=mocks(t)
  for(const [cmd,line,result] of builds) {
    const noise=(line+'\n').repeat(200)
    const args=['run','--',...cmd.split(' ')]
    const summary=invoke(args,noise+result+'\n',env).stdout
    assert.equal(summary,result+'\n',cmd)
    const error=noise+'src/main.cc:45: warning: shadowed variable\nsrc/main.cc:49: error: missing declaration\n'
    const r=invoke(args,error,{...env,EXIT:'83',STREAM:'stderr'},83)
    assert.equal(r.stdout,'')
    assert.match(r.stderr,/shadowed variable/)
    assert.match(r.stderr,/main.cc:49: error: missing declaration/)
    assert.ok(Buffer.byteLength(r.stderr)<Buffer.byteLength(error))
    assert.equal(invoke(['filter',kind(cmd)],'small\n').stdout,'small\n')
  }
})

test('concurrent large stdout and stderr drain independently, unrecognized and machine formats pass through',t=>{
  const env=mocks(t)
  const raw='Compiling example v1.2.3\n'.repeat(12000)+'Finished `dev` profile in 2s\n'
  const both=invoke(['run','--','cargo','build'],raw,{...env,STREAM:'both'})
  assert.equal(both.stdout,'Finished `dev` profile in 2s\n')
  assert.equal(both.stdout,both.stderr)
  for (const cmd of ['cargo build --message-format=json','gh run list --json title','git show --pretty=raw']) {
    assert.equal(invoke(['run','--',...cmd.split(' ')],raw,env).stdout,raw)
  }
})

test('raw transfer and subcommand payloads bypass filters and helper writers cannot hold the process open',t=>{
  const env=mocks(t)
  const dir=env.PATH.split(':')[0]
  const data='Compiling file contents\n'.repeat(100)
  assert.equal(invoke(['run','--','cmake','-E','cat','foo'],data,env).stdout,data)
  writeFileSync(join(dir,'aws'),'#!/bin/sh\ncat\n',{mode:0o700})
  const object=JSON.stringify({Name:'data',extra:'x'.repeat(1500)})
  assert.equal(invoke(['run','--','aws','s3','cp','s3://bucket/key','-'],object,env).stdout,object)
  writeFileSync(join(dir,'make'),`#!/bin/sh
(while printf 'background\\n' >&2; do sleep 0.05; done) &
echo "child completed"
exit 14
`,{mode:0o700})
  const r=invoke(['run','--','make'],'',env,14)
  assert.equal(r.stdout,'child completed\n')
})

test('telemetry records known filter names and byte counts without argv',t=>{
  const env=mocks(t)
  const log=join(env.PATH.split(':')[0],'usage.jsonl')
  const api=progress+'error: rejected\n'
  const r=invoke(['run','--','git','push','sensitive-argument'],api,
    {...env,VIF_LOG:log,STREAM:'stderr',EXIT:'13'},13)
  const data=readFileSync(log,'utf8')
  assert.doesNotMatch(data,/sensitive-argument|rejected/)
  const e=JSON.parse(data)
  assert.equal(e.op,'git-push')
  assert.equal(e.input_bytes,Buffer.byteLength(api))
  assert.equal(e.output_bytes,Buffer.byteLength(r.stderr))
  assert.equal(e.ok,false)
})
