import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {cliTimeout} from './mcp.mjs'
import {binary,mockProxy,response} from '../eval/proxy_fixture.mjs'

// Generated offline canaries only. Never use a working credential in a test.
const suffix='DUMMY0'.repeat(4)
const key='sk-proj-'+suffix, other='sk-'+suffix
const githubToken=(kind,value=suffix)=>[kind,value].join('_')
const gh=githubToken('ghp')
const shield=(input,...args)=>spawnSync(binary,['shield','test',...args],{input,encoding:'utf8',timeout:cliTimeout(5000)})
const path='/api/v1/responses'
const user=content=>({role:'user',content})

test('shield test masks known token families and gives equal values stable aliases on stdin and files',t=>{
  const examples={
    AWS:['AKIA','ASIA'].map(prefix=>prefix+'OFFLINE0'.repeat(2)),
    GITHUB:[gh,githubToken('gho'),githubToken('github_pat',suffix+'_abc')],
    OPENAI:[key,other],ANTHROPIC:['sk-ant-api03-'+suffix],
    STRIPE:['sk','rk'].map(kind=>[kind,'live',suffix].join('_')),
    SLACK:[...'baprs'].map(type=>'xox'+type+'-12345-'+suffix)
  }
  const lines=Object.values(examples).flat(), count=lines.length
  const raw=[...lines,gh,'Authorization: Bearer '+key].join('\n')
  const dir=mkdtempSync(join(tmpdir(),'vif-shield-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'input with spaces.log')
  writeFileSync(file,raw)
  const a=shield(raw), b=shield('',file)
  assert.equal(a.status,0,a.stderr)
  assert.equal(b.status,0,b.stderr)
  assert.equal(a.stdout,b.stdout)
  assert.equal(a.stderr,b.stderr)
  const expected=Object.entries(examples).flatMap(([type,list])=>
    list.map((_,i)=>'[VIF_REDACTED_'+type+'_'+(i+1)+']'))
  assert.deepEqual(a.stdout.split('\n'),[...expected,'[VIF_REDACTED_GITHUB_1]','Authorization: Bearer [VIF_REDACTED_OPENAI_1]'])
  assert.ok(a.stderr.includes('Masked '+(count+2)))
  for(const secret of lines) assert.ok(!a.stderr.includes(secret))
  assert.equal(readFileSync(file,'utf8'),raw)
  assert.notEqual(shield('',file+'.missing').status,0)
})

test('shield test handles private keys, DB URL passwords, bearer values and explicit assignments',()=>{
  const pem=['BEGIN','END'].map(v=>'-----'+v+' RSA PRIVATE KEY-----').join('\n'+suffix+'\n')
  const a=shield(['before',pem,'after','postgres://user:'+suffix+'%21@db.example/path',
    'Authorization: Bearer '+suffix+'.123/456==','API_KEY='+suffix+'$3','SECRET="'+suffix+'?"',
    'TOKEN='+suffix+'0',JSON.stringify({api_key:suffix+'1'})].join('\n'))
  assert.equal(a.status,0,a.stderr)
  assert.deepEqual(a.stdout.split('\n'),['before','[VIF_REDACTED_PEM_1]','after',
    'postgres://user:[VIF_REDACTED_DATABASE_1]@db.example/path','Authorization: Bearer [VIF_REDACTED_BEARER_1]',
    'API_KEY=[VIF_REDACTED_ASSIGNMENT_1]','SECRET="[VIF_REDACTED_ASSIGNMENT_2]"',
    'TOKEN=[VIF_REDACTED_ASSIGNMENT_3]','{"api_key":"[VIF_REDACTED_ASSIGNMENT_4]"}'])
  assert.match(a.stderr,/ASSIGNMENT=4/)
  assert.equal(shield('TOKEN='+pem).stdout,'TOKEN=[VIF_REDACTED_PEM_1]')
  assert.equal(shield('SECRET="two words '+suffix+'"').stdout,'SECRET="[VIF_REDACTED_ASSIGNMENT_1]"')
})

test('shield preserves git SHAs, UUIDs, placeholders, variable references and ordinary code',()=>{
  const raw=[
    'decafbad'.repeat(5),'123e4567-e89b-42d3-a456-426614174000','API_KEY=<your-api-key>',
    'AKIA'+'IOSFODNN7EXAMPLE','sk-proj-'+'x'.repeat(24),githubToken('ghp','your_token_goes_here'),
    'TOKEN=process.env.MY_TOKEN','SECRET=${MY_SECRET}','API_KEY=$OPENAI_API_KEY',
    'const token = getSessionToken(); const SECRET = env.SECRET',
    'token: Uint32','TOKEN=loadToken2()', 'API_KEY=std::getenv("KEY")',
    'function load_API_KEY() {}','sk-proj','foo_'+githubToken('ghp','NORMAL_IDENTIFIER'),'xoxb-...',
    'Authorization: Bearer <token>','[VIF_REDACTED_AWS_2]','🔍 Café'
  ].join('\n')
  const a=shield(raw)
  assert.equal(a.status,0,a.stderr)
  assert.equal(a.stdout,raw)
  assert.match(a.stderr,/Masked 0/)
})

async function start(t,args=['--mask-secrets'],env={},reply) {
  const p=await mockProxy(reply,args,true,'',env)
  t.after(()=>p.close())
  return p
}
function privateText(p) {
  return [p.diagnostics(),readFileSync(join(p.home,'usage.jsonl'),'utf8'),...readdirSync(p.blobs)
    .map(name=>readFileSync(join(p.blobs,name),'utf8'))].join('\n')
}

test('shield is opt-in and leaves HTTP auth separate from escaped JSON values and echoed credentials',async t=>{
  const header='opaque-'+suffix
  const raw=JSON.stringify({input:[user('Key '+key),response('Trace: '+header)],
    metadata:{API_KEY:'offline-'+suffix}}).replace('sk-proj-','\\u0073k-proj-')
  const off=await start(t,[])
  assert.equal((await off.post(path,raw)).text,raw)
  assert.equal(off.stats()[0].masked_secrets,undefined)
  let authSeen
  const p=await start(t,[],{VIF_MASK_SECRETS:'1'},(req,res,body)=>{
    authSeen=req.headers.authorization
    res.end(body)
  })
  const r=await p.post(path,raw,{authorization:'Bearer '+header})
  assert.equal(authSeen,'Bearer '+header)
  assert.equal(r.status,200)
  assert.deepEqual(JSON.parse(r.text),{input:[user('Key [VIF_REDACTED_OPENAI_1]'),
    response('Trace: [VIF_REDACTED_CREDENTIAL_1]')],metadata:{API_KEY:'[VIF_REDACTED_ASSIGNMENT_1]'}})
  assert.deepEqual(p.stats()[0].masked_secrets,{OPENAI:1,CREDENTIAL:1,ASSIGNMENT:1})
  assert.ok(!privateText(p).includes(suffix))
})

test('shield preserves frozen prefixes with shaper, multiple sessions and restarts',async t=>{
  const p=await start(t,['--mask-secrets','--output-shaper','terse'])
  const history=[{role:'system',content:'Guard '+key+' first.'},user('lookup '+key),response(gh)]
  const send=async(input,session_id='run-A')=>{
    const r=await p.post(path,{input},{session_id})
    assert.equal(r.status,200)
    for(const s of [key,gh,other]) assert.ok(!r.text.includes(s))
    return r.text
  }
  const one=await send(history)
  assert.match(JSON.parse(one).input[0].content,/OPENAI_1\] first\.\nBe terse/)
  assert.deepEqual(p.stats()[0].masked_secrets,{OPENAI:2,GITHUB:1})
  assert.match(await send([response(other)],'run-B'),/OPENAI_1/)
  history.push(user('Follow up '+other+' '+key))
  const two=await send(history)
  assert.ok(two.startsWith(one.slice(0,-2)+','))
  assert.match(JSON.parse(two).input.at(-1).content,/OPENAI_2\] .*OPENAI_1\]/)
  assert.ok(p.stats().at(-1).prefix_bytes>0)
  assert.deepEqual(p.stats().at(-1).masked_secrets,{OPENAI:2})
  await p.restart()
  assert.equal(await send(history),two)
})

