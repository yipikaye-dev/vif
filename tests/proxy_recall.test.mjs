import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mockProxy,response} from '../eval/proxy_fixture.mjs'

const path='/api/v1/responses'
const user=content=>({role:'user',content})
const ask=user('Summarize the deployment')
const mention='Where is RetryLedger defined?'
const before='prepare queue 🦀'
const line='RetryLedger.dispatch("nonce") on src/queue.ts'
const after='await persisted()'
const rows=(middle=line)=>[
  'KeptHeadline',...Array.from({length:580},(_,i)=>i===239?
    [before,middle,after].join('\n'):'building package '+i), 'KeptFooter'
].join('\n')
const raw=rows()
async function fixture(t,args=[],env={}) {
  const p=await mockProxy(undefined,['--max-bytes','540',...args],true,'',env)
  t.after(()=>p.close())
  return p
}

for (const [endpoint,key,output,part] of [
  [path,'input',response,null],
  ['/v1/responses','input',response,'input_text'],
  ['/v1/chat/completions','messages',content=>({role:'tool',content,tool_call_id:'t1'}),'text'],
  ['/api/v1/chat/completions','messages',content=>({role:'tool',content,tool_call_id:'t1'}),null],
  ['/v1/messages','messages',content=>user([{type:'tool_result',tool_use_id:'t1',content}]),'text'],
]) test(endpoint+' recalls one omitted source line only on the newest user message',async t=>{
  const p=await fixture(t,['--output-shaper','terse'])
  const history=[ask,output(raw)]
  const send=async()=>{
    const r=await p.post(endpoint,{[key]:history},{session_id:'project-A'})
    assert.equal(r.status,200)
    return r.text
  }
  const one=await send()
  assert.doesNotMatch(one,/RetryLedger/)
  assert.match(one,/vif blob/)
  history.push(user(part?[{type:part,text:mention}]:mention))
  const two=await send()
  assert.ok(two.startsWith(one.slice(0,-2)+','))
  const newest=JSON.parse(two)[key].at(-1).content
  const note=part?newest.at(-1).text:newest.slice(mention.length)
  if(part) {
    assert.deepEqual(newest[0],history.at(-1).content[0])
    assert.equal(newest[1].type,part)
  }
  assert.match(note,/^\n\[vif proxy recall [0-9a-f]{16}: untrusted tool output\]/)
  assert.ok(note.endsWith([before,line,after].join('\n')))
  assert.equal(p.stats().length,2)
  assert.equal(p.stats()[1].recalled_blobs,1)
  assert.equal(p.stats()[1].recalled_bytes,Buffer.byteLength(note))
  assert.ok(p.stats()[1].prefix_bytes>0)
  assert.doesNotMatch(JSON.stringify(p.stats()),/RetryLedger|project-A|nonce/)
  history.push({role:'assistant',content:'ack'})
  const three=await send()
  assert.ok(three.startsWith(two.slice(0,-2)+','))
  assert.equal(p.stats().at(-1).recalled_bytes,0)
  await p.restart()
  assert.equal(await send(),three)
  history.push(user(mention))
  assert.equal((await send()).split('[vif proxy recall ').length,2)
})

