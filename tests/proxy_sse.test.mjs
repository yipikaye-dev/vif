import assert from 'node:assert/strict'
import {request} from 'node:http'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {test} from 'node:test'
import {mockProxy} from '../eval/proxy_fixture.mjs'
import {createState} from '../eval/ui_data.mjs'

// Each part is released only after the client received the previous part.
// This detects buffering deterministically, even within one SSE line.
async function stream(t, path, parts, delays={}) {
  let server, watchdog, expired=false, index=0, received='', expected=''
  const send=()=>{
    const part=parts[index++]
    expected+=part
    if(index===parts.length)server.end(part)
    else server.write(part)
  }
  const p=await mockProxy((req,res)=>{
    server=res
    server.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'})
    watchdog=setTimeout(()=>{expired=true;server.end()},4000)
    send()
  })
  t.after(()=>{clearTimeout(watchdog);return p.close()})
  const response=await p.post(path,{stream:true},{authorization:'Bearer synthetic-test'},chunk=>{
    received+=chunk
    if(received===expected && index<parts.length)setTimeout(send,delays[index]??0)
  })
  clearTimeout(watchdog)
  assert.equal(expired,false,'proxy waited for a complete HTTP transfer or event')
  assert.equal(response.status,200)
  assert.equal(response.text,parts.join(''))
  const rows=p.stats()
  assert.equal(rows.length,1)
  assert.equal(rows[0].ok,true)
  assert.equal(rows[0].http_status,200)
  assert.equal(rows[0].error_kind,null)
  assert.doesNotMatch(JSON.stringify(rows),/synthetic-test|PRIVATE|authorization|Bearer|output_text/i)
  return rows[0]
}

test('Responses forwards partial SSE frames immediately and measures first data after comments',async t=>{
  const m=await stream(t,'/api/v1/responses',[
    ': keepalive\r','\n\r\nevent: response.created\r\nda','ta: {"type":"response.created"}\r\n\r\n',
    'data: {"type":"response.output_text.delta","delta":"PRIVATE","output":[{"type":"error"}]}\n\n',
    'event: response.completed\ndata: {"response":{"output":[{"content":"PRIVATE"}],\n',
    'data: "usa','ge":{"input_tokens":120,"input_tokens_details":{"cached_tokens":7',
    '2},"output_tokens":11,"cost":0.00325}}}\n\ndata: [DONE]\n\n'
  ],{2:60,3:60})
  assert.ok(m.ttft_ms>=40,'SSE comment counted as first data')
  assert.ok(m.stream_ms>=m.ttft_ms+40,'stream clock ended before completion')
  assert.deepEqual([m.input_tokens,m.cached_tokens,m.output_tokens,m.cost],[120,72,11,.00325])
})

test('chat completions accept the final usage event after large output and preserve reported zeroes',async t=>{
  const m=await stream(t,'/api/v1/chat/completions',[
    'data: {"choices":[{"delta":{"content":"'+ 'x'.repeat(131072)+'"}}],"usage":null}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":17,',
    '"prompt_tokens_details":{"cached_tokens":0},"total_cost":0}}\n\n',
    'data: [DONE]\n\n'
  ])
  assert.deepEqual([m.input_tokens,m.cached_tokens,m.output_tokens,m.cost],[80,0,17,0])
})

test('OpenRouter Responses and Chat SSE give the dashboard paired upstream token counts',async t=>{
  const p=await mockProxy((req,res)=>{
    const event=req.url.endsWith('/responses')
      ? {type:'response.completed',response:{usage:{
          input_tokens_details:{cached_tokens:530448},input_tokens:533100,output_tokens:100,
          // Compatibility fields must not overwrite the Responses counters.
          prompt_tokens:0,prompt_tokens_details:{cached_tokens:0},completion_tokens:0}}}
      : {choices:[],usage:{prompt_tokens:1200,prompt_tokens_details:{cached_tokens:900},completion_tokens:12}}
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n')
  })
  t.after(()=>p.close())
  const get=createState({usagePath:join(p.home,'usage.jsonl'),abPath:join(p.home,'ab.jsonl')})
  await p.post('/api/v1/responses',{stream:true})
  const {proxy,proxyRows:[row]}=get().usage
  assert.deepEqual([row.cached_tokens,row.input_tokens,row.output_tokens],[530448,533100,100])
  assert.equal(proxy.provider_cache_pct,100*530448/533100)
  await p.post('/api/v1/chat/completions',{stream:true})
  const both=get().usage.proxy
  assert.deepEqual([both.cache_samples,both.cached_tokens,both.input_tokens],[2,531348,534300])
  assert.equal(both.provider_cache_pct,100*531348/534300)
})

