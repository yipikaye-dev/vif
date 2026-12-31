// Offline growing Responses histories. The fixture reports local rewrite time,
// separately from request upload, the loopback HTTP hops and provider time.
import assert from 'node:assert/strict'
import {mockProxy,response} from './proxy_fixture.mjs'

const iterations=30
const options=process.env.VIF_BENCH_TOOLS==='1'?['--stabilize-tools','--compact-tools','--mask-secrets']:[]
const quantile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]
const summary=values=>({median:quantile(values,.5),p95:quantile(values,.95)})
const endpoint='/api/v1/responses'
function history(padding) {
  const input=[{role:'user',content:'Find the worker failures and summarize the deployment'}]
  for(let i=0;i<634;i++) {
    const noisy=i<136
    const call_id='invocation-'+i
    if(padding)input.push({type:'reasoning',encrypted_content:'r'.repeat(padding)})
    input.push({type:'function_call',call_id,name:'exec_command',
      arguments:JSON.stringify({cmd:noisy?'ctest --output-on-failure':'git status -sb'})})
    const row=JSON.stringify({id:i,status:'running',component:'jobs/queue',message:'Worker waiting for next task',attempts:2})
    const raw=noisy?'job '+i+'\n'+'PASS worker passed\n'.repeat(157)+'ERROR task failed in worker.py:22':
      ('status '+i+'\n'+(row+'\n').repeat(15)).slice(0,1440)
    input.push(response(raw,call_id))
  }
  return input
}

for(const padding of [0,6800,5300]) {
  const functions=padding===5300?Array.from({length:1200},(_,i)=>{
    const name='read_'+(1199-i)
    const parameters={type:'object',properties:{
      file:{type:'string',description:'Path relative to the project root. May include a source directory.'},
      view:{type:'string',enum:['text','summary','symbols']}
    },required:['file'],additionalProperties:false}
    const description='Read the requested project file. Return the selected view. '+
      'Resolve paths relative to the active workspace. Use the symbols view for a large file. Avoid generated assets. '+
      'Examples: '+['src/app.ts','lib/worker.py','test/service.go','docs/guide.md'].map(file=>
        name+' accepts '+file+' as the file argument and text as the view.').join(' ')
    return {type:'function',name,description,parameters}
  }):undefined
  // Match the namespace hierarchy emitted by Codex for MCP connectors.
  const tools=functions&&Array.from({length:24},(_,i)=>({
    type:'namespace',name:'connector_'+(23-i),tools:functions.slice(i*50,i*50+50)
  }))
  let outgoing
  const proxy=await mockProxy((_,res,body)=>{outgoing=body;res.end('{}')},options)
  try {
    const input=history(padding)
    const send=async()=>{
      const r=await proxy.post(endpoint,{model:'offline',input,tools,stream:true},{session_id:'append'})
      assert.equal(r.status,200)
      return proxy.stats().at(-1)
    }
    const request_bytes=Buffer.byteLength(JSON.stringify({model:'offline',input,tools,stream:true}))
    const first=await send()
    assert.equal(first.tool_outputs,634)
    assert.equal(first.replaced,136)
    const sentTools=JSON.parse(outgoing).tools
    const suffix=JSON.stringify({tools:sentTools,stream:true}).slice(1)
    if(tools){
      assert.equal(first.tools_raw_bytes,Buffer.byteLength(JSON.stringify(tools)))
      assert.equal(first.tools_sent_bytes,Buffer.byteLength(JSON.stringify(sentTools)))
      if(options.length) {
        assert.ok(first.tools_sent_bytes<first.tools_raw_bytes*0.6)
        assert.equal(sentTools.flatMap(t=>t.tools).length,functions.length)
      }
    }
    let previous=outgoing
    const times=[],full=[]
    let hits=0
    for(let i=0;i<iterations;i++) {
      const prefix=previous.slice(0,-suffix.length-2)
      input.push(response('worker '+i+' ready','additional-'+i))
      // Vary leading whitespace to force a full scan on the same process
      // with a warmed memo/blob store. Alternate measurement order.
      const control=async()=>{
        const space=' '.repeat(i+1)
        const r=await proxy.post(endpoint,space+JSON.stringify({model:'offline',input,tools,stream:true}),{session_id:'control'})
        assert.equal(r.status,200)
        const row=proxy.stats().at(-1)
        assert.ok(!row.prefix_bytes)
        full.push(row.overhead_ms)
        assert.ok(outgoing.startsWith(space))
        return outgoing.slice(space.length)
      }
      let reference
      if(i%2)reference=await control()
      const row=await send()
      assert.equal(row.prefix_drift,undefined)
      assert.ok(outgoing.startsWith(prefix+','))
      previous=outgoing
      assert.equal(row.cache_hits,136)
      assert.equal(row.tool_outputs,635+i)
      times.push(row.overhead_ms)
      hits+=Number(Boolean(row.prefix_bytes))
      if(tools && row.prefix_bytes) assert.equal(row.suffix_bytes,Buffer.byteLength(JSON.stringify(tools))-2)
      if(!(i%2))reference=await control()
      assert.ok(reference===previous)
    }
    console.log(JSON.stringify({raw_bytes:first.raw_bytes,request_bytes,post_bytes:first.post_bytes,
      tools_raw_bytes:first.tools_raw_bytes,tools_sent_bytes:first.tools_sent_bytes,
      first_ms:first.overhead_ms,iterations,prefix_hits:hits,append_ms:summary(times),full_ms:summary(full)}))
    assert.equal(hits,iterations)
    // Opt in on a quiet release host. Shared CI runners are not latency labs.
    if(process.env.VIF_DELTA_MAX_MS)
      assert.ok(quantile(times,.5)<Number(process.env.VIF_DELTA_MAX_MS),
        'median append exceeded '+process.env.VIF_DELTA_MAX_MS+' ms on '+request_bytes+' bytes')
  } finally {await proxy.close()}
}