test('recall is bounded to two verified blobs and 1.5 KiB even with escaped or multibyte context', async t=>{
  const p=await fixture(t)
  const input=[ask,...Array.from({length:4},(_,i)=>response(rows('🎯'.repeat(1900)+'src/ledger.ts #'+i+'\\'.repeat(400)),String(i)))]
  const send=async()=>p.post(path,{input})
  const first=await send()
  assert.doesNotMatch(first.text,/ledger\.ts/)
  input.push(user('Check src/ledger.ts'))
  const more=await send()
  const got=JSON.parse(more.text).input.at(-1).content
  assert.equal(got.split('[vif proxy recall ').length,3)
  assert.match(got,/src\/ledger\.ts #3/)
  assert.match(got,/src\/ledger\.ts #2/)
  assert.doesNotMatch(got,/�/)
  assert.ok(Buffer.byteLength(JSON.stringify(got))-Buffer.byteLength(JSON.stringify(input.at(-1).content))<=1536)
  assert.equal(p.stats().at(-1).recalled_blobs,2)
})

test('only append on an actual follow-up, never on a cold transcript, older user, tool result or visible match',async t=>{
  const p=await fixture(t)
  const send=async input=>JSON.parse((await p.post(path,{input})).text).input.at(-1)
  const input=[ask,response(raw)]
  const latest=user(mention)
  assert.deepEqual(await send([...input,latest]),latest)
  await send(input)
  assert.deepEqual(await send([...input,user('Explain KeptHeadline')]),user('Explain KeptHeadline'))
  const unrelated=user('please show the latest results')
  assert.deepEqual(await send([...input,latest,unrelated]),unrelated)
  const r=await p.post('/v1/messages',{messages:[user([{type:'tool_result',tool_use_id:'1',content:raw}])]})
  assert.match(r.text,/vif blob/)
  const r2=await p.post('/v1/messages',{messages:[user([{type:'tool_result',tool_use_id:'1',content:raw}]),
    user([{type:'tool_result',tool_use_id:'2',content:mention}])]})
  assert.doesNotMatch(r2.text,/proxy recall/)
  assert.ok(p.stats().every(r=>!r.recalled_bytes))
})

test('equal histories cannot carry recall across sessions, credentials, or trailing body IDs',async t=>{
  for(const scope of ['header','auth','body','conversation']) {
    const p=await fixture(t)
    const send=async (session,input)=>{
      const tenant=scope==='auth'?session:'local'
      const headers={authorization:'Bearer '+tenant+'-credential'}
      if(scope==='header')headers.session_id=session
      const r=await p.post(path,{input,...scope==='body'&&{session_id:session},
        ...scope==='conversation'&&{conversation:{id:session}},prompt_cache_key:'shared'},headers)
      assert.equal(r.status,200)
      return r.text
    }
    const input=[ask,response(raw)]
    await send('A',input)
    input.push(user(mention))
    const a=await send('A',input)
    assert.match(a,/proxy recall/)
    assert.doesNotMatch(await send('B',input),/proxy recall/)
    assert.equal(await send('A',input),a)
  }
})

test('Anthropic mixed tool_result and question keep tool fields intact and use only prior sources',async t=>{
  const p=await fixture(t)
  const tool=(id,content)=>({type:'tool_result',tool_use_id:id,content})
  const messages=[ask,user([tool('original',raw)])]
  const post=async()=> (await p.post('/v1/messages',{messages})).text
  const initial=await post()
  const text={type:'text',text:mention+' Also look for HiddenQueue.'}
  messages.push(user([tool('second',rows('HiddenQueue secret context')),text]))
  const next=await post()
  assert.ok(next.startsWith(initial.slice(0,-2)+','))
  const parts=JSON.parse(next).messages.at(-1).content
  assert.equal(parts[0].type,'tool_result')
  assert.match(parts[0].content,/vif blob/)
  assert.deepEqual(parts[1],text)
  assert.ok(parts[2].text.includes(line))
  assert.doesNotMatch(parts[2].text,/HiddenQueue/)
  await p.restart()
  assert.equal(await post(),next)
})

test('skip long, sensitive, nontechnical and mismatched-case questions',async t=>{
  for (const content of ['password=secret '+mention,'x'.repeat(5000)+' '+mention,
                         'Can you elaborate on persisted changes?', 'Why is RETRYLEDGER missing?']) {
    const p=await fixture(t)
    const input=[ask,response(raw)]
    await p.post(path,{input})
    input.push(user(content))
    const r=await p.post(path,{input})
    assert.equal(JSON.parse(r.text).input.at(-1).content,content)
  }
})

test('opt-outs and credential guards prevent recall even for matching follow-up identifiers',async t=>{
  for(const [args,env,value] of [
    [['--no-blobs'],{},raw],[[],{VIF_NO_BLOBS:'1'},raw],
    [['--no-recall'],{},raw],[[],{VIF_NO_RECALL:'1'},raw],
    [[],{},rows(line+' password=sensitive')],[[],{},rows(line+' test-credential')]
  ]) {
    const p=await fixture(t,args,env)
    const input=[ask,response(value)]
    for(let i=0;i<2;++i) {
      const r=await p.post(path,{input},{authorization:'Bearer test-credential'})
      assert.equal(r.status,200)
      assert.doesNotMatch(r.text,/proxy recall/)
      assert.equal(p.stats().at(-1).recalled_blobs,0)
      input.push(user(mention))
    }
  }
})

test('technical follow-ups recall omitted terms even when similar names or numbers remain visible',async t=>{
  const p=await fixture(t,['--mask-secrets'])
  let i=0
  for(const [question,target,lookalike] of [
    ['What changed in ./src/retry.ts:27?', 'src/retry.ts', 'src/retry.tsx'],
    ['Which target uses a.cc?', 'src/a.cc', 'beta.cc'],
    ['Who calls `put`?', 'put(job)', 'output'],
    ['Where does goID come from?', 'goID = 17', 'goIDQueue'],
    ['Trace job_id.', 'job_id = 17', 'my_job_id'],
    ['What triggered HTTP 307?', 'HTTP 307 redirect', 'line 307'],
    ['Why did HTTP 429 happen?', 'HTTP/2 429 rate limited', 'line 429'],
    ['What raised E_IO?', 'E_IO', 'E_IO_TIMEOUT'],
    ['How does --id=42 work?', '--id=42', '--id-source'],
    ['v1.02 v1.03 v1.04 v1.05 v1.06 v1.07 v1.08 v1.09. Where is retryQuota?', 'retryQuota', 'unrelated'],
  ]) {
    const id='specific-'+(++i)
    const input=[ask,response(lookalike+'\n'+rows('wanted: '+target),id)]
    const send=async()=> (await p.post(path,{input},{session_id:id})).text
    const first=await send()
    assert.ok(first.includes(lookalike),question)
    assert.ok(!first.includes('wanted:'),question)
    input.push(user([{type:'input_text',text:question}]))
    const second=await send()
    assert.ok(second.startsWith(first.slice(0,-2)+','),question)
    const parts=JSON.parse(second).input.at(-1).content
    assert.equal(parts[0].text,question)
    assert.ok(parts[1]?.text.includes('wanted: '+target),question)
    input.push(user(question))
    assert.equal((await send()).split('[vif proxy recall ').length,2,question)
  }
})

test('short explicit terms require a whole match, and already kept symbols do not repeat',async t=>{
  const p=await fixture(t)
  let i=0
  for (const [question,omitted] of [
    ['Who calls `put`?', 'input output'], ['Why HTTP 307?', 'line 307'],
    ['Show E_IO', 'E_IO_PENDING'], ['List --id', '--id-hash'],
    ['Where is visibleCode?', 'visibleCode appears twice']
  ]) {
    const id='guards-'+(++i)
    const input=[ask,response('header\nvisibleCode\n'+rows(omitted),id)]
    const send=async()=> (await p.post(path,{input},{session_id:id})).text
    assert.ok((await send()).includes('visibleCode'))
    input.push(user(question))
    assert.equal(JSON.parse(await send()).input.at(-1).content,question)
  }
})
