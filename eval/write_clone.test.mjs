import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {chmodSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir,homedir} from 'node:os'
import {dirname,join} from 'node:path'
import {captureSnapshot,cloneExcluded,isCloneRoot,projectRoot,withClones} from './write_clone.mjs'

const temp=realpathSync(tmpdir())
function fixture(t) {
  const parent=mkdtempSync(join(temp,'vif-test-'))
  const root=join(parent,'workspace'), cwd=join(root,'src'), file=join(cwd,'index.js')
  t.after(()=>rmSync(parent,{recursive:true,force:true}))
  mkdirSync(cwd,{recursive:true})
  mkdirSync(join(root,'.git'))
  mkdirSync(join(cwd,'empty'))
  writeFileSync(file,'changed locally\n',{mode:0o755})
  writeFileSync(join(root,'README.md'),'readme\n')
  return {parent,root,cwd,file}
}
function original(path) {
  const hash=createHash('sha256')
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const path=join(dir,name), st=lstatSync(path)
      hash.update(JSON.stringify([name,st.mode,st.ino,st.nlink]))
      if (st.isDirectory()) walk(path)
      else if (st.isFile()) hash.update(readFileSync(path))
    }
  }
  walk(path)
  return hash.digest('hex')
}

test('an unversioned coding scratch directory is its own boundary, including before the first edit',async t=>{
  const {parent}=fixture(t)
  const cwd=join(parent,'scratch')
  mkdirSync(cwd)
  assert.throws(()=>projectRoot(cwd),{code:'unsafe_cwd'})
  const snapshot=await captureSnapshot(cwd,{allowEmpty:true})
  writeFileSync(join(cwd,'main.py'),'print(1)')
  assert.equal(projectRoot(cwd),cwd)
  assert.throws(()=>projectRoot(parent),{code:'unsafe_cwd'})
  await withClones(cwd,({base,vif})=>{
    for (const copy of [base,vif]) assert.deepEqual(readdirSync(copy.root),[])
  },{snapshot})
  await withClones(cwd,async ({base,vif})=>{
    for (const copy of [base,vif]) {
      assert.equal(readFileSync(join(copy.root,'main.py'),'utf8'),'print(1)')
      writeFileSync(join(copy.root,'main.py'),'print(2)')
    }
  })
  assert.equal(readFileSync(join(cwd,'main.py'),'utf8'),'print(1)')
})

test('nearest .git wins over nested build manifests, including worktree markers',t=>{
  const {parent,root,cwd}=fixture(t)
  writeFileSync(join(cwd,'package.json'),'{}')
  assert.equal(projectRoot(cwd),root)
  writeFileSync(join(cwd,'.git'),'gitdir: /not/a/real/project')
  assert.equal(projectRoot(cwd),cwd)
  unlinkSync(join(cwd,'.git'))
  rmSync(join(root,'.git'),{recursive:true})
  assert.equal(projectRoot(cwd),cwd)
  for (const bad of [parent,'/',temp,homedir(),'relative']) assert.throws(()=>projectRoot(bad),{code:'unsafe_cwd'})
  symlinkSync(cwd,join(parent,'alias'))
  assert.throws(()=>projectRoot(join(parent,'alias')),{code:'unsafe_cwd'})
  symlinkSync(root,join(cwd,'.git'))
  assert.throws(()=>projectRoot(cwd),{code:'unsafe_cwd'})
})