test('shield masks short and long results before storage, compression and proactive recall',async t=>{
  const p=await start(t,['--mask-secrets','--max-bytes','540'])
  const raw=Array.from({length:580},(_,i)=>i===239?'RetryLedger dispatch '+gh:'building package '+i).join('\n')
  const input=[user('Summarize deployment'),response(raw)]
  const first=await p.post(path,{input})
  assert.equal(first.status,200)
  assert.doesNotMatch(first.text,/RetryLedger/)
  assert.match(first.text,/vif blob/)
  assert.match(privateText(p),/RetryLedger dispatch \[VIF_REDACTED_GITHUB_1\]/)
  input.push(user('Where is RetryLedger defined?'))
  const next=await p.post(path,{input})
  assert.ok(next.text.startsWith(first.text.slice(0,-2)+','))
  assert.match(next.text,/RetryLedger dispatch \[VIF_REDACTED_GITHUB_1\]/)
  assert.equal(p.stats().at(-1).recalled_blobs,1)
  assert.deepEqual(p.stats().at(-1).masked_secrets,{})
  assert.ok(![first.text,next.text,privateText(p)].some(body=>body.includes(gh)))
})

test('a secret in trailing settings never changes the next prefix or bypasses masking on reuse',async t=>{
  const p=await start(t,['--mask-secrets','--output-shaper','concise'])
  const input=[user('Check '+key)]
  const tools=[{name:'read_file',description:'Details '.repeat(220)+other}]
  const send=async()=>{
    const r=await p.post(path,{input,tools,instructions:'Keep '+gh+' safe.'})
    assert.equal(r.status,200)
    assert.ok(!r.text.includes(suffix))
    assert.match(JSON.parse(r.text).instructions,/GITHUB_1\] safe\.\nBe concise/)
    return r.text
  }
  const one=await send()
  input.push(response('sk-'+suffix+'0'))
  const two=await send()
  assert.ok(two.startsWith(one.split('],"tools"')[0]+','))
  assert.match(JSON.parse(two).input.at(-1).output,/OPENAI_2\]/)
  assert.match(JSON.parse(two).tools[0].description,/OPENAI_3\]/)
  assert.ok(p.stats().at(-1).prefix_bytes>0)
  await p.restart()
  assert.equal(await send(),two)
})

