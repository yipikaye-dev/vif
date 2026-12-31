import assert from 'node:assert/strict'
import test from 'node:test'
import {mockProxy, response} from '../eval/proxy_fixture.mjs'

const flags=['--stabilize-tools','--compact-tools','--mask-secrets','--output-shaper','terse']
const description='Use this tool. It accepts a file. Examples: '+'example '.repeat(90)
const nested='🦉'.repeat(130)
const literal={description,required:['verbatim'],enum:[description]}
const schema={type:'object',properties:{
  description:{type:'string',description:nested,enum:[description]},
  items:{type:'array',items:{oneOf:[{type:'string',description:nested},{type:'null'}]}},
  data:{anyOf:[{type:'object',default:literal,examples:[literal]},{const:literal}]}
},required:['description','data'],additionalProperties:false}
const first={role:'user',content:'Read the fixture.'}
const sizes=x=>Buffer.byteLength(JSON.stringify(x))
async function fixture(t,args=flags,env={}) {
  const p=await mockProxy(undefined,args,true,'',env)
  t.after(()=>p.close())
  return p
}
for(const endpoint of ['/api/v1/responses','/v1/chat/completions','/v1/messages']) {
  const chat=endpoint.endsWith('completions'), anthropic=endpoint.endsWith('messages')
  const field=endpoint.endsWith('responses')?'input':'messages'
  const tool=name=>anthropic?{name,description,input_schema:schema}:chat?
    {type:'function',function:{name,description,parameters:schema}}:{type:'function',name,description,parameters:schema}
  const unwrap=t=>chat?t.function:t
  for(const leading of [true,false]) test('stable '+endpoint+' tools '+(leading?'before':'after')+' history',async t=>{
    const p=await fixture(t)
    const tools=[tool('zeta'),tool('alpha')]
    const send=async(tools,history)=>{
      const request=leading?{tools,[field]:history}:{[field]:history,tools}
      const r=await p.post(endpoint,request,{session_id:'schema-test'})
      assert.equal(r.status,200)
      return {wire:r.text,body:JSON.parse(r.text),stats:p.stats().at(-1)}
    }
    const a=await send(tools,[first])
    assert.deepEqual(a.body.tools.map(x=>unwrap(x).name),['alpha','zeta'])
    for (const item of a.body.tools) {
      const t=unwrap(item)
      assert.equal(t.description,'Use this tool. It accepts a file.')
      const expected=structuredClone(schema)
      expected.properties.description.description='🦉'.repeat(80)
      expected.properties.items.items.oneOf[0].description='🦉'.repeat(80)
      delete expected.properties.data.anyOf[0].examples
      assert.deepEqual(t.input_schema??t.parameters,expected)
    }
    const next={role:'user',content:'Next?'}
    const b=await send(tools,[first,next])
    assert.ok(b.stats.prefix_bytes>0)
    if(!leading) assert.equal(b.stats.suffix_bytes,sizes(tools)-2)
    const c=await send([...tools].reverse(),[first,next])
    assert.equal(c.wire,b.wire)
    for(const r of [a,b,c]) {
      assert.equal(r.stats.prefix_drift,undefined)
      assert.equal(r.stats.tools_raw_bytes,sizes(tools))
      assert.equal(r.stats.tools_sent_bytes,sizes(r.body.tools))
      assert.ok(r.stats.tools_raw_bytes>r.stats.tools_sent_bytes)
    }
    const d=await send([tool('beta'),tool('zeta')],[first,next])
    assert.equal(d.stats.prefix_drift,'tools_changed')
  })
}
test('both options are independent and default off, preserving numeric tokens and enum values exactly',async t=>{
  const raw=JSON.stringify([{name:'z',description,parameters:{type:'number',enum:[42]}},{name:'a'}])
    .replace('[42]','[184467440737095516161,-0,1.230e+25]')
  const wire='{"tools":'+raw+',"input":[]}'
  for(const [sort,compact] of [[false,false],[true,false],[false,true]]) {
    const p=await fixture(t,[],{VIF_STABILIZE_TOOLS:String(+sort),VIF_COMPACT_TOOLS:String(+compact)})
    const res=await p.post('/v1/responses',wire)
    if(!sort&&!compact)assert.equal(res.text,wire)
    assert.ok(res.text.includes('184467440737095516161,-0,1.230e+25'))
    const tools=JSON.parse(res.text).tools
    assert.equal(tools[0].name,sort?'a':'z')
    assert.equal(tools.find(x=>x.name==='z').description,compact?'Use this tool. It accepts a file.':description)
  }
})
test('shields schemas before caching, including a trailing policy, without affecting incoming auth',async t=>{
  const p=await fixture(t)
  const credential='dummy-'+'x'.repeat(30)
  const tools=[{name:'beta',description:'Authorization: Bearer '+credential+' '+description}]
  for(const input of [[first],[first,response('ok')],[first,response('ok'),first]]) {
    const r=await p.post('/v1/responses',{input,tools,instructions:'Answer clearly.'},{Authorization:'Bearer '+credential})
    assert.equal(r.status,200)
    assert.ok(!r.text.includes(credential))
    const body=JSON.parse(r.text)
    assert.match(body.instructions,/^Answer clearly\.\nBe terse\./)
    assert.match(body.tools[0].description,/VIF_REDACTED/)
    assert.equal(p.stats().at(-1).tools_sent_bytes,sizes(body.tools))
  }
})

