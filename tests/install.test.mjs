// Real tar, digest and atomic installation, with no external network calls.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test} from 'node:test'

const script=resolve('packaging/install.sh')
const version=execFileSync('sh',['packaging/version.sh'],{encoding:'utf8'}).trim()
const binaries={vif:'test launcher\n', vifd:'test engine\n'}

test('installer and Homebrew formula track the CMake release',()=>{
  assert.equal(readFileSync(script,'utf8').match(/^version=(\S+)$/m)[1],version)
  const formula=readFileSync('packaging/vif.rb','utf8')
  assert.equal(formula.match(/^  version "([^"]+)"$/m)[1],version)
  assert.match(formula,/bin\.install "vif", "vifd"/)
  assert.ok(formula.includes('homepage "https://vif.yipikaye.dev"'))
  assert.equal(formula.split('https://github.com/yipikaye-dev/vif/releases/download/').length-1,3)
})

function fixture(t,target='macos-arm64',invalid={}) {
  const home=mkdtempSync(join(tmpdir(),'vif installer '))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const env={...process.env,HOME:home,PATH:home+':/usr/bin:/bin',TMPDIR:home,
    OS:target==='macos-arm64'?'Darwin':'Linux',ARCH:target==='linux-arm64'?'aarch64':target.split('-')[1]}
  const command=(name,body)=>writeFileSync(join(home,name),'#!/bin/sh\nset -eu\n'+body,{mode:0o700})
  command('uname','case "$1" in -s) echo "$OS";; -m) echo "$ARCH";; *) exit 1;; esac\n')
  command('curl',`
    [ "$1" = -q ]
    [ "$2 $3" = "--proto =https" ]
    [ "$4 $5" = "--proto-redir =https" ]
    while [ "$1" != --output ]; do shift; done
    echo "$3" >> "$HOME/requests"
    [ "$#" -eq 3 ]
    cp "$HOME/$(basename "$3")" "$2"
  `)
  const name='vif-'+version+'-'+target
  const archive=join(home,name+'.tar.gz')
  mkdirSync(join(home,name))
  for (const [program,contents] of Object.entries(binaries)) {
    const executable=join(home,name,program)
    if (invalid[program]==='link') symlinkSync('/etc/passwd',executable)
    else if (invalid[program]!=='missing') writeFileSync(executable,invalid[program]==='empty'?'':contents)
  }
  writeFileSync(join(home,name,'README.md'),'not installed')
  const entries=[name]
  for (const [program,issue] of Object.entries(invalid)) if (issue==='duplicate') entries.push(join(name,program))
  execFileSync('tar',['-czf',archive,...entries],{cwd:home,env:{...env,COPYFILE_DISABLE:'1'}})
  const hash=createHash('sha256').update(readFileSync(archive)).digest('hex')
  writeFileSync(archive+'.sha256',hash+'  '+name+'.tar.gz\n')
  const run=(...args)=>spawnSync('/bin/sh',[script,...args],{cwd:home,encoding:'utf8',env})
  return {home,env,run,archive,hash,command,bin:join(home,'.local','bin'),requests:join(home,'requests')}
}

function assertInstalled(bin) {
  assert.deepEqual(readdirSync(bin).sort(),Object.keys(binaries))
  for (const [program,contents] of Object.entries(binaries)) {
    assert.equal(readFileSync(join(bin,program),'utf8'),contents)
    assert.equal(statSync(join(bin,program)).mode & 0o777,0o755)
  }
}

for(const target of ['macos-arm64','linux-x86_64','linux-arm64']) {
  test('installer verifies '+target+' and replaces the vif and vifd pair',t=>{
    const {home,bin,run,requests}=fixture(t,target)
    const name='vif-'+version+'-'+target
    const url='https://github.com/yipikaye-dev/vif/releases/download/v'+version+'/'+name+'.tar.gz'
    const result=run()
    assert.equal(result.status,0,result.stderr)
    assert.deepEqual(readFileSync(requests,'utf8').trim().split('\n'),[url,url+'.sha256'])
    assertInstalled(bin)
    for (const program of Object.keys(binaries)) writeFileSync(join(bin,program),'old version')
    assert.equal(run().status,0)
    assertInstalled(bin)
    assert.deepEqual(readdirSync(home).filter(n=>n.startsWith('vif.')),[])
  })
}

test('engine-only upgrade keeps the identical executable launcher in place',t=>{
  const {bin,run}=fixture(t)
  assert.equal(run().status,0)
  const launcher=join(bin,'vif'), engine=join(bin,'vifd')
  writeFileSync(engine,'previous engine')
  const before=statSync(launcher), oldEngine=statSync(engine)
  const result=run()
  assert.equal(result.status,0,result.stderr)
  assertInstalled(bin)
  assert.equal(statSync(launcher).ino,before.ino)
  assert.equal(statSync(launcher).ctimeMs,before.ctimeMs)
  assert.notEqual(statSync(engine).ino,oldEngine.ino)
})

