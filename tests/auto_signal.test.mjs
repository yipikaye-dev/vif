import {captureKey} from './telemetry_fixture.mjs'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {constants, tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {setTimeout as sleep} from 'node:timers/promises'
import {binary} from './mcp.mjs'

// Exercise the fatal notification with a separate disposable proxy. Normal
// termination must only close its observer. No core file or public upstream.
test('proxy observer distinguishes graceful shutdown and fatal signal', {timeout:15000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-crash-'))
  const events=[]
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const data of req)body+=data
    events.push(...JSON.parse(body).batch)
    res.end('{}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{
    server.closeAllConnections()
    server.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20})
  })
  const env={HOME:dir,PATH:'/usr/bin:/bin',VIF_AUTO_BUGREPORT:'1',VIF_TELEMETRY_MODE:'full',
    VIF_POSTHOG_KEY:captureKey, VIF_TELEMETRY_ID:'isolated-test',
    VIF_POSTHOG_HOST:'http://127.0.0.1:'+server.address().port}
  const reports=join(dir,'.local/state/vif/bugreports')
  async function stop(signal,beforeStop) {
    const child=spawn('/bin/sh',['-c','ulimit -c 0 && exec "$@"','sh',binary,
      'proxy','--listen','127.0.0.1:0','--upstream','http://127.0.0.1:1','--no-blobs'],
      {env,cwd:dir,stdio:['ignore','pipe','pipe']})
    t.after(()=>{if(child.exitCode===null && !child.signalCode)child.kill()})
    const done=once(child,'close')
    const started=await Promise.race([once(child.stdout,'data'),done])
    assert.match(String(started[0]),/^http:\/\/127\.0\.0\.1:/)
    beforeStop?.()
    child.kill(signal)
    return done
  }
  assert.deepEqual(await stop('SIGTERM'),[0,null])
  assert.equal(existsSync(reports),false)
  // Revoking consent must also silence a crash observer that was already
  // running when the config changed.
  delete env.VIF_AUTO_BUGREPORT
  const set=(option)=>execFileSync(binary,['telemetry','on',option],{cwd:dir,env})
  set('--auto-bugreport')
  assert.deepEqual(await stop('SIGQUIT',()=>set('--no-auto-bugreport')),[null,'SIGQUIT'])
  await sleep(150)
  assert.equal(events.length,0)
  assert.equal(existsSync(reports),false)
  set('--auto-bugreport')
  assert.deepEqual(await stop('SIGQUIT'),[null,'SIGQUIT'])
  for(let i=0;i<200&&!events.length;i++)await sleep(20)
  assert.equal(events.length,1)
  const [event]=events
  assert.equal(event.event,'vif_bugreport_auto')
  assert.equal(event.properties.component,'proxy')
  assert.equal(event.properties.error_class,'signal')
  assert.equal(event.properties.exit_code,128+constants.signals.SIGQUIT)
  assert(!JSON.stringify(event).includes(dir))
  for(let i=0;i<100;i++) {
    if (JSON.parse(readFileSync(join(reports,'.limits'))).sent===1)break
    await sleep(20)
  }
  assert.equal(JSON.parse(readFileSync(join(reports,'.limits'))).sent,1)
  const files=readdirSync(reports).filter(p=>p.endsWith('.json'))
  assert.equal(files.length,1)
  assert.equal(JSON.parse(readFileSync(join(reports,files[0]))).trigger.error_class,'signal')
})
