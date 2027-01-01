// Offline provider for integration tests and the compression microbenchmark.
// Only generated payloads, no real credentials, Codex sessions or external URLs.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {createServer, request} from 'node:http'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

export const binary=resolve(process.env.VIF_BIN||'build/vif')
export const response=(raw,id='call-1')=>({type:'function_call_output',call_id:id,output:raw})

export async function mockProxy(reply,options=[],persist=true,upstreamPath='',env={}) {
  const home=mkdtempSync(join(tmpdir(),'vif-proxy-'))
  const blobs=join(home,'blobs'), log=join(home,'usage.jsonl')
  const journal=options.includes('--log')?options[options.indexOf('--log')+1]:log
  let forwarded=0
  const server=createServer(async (req,res)=>{
    forwarded++
    const data=[]
    for await(const chunk of req)data.push(chunk)
    const body=Buffer.concat(data).toString()
    if(reply) reply(req,res,body)
    else res.writeHead(200,{'Content-Type':'application/json'}).end(body)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const upstream='http://127.0.0.1:'+server.address().port+upstreamPath
  let child,closed,url,diagnostics=''
  async function start() {
    child=spawn(binary,['proxy','--listen','127.0.0.1:0','--upstream',upstream,...(persist?['--blob-dir',blobs]:[]),...options],
      {env:{...env,HOME:home,PATH:process.env.PATH,VIF_LOG:log},stdio:['ignore','pipe','pipe']})
    closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
    child.stderr.on('data',buf=>diagnostics+=buf)
    child.stdout.on('data',buf=>diagnostics+=buf)
    url=await new Promise((ok,fail)=>{
      const timer=setTimeout(()=>fail(Error('Proxy startup timed out')),10000)
      child.once('error',fail)
      child.once('exit',()=>{clearTimeout(timer);fail(Error('Proxy startup failed: '+diagnostics))})
      child.stdout.once('data',buf=>{clearTimeout(timer);ok(String(buf).trim())})
    })
    if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))throw Error('Expected a loopback listener')
  }
  async function stop() {
    if(!child)return
    const proc=child
    child=null
    if(proc.exitCode===null && proc.signalCode===null)proc.kill()
    // Allow the normal five-second drain, but bound both child and pipe waits.
    let timedOut=false
    const timer=setTimeout(()=>{
      timedOut=true
      if(proc.exitCode===null && proc.signalCode===null)proc.kill('SIGKILL')
      proc.stdout.destroy()
      proc.stderr.destroy()
    },10000)
    const {code,signal}=await closed
    clearTimeout(timer)
    if(timedOut)throw Error('Proxy shutdown timed out: '+diagnostics)
    if(code!==0)throw Error('Proxy exited with '+(signal??code)+': '+diagnostics)
  }
  async function close(){
    try {await stop()} finally {
      server.closeAllConnections()
      server.close()
      rmSync(home,{recursive:true,force:true})
    }
  }
  async function post(path,body,headers={},onData,chunked=false) {
    const start=performance.now()
    const text=typeof body==='string'||Buffer.isBuffer(body)?body:JSON.stringify(body)
    const result=await new Promise((ok,fail)=>{
      const req=request(url+path,{method:'POST',agent:false,headers:{'content-type':'application/json',...headers}},res=>{
        const data=[]
        res.on('data',chunk=>{data.push(chunk);onData?.(chunk.toString())})
        res.on('end',()=>ok({status:res.statusCode,headers:res.headers,text:Buffer.concat(data).toString()}))
        res.on('error',fail)
      })
      req.setTimeout(10000,()=>req.destroy(Error('Proxy request timeout')))
      req.on('error',fail)
      if(chunked){req.write(text.slice(0,5));req.end(text.slice(5))}
      else req.end(text)
    })
    result.roundtrip_ms=performance.now()-start
    // The proxy sends EOF before logging so it can detect disconnects on
    // the last chunk. Wait only for requests seen by our fixture server,
    // outside the measured round trip. A missing record still fails the test.
    for (let i=0;forwarded;i++) {
      if (existsSync(journal)) {
        const text=readFileSync(journal,'utf8')
        // One logical request may reach the upstream a second time.
        const attempts=text.split('\n').length-1+(text.match(/"retry_curl_code":/g)?.length??0)
        if (attempts>=forwarded) break
      }
      if (i===100) throw Error('Missing proxy telemetry after completed request')
      await sleep(5)
    }
    return result
  }
  try {await start()} catch(e){await close();throw e}
  return {home,blobs,post,close,get url(){return url},diagnostics:()=>diagnostics,
    stats:()=>readFileSync(journal,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
    async restart(){await stop();await start()}}
}
