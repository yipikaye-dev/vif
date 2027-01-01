import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

function invoke(args,input='',env={},status=0) {
  const result=spawnSync(binary,args,{input,timeout:cliTimeout(5000),maxBuffer:8*1024*1024,
    env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',...env}})
  assert.ifError(result.error)
  assert.equal(result.status,status,result.stderr.toString())
  return result
}

function filter(kind,text) {
  const {stdout,stderr}=invoke(['filter',kind],text)
  assert.equal(stderr.length,0)
  assert.ok(stdout.length<=Buffer.byteLength(text))
  return stdout.toString()
}

const lines=(count,fn)=>Array.from({length:count},(_,i)=>fn(i+1)).join('\n')+'\n'
const logs='ready\n'+'polling coordinator\n'.repeat(600)+'error: denied\n'+'polling coordinator\n'.repeat(2)

test('small, unknown, already-compact and binary outputs pass through byte for byte',()=>{
  for(const kind of ['git-log','git-status','git-diff','gh-issue-list','docker-logs','kubectl-get']) {
    const short='No change\n'.repeat(5)
    assert.equal(filter(kind,short),short)
    const bytes=Buffer.concat([Buffer.from(logs),Buffer.from([0,255,0,27])])
    assert.deepEqual(invoke(['filter',kind],bytes).stdout,bytes)
  }
  assert.equal(filter('anything-else',logs),logs)
  assert.equal(filter('git-status',logs),logs)
  assert.equal(filter('git-log','a193de2 oneline\n'.repeat(200)),'a193de2 oneline\n'.repeat(200))
  const unknown='unexpected  response\tformat\n'.repeat(100)
  assert.equal(filter('gh-pr-checks',unknown),unknown)
  const malformed=Buffer.concat([Buffer.from(logs),Buffer.from([255])])
  assert.deepEqual(invoke(['filter','docker-logs'],malformed).stdout,malformed)
  assert.equal(filter('docker-logs','a\na\nxx\nyy\n'.repeat(1000)),'a\na\nxx\nyy\n'.repeat(1000))
})

test('Git status keeps branch, staged, unstaged, untracked and conflict details',()=>{
  const status='On branch topic\nChanges to be committed:\n  (use "git restore" to unstage)\n'+
    lines(60,i=>'\tnew file:   src/source '+i+'.cpp')+
    'Changes not staged for commit:\n\tmodified:   hello.cpp\nUntracked files:\n\ttests/new\n'+
    'Unmerged paths:\n\tboth modified:   conflicted.txt\n'
  const out=filter('git-status',status)
  assert.match(out,/^## topic\nA  src\/source 1.cpp/)
  assert.match(out,/A  src\/source 60.cpp\n M hello.cpp\n\?\? tests\/new/)
  assert.match(out,/both modified:\s+conflicted.txt/)
  assert.ok(out.length<status.length)
})

test('Git log keeps one subject per commit and Git diff gives bounded, counted hunks',()=>{
  const history=lines(32,i=>'commit '+String(i).padStart(40,'a')+'\nAuthor: Example\nDate:   Fri\n\n    Fix '+i+'\n\n    Details\n')
  const one=filter('git log',history)
  assert.equal(one.trim().split('\n').length,32)
  assert.match(one,/Fix 32\n$/)
  assert.doesNotMatch(one,/Details|Author/)
  const diff='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,900 @@\n-old\n'+lines(900,i=>'+long value '+i)+
    'diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n---literal\n+++literal\n'
  const summary=filter('git-diff',diff)
  assert.match(summary,/2 files changed, \+901 -2/)
  assert.match(summary,/a \| \+900 -1\nb \| \+1 -1/)
  assert.match(summary,/@@ -1 \+1,900 @@\n-old\n\+long value 1/)
  assert.match(summary,/diff lines omitted/)
  assert.ok(summary.length<=8192)
  assert.equal(filter('git-diff',diff.slice(0,5000)),diff.slice(0,5000))
})

test('GitHub tables, checks, PR and issue views retain IDs, failure URLs, state and body boundaries',()=>{
  for(const topic of ['pr','issue']) {
    const table=lines(70,i=>i+'\tChange '+i+'\tOPEN\t2026-06-03T12:34:56Z')
    const out=filter('gh-'+topic+'-list',table)
    assert.match(out,/70 Change 70 OPEN 2026-06-03\n/)
    assert.ok(out.length<table.length)
    const view='title:\t     Changes\nstate:     OPEN\nnumber:     99\n--\n'+lines(650,i=>'Description line '+i)
    const preview=filter('gh-'+topic+'-view',view)
    assert.match(preview,/state: OPEN\nnumber: 99\n--\nDescription line 1\n/)
    assert.match(preview,/body bytes omitted/)
    assert.match(preview,/Description line 650\n$/)
  }
  const checks=lines(70,i=>'unit '+i+'\tpass\t12s\thttps://example.test/check/'+i)+
    'required\tfail\t3s\thttps://example.test/check/error\n'
  const out=filter('gh-pr-checks',checks)
  assert.match(out,/required fail 3s https:\/\/example.test\/check\/error/)
  assert.doesNotMatch(out,/example.test\/check\/1/)
})

test('Docker and kubectl tables lose padding, logs only collapse adjacent repeated lines',()=>{
  for(const [kind,header] of [['docker-ps','CONTAINER ID     IMAGE'],['kubectl-get','NAME     READY']]) {
    const table=header+'\n'+lines(90,i=>'item-'+i+'           running')
    const out=filter(kind,table)
    assert.ok(out.length<table.length)
    assert.match(out,/item-90 running\n$/)
    assert.equal(filter(kind.split('-')[0]+'-logs',logs),'ready\npolling coordinator x600\nerror: denied\npolling coordinator x2\n')
  }
})

test('route proposes only finite text commands and honors bypass, shell and flag boundaries',()=>{
  const route=(cmd,env)=>invoke(['route',cmd],'',env).stdout.toString().trimEnd()
  for(const cmd of ['git status','git log -n 5','git diff --staged','gh pr list --limit 12',
    'gh pr checks 12','gh pr view 12','gh issue list','gh issue view 99','docker ps -a',
    'docker logs --tail 40 api','kubectl get pods -A','kubectl logs pod/api -n demo']) {
    assert.equal(route(cmd),'vif run -- '+cmd)
    assert.equal(route(cmd,{VIF_ROUTE_BYPASS:'1'}),cmd)
  }
  for(const cmd of ['git push','git log --format=raw','git diff --output=out','git status --porcelain',
    'git log --ext-diff','git status > output','git log | head','git log && rm a','gh pr merge 42','gh-pr view',
    'gh pr view --web','gh pr list --json number','gh pr checks --watch','docker ps --format json',
    'docker logs -f api','kubectl get secrets -o json','kubectl get pods --watch','kubectl logs --follow pod',
    'git --no-pager log --max-count=3 --output=out','git --no-pager diff --ext-diff',
    'gh pr-list','gh pr-checks','gh issue list --limit=12 --web','gh pr list --limit=','docker ps --last=-1',
    'docker logs --tail=100 --follow api','kubectl -n dev get pods -o yaml',
    'kubectl --namespace=dev logs --follow api','kubectl --namespace=dev delete pod x',
    'kubectl --namespace=dev','kubectl logs --container=--follow api',
    'kubectl delete pod x','vif bypass -- git status','head README.md','cat README.md','sed -n 1p README.md'])
    assert.equal(route(cmd),cmd)
})

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'vif-filter-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const env={PATH:dir+':'+process.env.PATH,VIF_LOG:join(dir,'events.jsonl')}
  writeFileSync(join(dir,'docker'),'#!/bin/sh\nprintf "%s/%s/%s\\n" "$VIF_ROUTE_BYPASS" "$1" "$2" >&2\ncat\nexit "$EXIT"\n',{mode:0o700})
  return {...env,EXIT:'0'}
}

test('routed flag variants preserve argv and compact only successful, recognized verbose output',t=>{
  const env=fixture(t)
  const dir=env.PATH.split(':')[0]
  for(const name of ['git','gh','docker','kubectl'])
    writeFileSync(join(dir,name),'#!/bin/sh\nprintf "%s\\n" "$@" >&2\ncat\nexit "$EXIT"\n',{mode:0o700})
  const table=lines(80,i=>i+'\tUpdate '+i+'\tOPEN\t2026-06-03T12:34:56Z')
  const body='title:     Demo\nstate:     OPEN\n--\n'+lines(500,i=>'Body '+i)
  const items=lines(100,i=>'demo-'+i+'            running')
  for(const [command,verbose] of [
    ['git status --untracked-files=all','On branch main\nChanges not staged for commit:\n'+lines(100,i=>'\tmodified:   f'+i)],
    ['git --no-pager log --max-count=64 -- src',lines(64,i=>'commit '+String(i).padStart(40,'a')+'\nAuthor: User\n\n    Commit '+i+'\n')],
    ['git --no-pager diff --staged -- src','diff --git a/a b/a\n@@ -0 +1,1000 @@\n'+lines(1000,i=>'+message '+i)],
    ['gh pr list --state=open --limit=80',table],['gh issue list -L80',table],
    ['gh pr checks 12 --required',lines(80,i=>'test '+i+'\tpass\t12s\thttps://example.test/'+i)],
    ['gh pr view 12',body],['gh issue view 42',body],
    ['docker ps --all --last=100','CONTAINER ID    IMAGE\n'+items],
    ['docker logs --tail=1000 api',logs],
    ['kubectl -n dev get pods','NAME      STATUS\n'+items],
    ['kubectl --namespace=dev logs --container=api --tail=1000 pod/api',logs]
  ]) {
    const routed=invoke(['route',command]).stdout.toString().trimEnd()
    assert.equal(routed,'vif run -- '+command)
    const args=routed.split(' ').slice(1)
    for(const [input,exit,bypass] of [[verbose,0,''],['small   output\n',0,''],[verbose,17,''],[verbose,0,'1']]) {
      const {stdout,stderr}=invoke(args,input,{...env,EXIT:String(exit),VIF_ROUTE_BYPASS:bypass},exit)
      assert.equal(stderr.toString(),args.slice(3).join('\n')+'\n')
      if (exit || bypass || input!==verbose) assert.equal(stdout.toString(),input,command)
      else assert.ok(stdout.length>0 && stdout.length<Buffer.byteLength(input),command)
    }
  }
})

test('run and bypass preserve exact argv, stream boundaries, exit codes and metadata-only telemetry',t=>{
  const env=fixture(t)
  for(const [mode,extra,status,raw] of [
    ['run',{},0,false],['bypass',{},0,true],['run',{VIF_ROUTE_BYPASS:'1'},0,true],
    ['run',{EXIT:'37'},37,true],['bypass',{EXIT:'19'},19,true]
  ]) {
    const {stdout,stderr}=invoke([mode,'--','docker','logs','secret-service'],logs,{...env,...extra},status)
    assert.equal(stdout.toString(),raw?logs:filter('docker-logs',logs))
    assert.equal(stderr.toString(),(mode==='bypass'||extra.VIF_ROUTE_BYPASS?'1':'')+'/logs/secret-service\n')
    const record=JSON.parse(readFileSync(env.VIF_LOG,'utf8').trimEnd().split('\n').at(-1))
    assert.equal(record.tool,mode)
    assert.equal(record.op,'docker-logs')
    assert.equal(record.ok,!status)
    assert.equal(record.input_bytes,logs.length)
    assert.equal(record.output_bytes,stdout.length)
  }
  const extra=invoke(['run','--','docker','logs','--follow','foo'],logs,env)
  assert.equal(extra.stdout.toString(),logs)
  assert.doesNotMatch(readFileSync(env.VIF_LOG,'utf8'),/secret-service|coordinator|denied/)
  const other=invoke(['run','--','printf','%s','literal $HOME; | >'],undefined,env)
  assert.equal(other.stdout.toString(),'literal $HOME; | >')
  invoke(['run','--','vif-does-not-exist'],undefined,env,127)
})

test('bounded buffering falls back to unchanged streaming for large inputs',t=>{
  const input=Buffer.alloc(4*1024*1024+1,'lots of repeated output\n')
  assert.deepEqual(invoke(['run','--','docker','logs','app'],input,fixture(t)).stdout,input)
})
