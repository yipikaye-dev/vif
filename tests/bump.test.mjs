import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

const fields=['CMakeLists.txt','packaging/install.sh','packaging/vif.rb','README.md','docs/queries.md','docs/facts.json','packaging/README.md']
function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'vif bump '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  for (const dir of ['packaging','docs','bin']) mkdirSync(join(cwd,dir))
  for (const file of [...fields,'packaging/bump.sh','packaging/version.sh']) copyFileSync(file,join(cwd,file))
  // The sole permitted Git operation is read-only. Also works in release containers without git.
  writeFileSync(join(cwd,'bin/git'),'#!/bin/sh\n[ "$*" = "diff --stat" ] || exit 44\necho "diff summary"\n',{mode:0o700})
  const opts={cwd,encoding:'utf8',env:{PATH:join(cwd,'bin')+':/usr/bin:/bin'}}
  const run=(...args)=>spawnSync('sh',['packaging/bump.sh',...args],opts)
  const version=()=>execFileSync('sh',['packaging/version.sh'],opts).trim()
  const read=file=>readFileSync(join(cwd,file),'utf8')
  const snapshot=()=>fields.map(file=>[read(file),statSync(join(cwd,file)).mode])
  return {cwd,read,run,version,snapshot}
}

test('version bump keeps stable, beta and release metadata synchronized without rewriting history', t=>{
  const {cwd,read,run,version,snapshot}=fixture(t)
  const history='Previous benchmark used Vif '+version()+'.'
  appendFileSync(join(cwd,'README.md'),'\n'+history+'\n')
  for (const target of ['2.10.0-beta.0','2.10.0-beta.17','2.10.0','2.10.1']) {
    const modes=snapshot().map(([,mode])=>mode)
    const result=run(target)
    assert.equal(result.status,0,result.stderr)
    assert.ok(result.stdout.includes('diff summary'))
    assert.ok(result.stdout.includes('git tag -a v'+target+' '))
    assert.ok(result.stdout.includes('sh packaging/release.sh build-release dist/release-'+target))
    assert.doesNotMatch(result.stdout,/push/)
    assert.equal(version(),target)
    assert.ok(read('CMakeLists.txt').includes('project(vif VERSION '+target.split('-')[0]+' '))
    assert.ok(read('packaging/install.sh').includes('\nversion='+target+'\n'))
    assert.ok(read('packaging/vif.rb').includes('version "'+target+'"'))
    assert.ok(read('packaging/README.md').includes('vif-'+target+'-macos-arm64.tar.gz'))
    assert.equal(JSON.parse(read('docs/facts.json')).version,target)
    assert.ok(read('docs/queries.md').includes('vif v'+target+' query guide'))
    assert.ok(read('README.md').includes('Vif '+target+' is'))
    assert.ok(read('README.md').includes(history))
    assert.deepEqual(snapshot().map(([,mode])=>mode),modes)
  }
})

test('version bump rejects ambiguous or unsafe input without changes', t=>{
  const {run,snapshot}=fixture(t), before=snapshot()
  for (const args of [[],['1.2.3','extra'],...['','1','1.2','v1.2.3','1.2.3.4','1.2.3-rc.1',
    '1.2.3-beta','1.2.3-beta.','1.2.3-beta.01','1.2.3+dev','00.0.0','0.01.0','1.0.02',
    '1.2.3\n4.5.6','1.2.3 ','1.2.3; bad'].map(v=>[v])]) {
    const result=run(...args)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/usage:/)
  }
  assert.deepEqual(snapshot(),before)
})

test('version bump checks drift before writing and rolls back mid-publish failure', t=>{
  const {run,cwd,snapshot}=fixture(t)
  writeFileSync(join(cwd,'bin/mv'),'#!/bin/sh\ncase "$2" in */new/README.md) exit 47;; esac\nexec /bin/mv "$@"\n',{mode:0o700})
  const before=snapshot()
  assert.equal(run('3.1.9').status,47)
  assert.deepEqual(snapshot(),before)
  appendFileSync(join(cwd,'packaging/install.sh'),'\nversion=9.9.9\n')
  const drift=snapshot()
  assert.match(run('3.1.9').stderr,/installer version drift/)
  assert.deepEqual(snapshot(),drift)
  assert.deepEqual(readdirSync(cwd).filter(name=>name.startsWith('.vif-bump.')),[])
})
