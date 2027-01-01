import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {connect} from 'node:net'
import {join} from 'node:path'
import test from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t,idle=10) {
  const cwd=mkdtempSync('/tmp/vif-wire-')
  const env={HOME:cwd,VIF_DAEMON_DIR:join(cwd,'.run'),VIF_DAEMON_IDLE:String(idle)}
  const daemon=op=>execFileSync(binary,['daemon',op],{cwd,env,encoding:'utf8',timeout:cliTimeout(5000)}).trimEnd()
  const path=daemon('path')
  assert.equal(existsSync(path),false)
  assert.equal(daemon('start'),path)
  assert.equal(statSync(path).mode&0o777,0o600)
  const sockets=new Set()
  t.after(()=>{
    for (const s of sockets) s.destroy()
    rmSync(cwd,{recursive:true,force:true})
  })
  function client() {
    const s=connect(path)
    sockets.add(s)
    s.setTimeout(5000,()=>s.destroy(new Error('No daemon response')))
    return s
  }
  function frame(...argv) {
    const fields=[cwd,'0',cwd,'','','','','',...argv]
    const data=fields.map(x=>x.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A')).join('\n')
    return Buffer.from('VIF1'+String(Buffer.byteLength(data)).padStart(8,'0')+data)
  }
  writeFileSync(join(cwd,'a'),'first\nsecond\n')
  return {cwd,env,client,frame,path,daemon}
}

async function reply(s) {
  async function take(n) {
    if (!n) return ''
    for (;;) {
      const data=s.read(n)
      if (data) return data.toString()
      if (s.readableEnded || s.destroyed) throw new Error('Incomplete frame')
      await once(s,'readable')
    }
  }
  const header=await take(23)
  assert.match(header,/^VIF1\d{19}$/)
  return {status:+header.slice(4,7),out:await take(+header.slice(7,15)),err:await take(+header.slice(15))}
}

test('VIF1 fragmented and adjacent frames return exact streams and independent status',async t=>{
  const {client,cwd,frame,env}=fixture(t)
  const file="it's a %0A file\nα"
  writeFileSync(join(cwd,file),'alpha\nbeta')
  const s=client()
  const read=frame('read',file+':2')
  for (const b of read) s.write(Buffer.of(b))
  assert.deepEqual(await reply(s),{status:0,out:'beta',err:''})
  const commands=[['read','missing'],['search','first','a'],['stats','--json'],['blob','--list'],['read','a:2']]
  s.write(Buffer.concat(commands.map(args=>frame(...args))))
  for (const args of commands) {
    const ref=spawnSync(binary,args,{cwd,env:{...env,VIF_NO_DAEMON:'1'},encoding:'utf8'})
    assert.deepEqual(await reply(s),{status:ref.status,out:ref.stdout,err:ref.stderr})
  }
})

test('idle clients and partial requests cannot occupy the query workers',async t=>{
  const {client,frame}=fixture(t)
  const open=Array.from({length:16},client)
  for (const s of open) s.write('VIF1')
  await Promise.all(Array.from({length:12},async(_,i)=>{
    const s=client()
    for (let j=0;j<5;j++) {
      const even=(i+j)%2===0
      s.write(frame('read',even?'a:1':'a:2'))
      assert.equal((await reply(s)).out,even?'first\n':'second\n')
    }
  }))
  for (const s of open) {
    s.write(frame('read','a:1').subarray(4))
    assert.equal((await reply(s)).out,'first\n')
  }
})

test('malformed lengths, escapes, commands and unsafe modes close only the offending peer',async t=>{
  const {client,frame,cwd,env}=fixture(t)
  const stable=client()
  for (const message of ['VIF1--------','VIF100000000','VIF199999999','VIF100000002%0',
       'VIF100000003a\0b',frame('run','--','whoami'),frame('check','--','whoami'),
       frame('blob','--gc'),frame('stats','--watch'),frame('route'),frame('web','https://example.com')]) {
    const s=client()
    s.on('data',()=>assert.fail('Invalid query got a reply'))
    const closed=once(s,'close')
    s.write(message)
    await closed
  }
  for (const key of ['CODEX_SANDBOX','VIF_NO_DAEMON']) {
    const r=spawnSync(binary,['daemon','start'],{cwd,env:{...env,[key]:'1'}})
    assert.equal(r.status,1)
  }
  stable.write(frame('read','a:2'))
  assert.equal((await reply(stable)).out,'second\n')
})

test('idle expiry closes persistent sockets and daemon start safely recreates the endpoint',async t=>{
  const {client,frame,path,daemon}=fixture(t,1)
  const s=client()
  s.write(frame('read','a'))
  await reply(s)
  s.resume()
  await once(s,'close')
  assert.equal(existsSync(path),false,'stale listener still visible at idle EOF')
  assert.equal(daemon('start'),path)
  const fresh=client()
  fresh.write(frame('read','a:1'))
  assert.equal((await reply(fresh)).out,'first\n')
})

test('a live connection retires after 4096 whole replies without dropping the last response',async t=>{
  const {client,frame}=fixture(t)
  const s=client()
  const request=frame('read','a:1')
  const expected=Buffer.from('VIF10000000000600000000first\n')
  const received=[]
  s.on('data',data=>received.push(data))
  const closed=once(s,'close')
  s.write(Buffer.concat(Array(4096).fill(request)))
  await closed
  const data=Buffer.concat(received)
  assert.equal(data.length,4096*expected.length)
  assert.ok(data.equals(Buffer.concat(Array(4096).fill(expected))))
})