test('private independent roots contain dirty data, omit secrets, dependencies and links; originals remain unchanged',async t=>{
  const {parent,root,cwd,file}=fixture(t)
  const names=['.git','.codex','.agents','.husky','.ssh','dist','node_modules','.build','build-release']
  for (const name of names) {
    mkdirSync(join(root,name),{recursive:true})
    writeFileSync(join(root,name,'payload'),'untrusted')
  }
  const forbidden=['.env','.env.local','secret.json','api_key.txt','id_ed25519','.npmrc','server.pem','client.key','credentials.json']
  for (const name of forbidden) writeFileSync(join(cwd,name),'private')
  for (const name of [...names,...forbidden]) assert.equal(cloneExcluded(name),true,name)
  for (const name of ['builder.js','build.rs','build.gradle.kts','src/build-options.hpp'])
    assert.equal(cloneExcluded(name),false,name)
  symlinkSync(parent,join(cwd,'outside'))
  symlinkSync(file,join(cwd,'linked.js'))
  writeFileSync(join(parent,'private'),'no')
  linkSync(join(parent,'private'),join(cwd,'hard'))
  const before=original(parent)
  let scratch,rootPath
  const result=await withClones(cwd,({base,vif})=>{
    rootPath=base.root
    scratch=dirname(base.root)
    assert.equal(dirname(vif.root),scratch)
    assert.equal(lstatSync(scratch).mode&0o777,0o700)
    assert.ok(!scratch.startsWith(parent))
    assert.equal(isCloneRoot(root),false)
    for (const arm of [base,vif]) {
      assert.equal(isCloneRoot(arm.root),true)
      assert.equal(isCloneRoot(arm.cwd),false)
      assert.equal(arm.cwd,join(arm.root,'src'))
      for (const name of names) assert.ok(!existsSync(join(arm.root,name)),name)
      for (const name of [...forbidden,'outside','linked.js','hard']) assert.ok(!existsSync(join(arm.cwd,name)),name)
      assert.ok(existsSync(join(arm.cwd,'empty')))
      const path=join(arm.cwd,'index.js')
      assert.equal(readFileSync(path,'utf8'),'changed locally\n')
      assert.equal(lstatSync(path).mode&0o777,0o755)
      assert.equal(lstatSync(path).nlink,1)
      assert.notEqual(lstatSync(path).ino,lstatSync(file).ino)
      writeFileSync(path,'paired edit')
      writeFileSync(join(arm.cwd,'new.js'),'new')
      unlinkSync(join(arm.root,'README.md'))
    }
    return 42
  })
  assert.equal(result.value,42)
  assert.equal(result.base,3)
  assert.equal(result.vif,3)
  assert.equal(result.diff_match,true)
  assert.ok(result.clone_ms>0)
  assert.equal(original(parent),before)
  assert.ok(!existsSync(scratch))
  assert.equal(isCloneRoot(rootPath),false)
})

test('count changes by path and compare exact content and permission bits',async t=>{
  const {root}=fixture(t)
  for (const action of ['mode','content','both','rename','nothing']) {
    const result=await withClones(root,({base,vif})=>{
      const path=join(vif.root,'README.md')
      if (action==='mode'||action==='both') chmodSync(path,0o755)
      if (action==='content'||action==='both') writeFileSync(path,'README\n')
      if (action==='rename') renameSync(path,join(vif.root,'other.md'))
      mkdirSync(join(base.root,'.vif-scratch-temp'))
      writeFileSync(join(base.root,'.vif-scratch-temp','tool'),'temporary')
    })
    assert.equal(result.base,0)
    assert.equal(result.vif,action==='nothing'?0:action==='rename'?2:1)
    assert.equal(result.diff_match,action==='nothing')
    assert.deepEqual(result.diff_counts,{paths:action==='rename'?2:0,
      content:Number(action==='content'||action==='both'),modes:Number(action==='mode'||action==='both')})
  }
})

test('high-confidence private key material is excluded even across a read boundary',async t=>{
  const {cwd}=fixture(t)
  const file=join(cwd,'data.txt')
  writeFileSync(file,'a'.repeat(256*1024-3)+'-----BEGIN '+'OPENSSH PRIVATE KEY-----')
  const {value}=await withClones(cwd,({base,vif})=>[base,vif].map(arm=>existsSync(join(arm.cwd,'data.txt'))))
  assert.deepEqual(value,[false,false])
  assert.ok(existsSync(file))
})