test('installer replaces an identical launcher without execute permission',t=>{
  const {bin,run}=fixture(t)
  mkdirSync(bin,{recursive:true})
  writeFileSync(join(bin,'vif'),binaries.vif,{mode:0o600})
  const result=run()
  assert.equal(result.status,0,result.stderr)
  assertInstalled(bin)
})

test('installer accepts a pinned digest and explicit repository and directory',t=>{
  const {home,run,requests,archive,hash}=fixture(t)
  rmSync(archive+'.sha256')
  const bin=join(home,'custom bin')
  const result=run('--bin-dir',bin,'--repository','owner/project','--sha256',hash)
  assert.equal(result.status,0,result.stderr)
  assertInstalled(bin)
  assert.equal(readFileSync(requests,'utf8'),'https://github.com/owner/project/releases/download/v'+version+
    '/vif-'+version+'-macos-arm64.tar.gz\n')
})

test('installer fails closed on tampering, extra manifest entries and download errors',t=>{
  const {run,bin,archive,hash}=fixture(t)
  mkdirSync(bin,{recursive:true})
  const dest=join(bin,'vif')
  writeFileSync(dest,'previous')
  const manifest=archive+'.sha256'
  assert.notEqual(run('--sha256','0'.repeat(64)).status,0)
  writeFileSync(manifest,readFileSync(manifest,'utf8')+hash+'  ../../other\n')
  assert.notEqual(run().status,0)
  rmSync(manifest)
  assert.notEqual(run().status,0)
  writeFileSync(archive,'malformed')
  assert.notEqual(run('--sha256',hash).status,0)
  assert.equal(readFileSync(dest,'utf8'),'previous')
  assert.deepEqual(readdirSync(bin),['vif'])
})

test('installer rejects missing, empty, linked or duplicate archive entries before replacing either file',t=>{
  for (const program of Object.keys(binaries)) for (const invalid of ['link','missing','empty','duplicate']) {
    const {run,bin}=fixture(t,'macos-arm64',{[program]:invalid})
    mkdirSync(bin,{recursive:true})
    for (const name of Object.keys(binaries)) writeFileSync(join(bin,name),'previous '+name)
    assert.notEqual(run().status,0)
    assert.deepEqual(readdirSync(bin).sort(),Object.keys(binaries))
    for (const name of Object.keys(binaries)) assert.equal(readFileSync(join(bin,name),'utf8'),'previous '+name)
  }
})

test('installer refuses destination symlinks for either executable',t=>{
  for (const program of Object.keys(binaries)) {
    const {archive,bin,requests,run}=fixture(t)
    mkdirSync(bin,{recursive:true})
    symlinkSync(archive,join(bin,program))
    assert.notEqual(run().status,0)
    assert.equal(existsSync(requests),false)
  }
})

test('installer rolls back vifd if publishing the launcher fails during an upgrade',t=>{
  for (const old of [['vif'],['vif','vifd']]) {
    const {command,bin,run}=fixture(t)
    mkdirSync(bin,{recursive:true})
    for (const name of old) writeFileSync(join(bin,name),'previous '+name)
    command('mv','case "$2" in */vif) exit 42;; esac\nexec /bin/mv "$@"\n')
    assert.equal(run().status,42)
    assert.deepEqual(readdirSync(bin).sort(),old)
    for (const name of old) assert.equal(readFileSync(join(bin,name),'utf8'),'previous '+name)
  }
})

test('installer rejects invalid options and unsupported platforms before download',t=>{
  const {env,run,requests}=fixture(t)
  for(const args of [['--repository','../repo'],['--repository','org/repo?q=x'],['--bin-dir','relative'],
    ['--sha256',''],['--sha256','A'.repeat(64)],['--insecure']]) {
    assert.notEqual(run(...args).status,0)
  }
  env.ARCH='x86_64'
  assert.notEqual(run().status,0)
  assert.equal(existsSync(requests),false)
})

test('repository and digest checks use ASCII ranges regardless of caller locale',t=>{
  const {env,run,requests}=fixture(t)
  for(const locale of ['C','en_US.UTF-8']) {
    env.LC_ALL=locale
    for(const [option,value,error] of [
      ['--repository','org/répo',/expected owner\/repo/],
      ['--sha256','A'.repeat(64),/invalid --sha256/]
    ]) {
      const result=run(option,value)
      assert.equal(result.status,1)
      assert.match(result.stderr,error,locale+' '+option)
      assert.equal(existsSync(requests),false)
    }
  }
})