test('Anthropic merges cache reads and writes with fresh input and cumulative output',async t=>{
  const m=await stream(t,'/v1/messages',[
    'event: message_start\ndata: {"message":{"usage":{"input_tokens":25,"cache_creation_input_tokens":15,',
    '"cache_read_input_tokens":60,"output_tokens":1}}}\n\n',
    'event: message_delta\ndata: {"usage":{"output_tokens":42}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ])
  assert.deepEqual([m.input_tokens,m.cached_tokens,m.output_tokens],[100,60,42])
  assert.ok(!('cost' in m))
})

test('invalid usage, nested model text and malformed events cannot publish fabricated counters',async t=>{
  const m=await stream(t,'/v1/responses',[
    'data: {"usage":{"input_tokens":100,"output_tokens":27},bad}\n\n',
    'data: {"choices":[{"message":{"usage":{"cost":34}}}],"usage":{"input_tokens":"45",',
    '"output_tokens":-1,"cached_tokens":1.5,"cost":1e500}}\n\n',
    'data: {"usage":{"input_tokens":9007199254740992,"output_tokens":[90],"cost":"PRIVATE"}}\n\n',
    'data: [DONE]\n\n'
  ])
  assert.ok(m.ttft_ms>=0 && m.stream_ms>=m.ttft_ms)
  for(const k of ['input_tokens','cached_tokens','output_tokens','cost'])assert.ok(!(k in m),k)
})

test('plain JSON and an upstream error each log one completed transfer, with no invented TTFT',async t=>{
  const p=await mockProxy((req,res)=>{
    if(req.url==='/v1/messages')return res.writeHead(429,{'Content-Type':'application/json'}).end('{"error":"PRIVATE"}')
    res.writeHead(200,{'Content-Type':'application/json'})
    res.write('{"usage":{"input_tokens":700,"cached_tokens":600,')
    res.end('"output_tokens":12,"cost":1.5e-5}}')
  })
  t.after(()=>p.close())
  assert.equal((await p.post('/v1/responses',{})).status,200)
  assert.equal((await p.post('/v1/messages',{})).status,429)
  const rows=p.stats()
  assert.equal(rows.length,2)
  for(const row of rows)assert.ok(row.stream_ms>=0 && !('ttft_ms' in row))
  const [m,error]=rows
  assert.equal(m.ok,true)
  assert.equal(error.ok,false)
  assert.equal(error.http_status,429)
  assert.equal(error.error_kind,'upstream_4xx')
  assert.deepEqual([m.input_tokens,m.cached_tokens,m.output_tokens,m.cost],[700,600,12,.000015])
  assert.ok(!('input_tokens' in error))
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE/)
})

test('upstream disconnects before headers or during a 200 stream are recorded as failures',async t=>{
  const paths=[]
  const p=await mockProxy((req,res)=>{
    paths.push(req.url)
    if(req.url==='/v1/messages')return res.destroy()
    res.writeHead(200,{'Content-Type':'text/event-stream','Content-Length':'500','Connection':'close'})
    res.end('data: {"type":"response.created"}\n\n')
  })
  t.after(()=>p.close())
  assert.equal((await p.post('/v1/messages',{})).status,502)
  await assert.rejects(p.post('/v1/responses',{}))
  const rows=p.stats()
  assert.deepEqual(rows.map(row=>row.ok),[false,false])
  assert.deepEqual(rows.map(row=>row.http_status),[null,200])
  assert.deepEqual(paths,['/v1/messages','/v1/messages','/v1/responses'])
  assert.ok(rows[0].retry_curl_code>0)
  assert.equal(rows[1].retry_curl_code,undefined)
  for(const row of rows){
    assert.equal(row.error_kind,'upstream_disconnect')
    assert.ok(row.curl_code>0)
  }
  assert.ok(rows[1].ttft_ms>=0)
})

test('provider failures after HTTP 200 propagate verbatim without logging the error text',async t=>{
  const p=await mockProxy((req,res,body)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+body+'\n\n')
  })
  t.after(()=>p.close())
  for(const event of [{type:'error',message:'PRIVATE'},{type:'response.failed'},{error:{message:'PRIVATE'}}]){
    const r=await p.post('/v1/responses',event)
    assert.equal(r.text,'data: '+JSON.stringify(event)+'\n\n')
  }
  assert.deepEqual(p.stats().map(row=>row.ok),[false,false,false])
  for(const row of p.stats()){
    assert.equal(row.http_status,200)
    assert.equal(row.error_kind,'upstream_error')
  }
  assert.doesNotMatch(JSON.stringify(p.stats()),/PRIVATE/)
})

test('a downstream client abort during SSE is distinct from an upstream disconnect',async t=>{
  let upstream
  const p=await mockProxy((req,res)=>{
    upstream=res
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: {"delta":"PRIVATE"}\n\n')
  })
  t.after(()=>p.close())
  await new Promise((resolve,reject)=>{
    const req=request(p.url+'/v1/responses',{method:'POST',agent:false},res=>{
      res.on('error',()=>{})
      res.once('data',()=>res.destroy())
      res.once('close',resolve)
    })
    req.once('error',reject)
    req.setTimeout(3000,()=>req.destroy(Error('Missing SSE frame')))
    req.end('{}')
  })
  // Ensure the proxy observes the closed peer even on a buffered socket.
  upstream.end('data: '+ 'x'.repeat(512*1024)+'\n\n')
  for(let i=0;i<200;i++){
    try {
      const rows=p.stats()
      if(rows.length) {
        assert.equal(rows.length,1)
        const [r]=rows
        assert.deepEqual([r.ok,r.http_status,r.error_kind],[false,200,'client_abort'])
        assert.doesNotMatch(JSON.stringify(r),/PRIVATE/)
        return
      }
    } catch(e){if(e.code!=='ENOENT')throw e}
    await delay(10)
  }
  assert.fail('Missing client abort record')
})