test('turn-start snapshot used exactly once despite later edits, no paths exposed',async t=>{
  const {file,cwd}=fixture(t)
  const snapshot=await captureSnapshot(cwd)
  assert.equal(JSON.stringify(snapshot),'{}')
  writeFileSync(file,'post-turn edit\n')
  const result=await withClones(cwd,({base,vif})=>{
    for (const arm of [base,vif]) assert.equal(readFileSync(join(arm.cwd,'index.js'),'utf8'),'changed locally\n')
  },{snapshot})
  assert.equal(result.diff_match,true)
  assert.equal(result.base,0)
  assert.equal(readFileSync(file,'utf8'),'post-turn edit\n')
  snapshot.dispose()
  await assert.rejects(withClones(cwd,()=>{}, {snapshot}),{code:'clone_failed'})
  const discarded=await captureSnapshot(cwd)
  discarded.dispose()
  discarded.dispose()
  await assert.rejects(withClones(cwd,()=>{}, {snapshot:discarded}),{code:'clone_failed'})
})

test('a replaced snapshot source and hostile project configuration above temp fail closed',async t=>{
  const {parent,cwd,file}=fixture(t)
  const scratch=join(parent,'tmp')
  mkdirSync(scratch)
  const prior=process.env.TMPDIR
  t.after(()=>{ if (prior==null) delete process.env.TMPDIR; else process.env.TMPDIR=prior })
  process.env.TMPDIR=scratch
  const snapshot=await captureSnapshot(cwd)
  const path=join(scratch,readdirSync(scratch)[0],'source','src','index.js')
  unlinkSync(path)
  symlinkSync(file,path)
  let called=false
  await assert.rejects(withClones(cwd,()=>{called=true},{snapshot}),{code:'clone_failed'})
  assert.equal(called,false)
  assert.deepEqual(readdirSync(scratch),[])
  mkdirSync(join(scratch,'.codex'))
  await assert.rejects(captureSnapshot(cwd),{code:'unsafe_cwd'})
  assert.equal(readFileSync(file,'utf8'),'changed locally\n')
})

test('cancelled, unsafe and oversized snapshots never start an arm',async t=>{
  const {cwd,root}=fixture(t)
  const controller=new AbortController()
  controller.abort()
  let calls=0
  const attempt=()=>{ calls++ }
  await assert.rejects(withClones(cwd,attempt,{signal:controller.signal}),{code:'cancelled'})
  await assert.rejects(withClones(cwd,attempt,{limitBytes:1}),{code:'workspace_large'})
  await assert.rejects(withClones(cwd,attempt,{limitBytes:1,snapshot:await captureSnapshot(cwd)}),{code:'workspace_large'})
  await assert.rejects(withClones(cwd,attempt,{snapshot:await captureSnapshot(root)}),{code:'unsafe_cwd'})
  await assert.rejects(withClones(join(root,'.git'),attempt),{code:'unsafe_cwd'})
  assert.equal(calls,0)
})

test('cleanup after throw, abort, link insertion, directory replacement and read-only directories',async t=>{
  const {cwd,file,root}=fixture(t)
  const before=original(root)
  for (const action of ['throw','abort','link','replace']) {
    const controller=new AbortController()
    let scratch,registered
    await assert.rejects(withClones(cwd,async ({base,vif})=>{
      scratch=dirname(base.root)
      registered=base.root
      symlinkSync(file,join(vif.cwd,'escape'))
      chmodSync(vif.cwd,0o000)
      if (action==='throw') throw Error('private detail '+cwd)
      if (action==='abort') controller.abort()
      if (action==='replace') {
        renameSync(base.root,join(scratch,'replaced'))
        mkdirSync(base.root)
        assert.ok(!isCloneRoot(base.root))
      }
    },{signal:controller.signal}),e=>{
      assert.equal(e.code,action==='abort'?'cancelled':'clone_failed')
      assert.equal(e.message,e.code)
      return true
    })
    assert.ok(scratch && !existsSync(scratch),action)
    assert.equal(isCloneRoot(registered),false)
    assert.equal(original(root),before)
  }
})
