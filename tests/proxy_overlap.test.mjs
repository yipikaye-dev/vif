import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mockProxy,response} from '../eval/proxy_fixture.mjs'

const path='/api/v1/responses'
const ask={role:'user',content:'Check the deployment code.'}
const line=n=>'line '+n+' dispatch the latest events to the durable queue 🦀\n'
const lines=(a,b,f=line)=>Array.from({length:b-a+1},(_,i)=>f(a+i)).join('')
const marker=(a,b)=>'[vif proxy: lines '+a+'-'+b+' unchanged from earlier read]\n'
const call=(cmd,raw,id='one',workdir='/repo')=>[
  {type:'function_call',name:'exec_command',arguments:JSON.stringify({cmd,workdir}),call_id:id},
  response(raw,id)
]
async function setup(t,args=[]) {
  const p=await mockProxy(undefined,args)
  t.after(()=>p.close())
  const send=async(input,id='A')=>{
    const r=await p.post(path,{input},{session_id:id})
    assert.equal(r.status,200)
    return r.text
  }
  return {p,send}
}
const output=wire=>JSON.parse(wire).input.at(-1).output

test('sub-2 KiB reads with harmless env prefixes fold only matching lines',async t=>{
  const {send}=await setup(t)
  const first=[ask,...call("LC_ALL=C sed -n '6,26p' src/a",lines(6,26))]
  const start=await send(first)
  const second=lines(10,15)+'edited line\n'+lines(17,30)
  assert.ok(Buffer.byteLength(second)>=1024 && Buffer.byteLength(second)<2048)
  const next=await send([...first,...call('NO_COLOR=1 VIF_LOG= vif read src/a:10-30',second,'second')])
  assert.ok(next.startsWith(start.slice(0,-2)+','))
  assert.equal(output(next),marker(10,15)+'edited line\n'+marker(17,26)+lines(27,30))
})

test('overlaps use verified line ranges, retain changes and Codex metadata and freeze earlier turns',async t=>{
  const {p,send}=await setup(t,['--mask-secrets'])
  const input=[ask,...call("sed -n '5,18p' ./src/q.ts",lines(5,18))]
  const one=await send(input)
  assert.equal(output(one),lines(5,18))
  const envelope='Chunk ID: abc\nWall time: 0.10 seconds\nProcess exited with code 0\nOutput:\n'
  const changed='new dispatch detail\n'
  const body=lines(9,11)+changed+lines(13,21)
  const second=call('vif read src/q.ts:9-21',envelope+body,'two')
  input.push(...second)
  const two=await send(input)
  assert.ok(two.startsWith(one.slice(0,-2)+','))
  assert.equal(output(two),envelope+marker(9,11)+changed+marker(13,18)+lines(19,21))
  input.push(...call('head -n 21 src/q.ts',lines(1,8)+body,'three'))
  const three=await send(input)
  assert.ok(three.startsWith(two.slice(0,-2)+','))
  assert.equal(output(three),lines(1,4)+marker(5,21))
  await p.restart()
  assert.equal(await send(input),three)
  // Identical call ID and raw bytes, but no matching evidence in this history.
  assert.equal(output(await send([ask,...second],'B')),envelope+body)
  assert.equal(output(await send([ask,...second])),envelope+body)
})

test('read dedup works without disk blobs and never confuses shifted, shortened or differently scoped reads',async t=>{
  const {send}=await setup(t,['--no-blobs'])
  const prior=[ask,...call('cat src/q.ts',lines(1,9))]
  await send(prior)
  const raw=lines(3,10)
  let id=0
  const next=async (cmd,text=raw,dir='/repo')=>
    output(await send([...prior,...call(cmd,text,'other'+(++id),dir)]))
  assert.equal(await next('sed -n 3,10p src/q.ts'),marker(3,9)+line(10))
  assert.equal(await next('sed -n 3,10p src/q.ts',raw,'/elsewhere'),raw)
  for(const cmd of ['sed -n 3,10p lib/q.ts','head -8 src/q.ts','cat src/q.ts other',
    'vif read src/q.ts:3-9','vif read src/q.ts:3-10 | head','unknown src/q.ts']) {
    assert.equal(await next(cmd),raw,cmd)
  }
  const failed='Exit code: 1\nOutput:\n'+raw
  assert.equal(await next('vif read src/q.ts:3-10',failed),failed)
  const clipped=raw+'[truncated]\n'
  assert.equal(await next('vif read src/q.ts:3-',clipped),clipped)
  const noLF=line(3).trimEnd()
  assert.equal(await next('vif read src/q.ts:3',noLF),noLF)
})

test('numbered Anthropic reads require sequential labels and agree with exact raw lines',async t=>{
  const {p}=await setup(t)
  const pair=(id,name,input,content)=>[
    {role:'assistant',content:[{type:'tool_use',name,id,input}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:id,content}]}
  ]
  const messages=[ask,...pair('first','Bash',{command:"cat -n 'a file.ts'"},lines(1,9,n=>'   '+n+'\t'+line(n)))]
  const send=async()=>JSON.parse((await p.post('/v1/messages',{messages})).text).messages.at(-1).content[0].content
  await send()
  const numbered=lines(5,11,n=>'  '+n+'→'+line(n))
  messages.push(...pair('second','Read',{file_path:'a file.ts',offset:5},numbered))
  assert.equal(await send(),marker(5,9)+lines(10,11,n=>'  '+n+'→'+line(n)))
  const invalid=numbered.replace('7→','9→')
  messages.push(...pair('invalid','Read',{file_path:'a file.ts',offset:5},invalid))
  assert.equal(await send(),invalid)
})

test('large overlaps preserve every novel line and do not index the omitted body of a lossy summary',async t=>{
  const {send}=await setup(t)
  const input=[ask,...call('head -180 file.ts',lines(1,180))]
  const initial=await send(input)
  assert.equal(output(initial),lines(1,180))
  const next=lines(100,430)
  assert.ok(Buffer.byteLength(next)>16384)
  input.push(...call('vif read file.ts:100-430',next,'larger'))
  const two=await send(input)
  assert.ok(two.startsWith(initial.slice(0,-2)+','))
  assert.equal(output(two),marker(100,180)+lines(181,430))
  const trimmed=[ask,...call('cat library.ts',lines(1,700),'library')]
  assert.ok(output(await send(trimmed)).includes('vif blob'))
  trimmed.push(...call('sed -n 301,380p library.ts',lines(301,380),'library-section'))
  assert.equal(output(await send(trimmed)),lines(301,380))
})