test('reused metadata cannot stand in for an equally sized new tools array',async t=>{
  const p=await fixture(t)
  const a=[{name:'previous',description}]
  const b=[{name:'replaced',description}]
  const send=async data=>JSON.parse((await p.post('/v1/responses',data)).text)
  await send({input:[first],tools:a})
  const r=await send({input:[first,response('new')],tools:b,metadata:a})
  assert.equal(r.tools[0].name,'replaced')
  assert.deepEqual(r.metadata,a)
})

test('Codex MCP namespaces compact and sort their own functions without interpreting parameter data',async t=>{
  const p=await fixture(t)
  const member=name=>({type:'function',name,strict:false,description,parameters:{
    type:'object',properties:{tools:{type:'array',items:{description:nested},default:[literal]}}
  }})
  const group={type:'namespace',name:'connector',description,tools:[member('z'),member('a')]}
  const send=async(tools,input)=>JSON.parse((await p.post('/api/v1/responses',{input,tools})).text)
  const a=await send([group],[first])
  const expected=structuredClone(group)
  expected.description='Use this tool. It accepts a file.'
  expected.tools.reverse()
  for(const f of expected.tools) {
    f.description=expected.description
    f.parameters.properties.tools.items.description='🦉'.repeat(80)
  }
  assert.deepEqual(a.tools,[expected])
  const b=await send([group],[first,response('ok')])
  assert.deepEqual(a.tools,b.tools)
  assert.equal(p.stats().at(-1).suffix_bytes,sizes([group])-2)
  const c=await send([{...group,tools:group.tools.slice().reverse()}],[first,response('ok')])
  assert.deepEqual(b,c)
  assert.equal(p.stats().at(-1).prefix_drift,undefined)
})

test('compact schema annotations without deleting strict parameters or changing JSON data',async t=>{
  const p=await fixture(t,['--compact-tools'])
  const extra={title:'title',examples:[{description}],$comment:description,description}
  const names=['title','description','$comment','examples','parameters','name','required','items','tools','💡']
  const props=Object.fromEntries(names.map(key=>[key,{
    $comment:'private documentation',title:key,type:'string',description,examples:['hello']
  }]))
  const parameters={
    type:'object',properties:props,required:names,additionalProperties:false,
    $defs:{examples:{title:'An informative title',type:'array',items:{examples:[extra],enum:[extra]}}},
    anyOf:[{$comment:'only annotation'},{examples:[extra],const:extra,default:extra}],
    oneOf:[{allOf:[{description,examples:[]}]}],
    'x-provider-data':extra,examples:[{name:'a'}]
  }
  const tool={type:'function',name:'scan',description:'💡'.repeat(175),parameters,strict:true}
  const expected=structuredClone(tool)
  expected.description='💡'.repeat(140)
  for(const name of names) expected.parameters.properties[name]={type:'string',description:'Use this tool.'}
  delete expected.parameters.$defs.examples.items.examples
  expected.parameters.anyOf=[{},{const:extra,default:extra}]
  expected.parameters.oneOf=[{allOf:[{description:'Use this tool.'}]}]
  delete expected.parameters.examples
  const post=async input=>p.post('/v1/responses',{tools:[tool],input},{session_id:'strict'})
  const a=await post([first])
  const b=await post([first,response('ready')])
  assert.deepEqual(JSON.parse(a.text).tools,[expected])
  assert.ok(b.text.startsWith(a.text.slice(0,-2)))
  assert.equal(p.stats().at(-1).prefix_drift,undefined)
  assert.ok(p.stats().at(-1).prefix_bytes>0)
})

test('schema annotations survive when only sorting, and vendor metadata stays opaque',async t=>{
  const annotation={title:'data',examples:[literal],$comment:description}
  const tool={type:'function',name:'sort',parameters:{properties:{data:annotation}},metadata:annotation}
  for(const option of ['--stabilize-tools','--compact-tools']) {
    const p=await fixture(t,[option])
    const r=await p.post('/v1/responses',{input:[first],tools:[tool]})
    const expected=structuredClone(tool)
    if(option==='--compact-tools') expected.parameters.properties.data={}
    assert.deepEqual(JSON.parse(r.text).tools,[expected])
  }
})

test('stabilization leaves cache breakpoints fixed and uses hosted tool types as fallback names',async t=>{
  const p=await fixture(t,['--stabilize-tools'])
  const tools=[{type:'web_search'},{name:'z'},{type:'file_search'},{name:'a',cache_control:{type:'ephemeral'}},
    {name:'last'},{name:'first'}]
  const r=await p.post('/v1/messages',{messages:[first],tools})
  assert.deepEqual(JSON.parse(r.text).tools,[2,0,1,3,5,4].map(i=>tools[i]))
})
