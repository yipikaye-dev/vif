import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,
  symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

const idFor=raw=>createHash('sha256').update(raw).digest('hex').slice(0,16)
function run(home,dir,args,fail=false) {
  const result=spawnSync(binary,['blob',...args],{
    env:{HOME:home,PATH:process.env.PATH,VIF_BLOB_DIR:dir},timeout:cliTimeout(5000),encoding:'utf8'})
  assert.ifError(result.error)
  if(fail) {
    assert.notEqual(result.status,0,args.join(' '))
    assert.equal(result.stdout,'')
    assert.ok(result.stderr.length)
    return result.stderr
  }
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  return result.stdout
}

function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'vif-blobs-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'custom blobs')
  function put(data,root=dir) {
    mkdirSync(root,{recursive:true,mode:0o700})
    const id=idFor(data),file=join(root,id+'.txt')
    writeFileSync(file,data,{mode:0o600})
    return {id,file}
  }
  return {home,dir,put,blob:(...args)=>run(home,dir,args),fail:(...args)=>run(home,dir,args,true)}
}

test('blob resolves configured and default stores, direct paths and inclusive line ranges',t=>{
  const {home,dir,put,blob}=setup(t)
  const raw='one\n\nthree α\nfour', {id,file}=put(raw)
  assert.equal(blob(id),raw)
  assert.equal(run(home,undefined,[file]),raw)
  assert.equal(blob(id+':2-3'),'\nthree α\n')
  assert.equal(blob(file+':1-1'),'one\n')
  assert.equal(blob(id,'--lines','3-20'),'three α\nfour')
  assert.equal(blob(id,'--head','2'),'one\n\n')
  assert.equal(blob(id,'--tail','2'),'three α\nfour')
  assert.equal(blob(id,'--lines','10-20'),'')
  for(const name of ['blobs','openrouter-blobs','proxy']) {
    const data=name+'\nlast\n'
    const item=put(data,join(home,'.cache','vif',name))
    assert.equal(run(home,undefined,[item.id]),data)
    assert.equal(blob(item.id,'--tail','1'),'last\n')
    assert.ok(blob('--list').includes(item.id))
  }
  assert.ok(run(home,dir,['--list']).includes(file))
})

test('blob search preserves 1-based line numbers, regex and bounded valid UTF-8 output',t=>{
  const {put,blob,fail}=setup(t)
  const {id}=put('begin\nfailed worker 12\nα alpha\nfailed worker 4\nlast')
  assert.equal(blob(id,'--search','^failed worker [0-9]+$|^α'),
    '2:failed worker 12\n3:α alpha\n4:failed worker 4\n')
  assert.equal(blob(id,'--search','not-present'),'')
  assert.equal(blob(id,'--search','last$'),'5:last\n')
  const large=blob(put('start\n'+'♥'.repeat(16000)+'\n').id,'--search','♥')
  assert.ok(Buffer.byteLength(large)<=32768)
  assert.match(large,/^2:♥+\n\[truncated\]\n$/u)
  fail(id,'--search','(')
})

test('blob keys describes objects, arrays and wrapped command JSON without showing values',t=>{
  const {put,blob,fail}=setup(t)
  const shape=raw=>JSON.parse(blob(put(raw).id,'--keys'))
  assert.deepEqual(shape(JSON.stringify({items:[1,2],title:'private text',meta:{}})),
    {type:'object',count:3,keys:{items:{length:2},title:'string',meta:'object'}})
  assert.deepEqual(shape('Exit code: 0\nOutput:\n[{"ok":true,"rows":[1]},{}]\n'),
    {type:'array',length:2,sample:{ok:'boolean',rows:{length:1}}})
  assert.deepEqual(shape('[]'),{type:'array',length:0})
  fail(put('plain text').id,'--keys')
})

test('blob refuses tampered, public, hardlinked and symlinked files and invalid CLI combinations',t=>{
  const {home,dir,put,blob,fail}=setup(t)
  const {id,file}=put('data')
  for(const args of [[id+':4-2'],[id,'--head','0'],[id,'--tail','-1'],[id,'--lines','1-X'],
    [id,'--keys','--head','1'],[id,'--list'],['--list','--max-age-hours','1'],['--gc','--max-age-hours','-1'],
    ['--search'],['--unknown'],['ffffffffffffffff'],['bad-id']]) fail(...args)
  const dest=join(home,id+'.txt')
  symlinkSync(file,dest)
  fail(dest)
  chmodSync(file,0o644)
  fail(file)
  assert.equal(blob('--list'),'')
  chmodSync(file,0o600)
  linkSync(file,join(dir,'hardlink'))
  fail(id)
  const other=put('authentic')
  writeFileSync(other.file,'changed')
  assert.match(fail(other.id),/digest mismatch/i)
})

test('blob GC only deletes expired digest-verified blobs in an inactive managed store',t=>{
  const {home,dir,put,blob}=setup(t)
  const stale=put('old'), recent=put('fresh'), invalid=put('do not remove')
  const fallback=put('other store',join(home,'.cache','vif','blobs'))
  const unrelated=join(dir,'notes.txt')
  writeFileSync(unrelated,'leave this alone',{mode:0o600})
  writeFileSync(invalid.file,'tampered')
  for(const file of [stale.file,fallback.file,invalid.file,unrelated]) utimesSync(file,10,10)
  // A matching filename alone does not authorize deletion.
  assert.match(blob('--gc'),/Removed 0/)
  assert.ok(existsSync(stale.file))
  writeFileSync(join(dir,'.vif-proxy.lock'),'',{mode:0o600})
  assert.match(blob('--gc','--max-age-hours','1'),/Removed 1/)
  assert.ok(!existsSync(stale.file))
  for(const file of [fallback.file,recent.file,invalid.file,unrelated]) assert.ok(existsSync(file))
})

test('proxy footer resolves through blob, survives restart and protects the active store from GC',async t=>{
  const p=await mockProxy(undefined,['--max-bytes','750'])
  t.after(()=>p.close())
  const raw='alpha\n'+'loading cache\n'.repeat(1000)+'error: missing worker\nfinal\n'
  const submit=async()=>{
    const result=await p.post('/v1/responses',{input:[response(raw)]})
    assert.equal(result.status,200)
    return JSON.parse(result.text).input[0].output
  }
  const first=await submit()
  const pointer=first.match(/\| vif blob ([\da-f]{16}) --search <term> \| full: ([^\]]+)\]$/)
  assert.ok(pointer)
  const [,id,file]=pointer
  assert.equal(id,idFor(raw))
  assert.equal(file,join(realpathSync(p.blobs),id+'.txt'))
  assert.equal(run(p.home,p.blobs,[id]),raw)
  assert.equal(run(p.home,undefined,[file,'--search','^error:']),'1002:error: missing worker\n')
  assert.match(run(p.home,p.blobs,['--gc','--max-age-hours','0']),/Removed 0/)
  assert.equal(readFileSync(file,'utf8'),raw)
  await p.restart()
  assert.equal(await submit(),first)
})