test('shield protects all message shapes, including tool input, and fails closed on malformed requests',async t=>{
  let seen=0
  const p=await start(t,undefined,{},(_,res,body)=>{seen++;res.end(body)})
  const content='Here '+gh
  for(const [api,data] of [
    ['/v1/messages',{messages:[user([{type:'tool_result',tool_use_id:'t',content}])]}],
    ['/v1/chat/completions',{messages:[{role:'tool',tool_call_id:'t',content}]}],
    ['/api/v1/chat/completions',{messages:[user([{type:'text',text:content}])]}],
    ['/v1/responses',{input:content}],
    [path,{input:[{type:'function_call',name:'runner',call_id:'t',arguments:JSON.stringify({cmd:content})}]}],
    [path,{input:[{type:'function_call',name:'runner',call_id:'t',arguments:{nested:[{cmd:content}]}}]}]
  ]){
    const r=await p.post(api,data)
    assert.equal(r.status,200)
    assert.ok(!r.text.includes(gh))
    assert.match(r.text,/VIF_REDACTED_GITHUB_1/)
    assert.deepEqual(p.stats().at(-1).masked_secrets,{GITHUB:1})
  }
  const before=seen
  assert.equal((await p.post(path,'{"input":"'+gh+'"')).status,400)
  assert.equal(seen,before)
  assert.ok(!privateText(p).includes(gh))
})
