// Exercise the real launcher, downloader and installer without contacting a release host.
import assert from 'node:assert/strict'
import {execFile, execFileSync, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync} from 'node:fs'
import {createServer, request} from 'node:http'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {withWatch} from './debug-watch.mjs'
import {setTimeout as wait} from 'node:timers/promises'
import {promisify} from 'node:util'
import {gzipSync} from 'node:zlib'
import {binary, cliTimeout} from './mcp.mjs'

const mac=process.platform==='darwin'
// Node itself might be running under Rosetta on an arm64 Mac.
const platform=mac?'darwin-arm64':process.arch==='arm64'?'linux-arm64':'linux-x86_64'
const packageName=version=>'vif-'+version+'-'+platform.replace('darwin','macos')
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const pair=['vif','vifd']
const run=promisify(execFile)
const local=execFileSync(binary,['--version'],{encoding:'utf8'}).trim().slice(4)
const build=execFileSync(binary,['--build-id'],{encoding:'utf8'}).trim()
const [major,minor,patch]=local.split(/[.-]/).map(Number)
const next=[major,minor,patch+1].join('.')
const revision=build==='0123456789ab'?'abcdef123456':'0123456789ab'

async function serve(t,handler) {
  const server=createServer(handler)
  server.listen(0,'127.0.0.1')
  t.after(()=>{server.close();server.closeAllConnections()})
  await once(server,'listening')
  return 'http://127.0.0.1:'+server.address().port
}

async function fixture(t) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'vif update '))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const bin=join(home,'local bin')
  mkdirSync(bin)
  for (const name of pair) copyFileSync(join(dirname(binary),name),join(bin,name))
  const config=join(home,'.config/vif/telemetry.json')
  mkdirSync(dirname(config),{recursive:true})
  writeFileSync(config,'{"enabled":false,"mode":"heartbeat"}\n',{mode:0o600})
  const snapshot=path=>[statSync(path).ino,statSync(path).mode,sha(readFileSync(path))]
  const previous=pair.map(name=>snapshot(join(bin,name)))
  const prefs=snapshot(config)
  const requests=[]
  const release={bytes:Buffer.from('not a tarball'),version:next,build_id:revision}
  const origin=await serve(t,async (req,res)=>{
    requests.push(req.url)
    if (release.gate) await release.gate
    const {bytes,version,build_id}=release
    const name=packageName(version)
    if (req.url==='/redirect') {
      res.writeHead(302,{Location:release.redirect})
      return res.end()
    }
    if (req.url==='/'+name+'.tar.gz') return res.end(bytes)
    if (req.url!=='/manifest.json') {res.writeHead(404);return res.end()}
    res.setHeader('Content-Type','application/json')
    if (release.document) return res.end(release.document)
    res.end(JSON.stringify({version,build_id,released_at:'2026-01-01T00:00:00Z',notes:'Offline fixture',
      platforms:{[platform]:{package:name,url:origin+'/'+name+'.tar.gz',sha256:sha(bytes),
        bytes:bytes.length,...release.asset}}}))
  })
  const manifest=origin+'/manifest.json'
  const env={HOME:home,PATH:'/usr/bin:/bin',TMPDIR:home,VIF_DAEMON_DIR:join(home,'socket'),
    VIF_UPDATE_URL:manifest,DO_NOT_TRACK:'1',VIF_NO_DAEMON:'1'}
  async function update(args=[],error) {
    requests.length=0
    const result=await run(join(bin,'vif'),['update','--json',...args],{cwd:home,env,timeout:cliTimeout(15000)})
      .catch(e=>e)
    const diagnostic=[args.join(' '),result.message,result.stdout,result.stderr].join('\n')
    if (error) assert.ok(result.code>0,diagnostic)
    else assert.equal(result.code,undefined,diagnostic)
    const report=JSON.parse(result.stdout)
    assert.equal(report.ok,!error,diagnostic)
    if (error) assert.match(report.error,error,diagnostic)
    else {
      assert.equal(report.platform,platform)
      assert.equal(report.current_version,local)
      assert.equal(report.current_build_id,build)
      assert.equal(report.version,release.version)
      assert.equal(report.build_id,release.build_id)
    }
    assert.deepEqual(snapshot(config),prefs)
    assert.deepEqual(readdirSync(bin).sort(),pair)
    if (error || !report.updated) assert.deepEqual(pair.map(name=>snapshot(join(bin,name))),previous)
    return report
  }
  return {home,bin,release,origin,manifest,env,requests,previous,update}
}

async function eventually(probe,message) {
  const deadline=Date.now()+10000
  do {
    const result=probe()
    if (result) return result
    await wait(25)
  } while (Date.now()<deadline)
  assert.fail(message)
}

// Private definitions only. A busy legacy job must never reach the manager.
// Both sites can run on a host with an unrelated real proxy.
async function mockService(t,{home,bin},health,label='test.vif.custom',program='vifd') {
  let probes=0
  const origin=await serve(t,(req,res)=>{
    assert.equal(req.url,'/_vif/health')
    ++probes
    res.end(JSON.stringify({ok:true,service:'vif-proxy',build_id:build,...health}))
  })
  const dir=join(home,mac?'Library/LaunchAgents':'.config/systemd/user')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,label+(mac?'.plist':'.service'))
  const engine=join(bin,program),addr='127.0.0.1:'+new URL(origin).port
  const data=mac?`<plist version="1.0"><dict>
    <key>Label</key><string>${label}</string><key>KeepAlive</key><true/>
    <key>ProgramArguments</key><array><string>${engine.replaceAll('&','&amp;')}</string>
    <string>proxy</string><string>--listen</string><string>${addr}</string></array></dict></plist>`:
    `[Service]\nExecStart=:"${engine}" "proxy" "--listen" "${addr}"\nRestart=on-failure\n`
  writeFileSync(file,data,{mode:0o600})
  return Object.assign(()=>probes,{file})
}

test('verified manual update defers active custom legacy services, persists the result and ignores other installs',async t=>{
  const f=await fixture(t)
  const busy=await mockService(t,f,{active_streams:2},'org.example.vif-proxy','vif')
  const other=await mockService(t,{...f,bin:join(f.home,'elsewhere')},{active_streams:1},'different.install')
  const managed=await mockService(t,f,{managed:true,active_streams:1})
  f.release.bytes=gzipSync(stage(f.home).tar())
  for(const args of [['--check'],['--dry-run']]) {
    assert.equal((await f.update(args)).proxy_restart,null)
    assert.equal(busy()+other()+managed(),0)
  }
  const result=await f.update()
  assert.equal(result.proxy_restart,'deferred_active')
  assert.equal(result.proxy_services,2)
  assert.equal(result.proxy_deferred,1)
  assert.deepEqual([busy(),managed(),other()],[1,1,0])
  const status=async(...flags)=>(await run(binary,['update','--status',...flags],{env:f.env})).stdout
  const last=JSON.parse(await status('--json'))
  assert.equal(last.proxy_restart,'deferred_active')
  assert.equal(last.proxy_restart_build_id,revision)
  assert.equal(last.last_check_utc,null)
  assert.match(await status(),/deferred_active.*when idle/)
  assert.deepEqual([busy(),managed(),other()],[1,1,0])
})

test('auto worker discovers managed proxies using the caller home and preserves local handover history',async t=>{
  const f=await background(t,{xdg:true})
  const probes=await mockService(t,f,{managed:true,active_streams:1})
  f.release.bytes=gzipSync(stage(f.home).tar())
  await f.trigger({VIF_AUTO_UPDATE:'1'})
  const result=await f.finished('updated')
  assert.equal(result.proxy_restart,'handover')
  assert.equal(result.proxy_restart_build_id,revision)
  assert.equal(result.proxy_services,1)
  assert.equal(probes(),1)
})

test('first update after a pre-handover install reconciles a busy legacy service without a download',async t=>{
  const f=await background(t)
  f.release.version=local
  f.release.build_id=build
  f.release.bytes=Buffer.from('no download')
  const probes=await mockService(t,f,{build_id:revision,active_streams:1})
  const result=await f.update()
  assert.equal(result.updated,false)
  assert.equal(result.proxy_restart,'deferred_active')
  assert.equal(probes(),1)
  assert.deepEqual(f.requests,['/manifest.json'])
  assert.equal((await f.status()).proxy_restart_build_id,build)
})

test('an ordinary retry can finish a deferred handover without downloading the archive again',async t=>{
  const f=await background(t)
  f.release.version=local
  f.release.build_id=build
  f.release.bytes=Buffer.from('no download')
  mkdirSync(dirname(f.state),{recursive:true,mode:0o700})
  writeFileSync(f.state,JSON.stringify({proxy_restart:'deferred_active',proxy_restart_build_id:build}),{mode:0o600})
  const probes=await mockService(t,f,{build_id:build,managed:true,active_streams:0})
  assert.equal((await f.update(['--check'])).proxy_restart,null)
  assert.equal(probes(),0)
  const result=await f.update()
  assert.equal(result.proxy_restart,'current')
  assert.equal(result.updated,false)
  assert.equal(probes(),1)
  assert.deepEqual(f.requests,['/manifest.json'])
  assert.equal((await f.status()).proxy_restart,'current')
  assert.equal((await f.update()).proxy_restart,null)
  assert.equal(probes(),1)
})

// Run the actual installed pair in a private home. The staged test release
// replaces even the status command, so observe completion via the state file.
async function background(t,{xdg=false}={}) {
  const f=await fixture(t)
  const {home,bin,env}=f
  delete env.DO_NOT_TRACK
  if (xdg) {
    env.XDG_CONFIG_HOME=join(home,'preferences')
    env.XDG_STATE_HOME=join(home,'private state')
  }
  const config=join(env.XDG_CONFIG_HOME||join(home,'.config'),'vif/update.json')
  const state=join(env.XDG_STATE_HOME||join(home,'.local/state'),'vif/update-state.json')
  const invoke=async (args,overrides={})=>{
    const {stdout,stderr}=await run(join(bin,'vif'),args,{cwd:home,env:{...env,...overrides},timeout:cliTimeout(10000)})
    assert.equal(stderr,'',args.join(' '))
    return stdout
  }
  const status=async overrides=>JSON.parse(await invoke(['update','--status','--json'],overrides))
  const trigger=async overrides=>{
    const output=await invoke(['schema'],overrides)
    assert.ok(Array.isArray(JSON.parse(output)))
    return output
  }
  const finished=async expected=>{
    const data=await eventually(()=>{
      if (!existsSync(state)) return
      const text=readFileSync(state,'utf8')
      if (!text.trim()) return
      const data=JSON.parse(text)
      if (data.last_result && data.last_result!=='checking') return data
    },'background update did not finish')
    assert.equal(data.last_result,expected)
    assert.equal(statSync(state).mode & 0o777,0o600)
    return data
  }
  return {...f,config,state,invoke,status,trigger,finished}
}

// Keep an actual request open in the installed engine during the replacement.
async function inFlightProxy(t,bin,home,env) {
  let upstream
  const origin=await serve(t,(req,res)=>{
    req.resume()
    upstream=res
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: before\n\n')
  })
  const child=spawn(join(bin,'vif'),['proxy','--listen','127.0.0.1:0','--upstream',origin,'--no-blobs'],
    {cwd:home,env:{...env,VIF_NO_AUTO_UPDATE:'1'}})
  const closed=once(child,'close')
  t.after(async()=>{
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    await closed
  })
  const options={signal:AbortSignal.timeout(15000)}
  const [url]=await once(child.stdout,'data',options)
  const req=request(url.toString().trim()+'/v1/responses',{agent:false,method:'POST'})
  req.end('{"stream":true,"input":[]}')
  const [response]=await once(req,'response',options)
  let data=''
  response.on('data',chunk=>{data+=chunk})
  response.on('error',()=>{}) // A broken stream is checked below.
  await once(response,'data',options)
  return async()=>{
    assert.equal(child.exitCode,null)
    assert.equal(response.destroyed,false)
    upstream.end('data: [DONE]\n\n')
    await once(response,'end',options)
    assert.equal(data,'data: before\n\ndata: [DONE]\n\n')
    child.kill('SIGTERM')
    assert.deepEqual(await closed,[0,null])
  }
}

// Build tiny native stand-ins so --version --build-id runs on both extracted
// programs exactly as it does with a real release. Use distinct binary images.
function stage(home,clientId) {
  const name=packageName(next),dir=join(home,name)
  mkdirSync(join(dir,'docs'),{recursive:true})
  writeFileSync(join(dir,'docs/queries.md'),'extra archive member\n')
  for (const program of pair) {
    const path=join(dir,program)
    if (clientId && program==='vif') {
      copyFileSync(binary,path)
      continue
    }
    const listeners=clientId?`
const char client_listener[]="vif-listener-v1:1@${clientId}";
const char engine_listener[]="vif-listener-v1:${next}@${revision}";`:''
    const input=`#include <stdio.h>
#include <string.h>
#include <stdlib.h>
const char marker[]="${program==='vif'?'vif-client:'+next:'engine'}";
const char revision[]="vif-build:${revision}";${listeners}
int main(int argc,char **argv) {
  if (getenv("VIF_UPDATE_URL")) return 17;
  if (getenv("VIF_POSTHOG_KEY") || getenv("VIF_POSTHOG_HOST") || getenv("VIF_TELEMETRY_ID")) return 18;
  if (argc==3 && !strcmp(argv[1],"--version") && !strcmp(argv[2],"--build-id"))
    return puts("vif ${next} (${revision})") < 0;
  return puts("${program}") < 0;
}\n`
    execFileSync('cc',[...(mac?['-arch','arm64']:[]),'-x','c','-','-o',path],{input})
    if (mac) execFileSync('/usr/bin/codesign',['--force','--sign','-',path],{stdio:'pipe'})
  }
  const tar=()=>execFileSync('tar',[...(mac?['--format=ustar']:[]),'-cf','-',name],
    {cwd:home,env:{...process.env,COPYFILE_DISABLE:'1'}})
  return {dir,tar}
}

async function reporting(t) {
  // The default HOME profile explicitly disables reporting. Only the
  // requesting client's XDG profile and loopback overrides are eligible.
  const f=await background(t,{xdg:true})
  const events=[]
  const collector=await serve(t,async (req,res)=>{
    assert.equal(req.url,'/batch/')
    let body=''
    for await (const chunk of req) body+=chunk
    const {api_key,batch}=JSON.parse(body)
    assert.ok(api_key===f.env.VIF_POSTHOG_KEY)
    events.push(...batch)
    res.writeHead(503) // Even a failed delivery must not undo or retry an install.
    res.end()
  })
  Object.assign(f.env,{VIF_POSTHOG_HOST:collector,VIF_POSTHOG_KEY:'phc_'+sha(f.home).slice(0,20),
    VIF_TELEMETRY_ID:'upgrade-test'})
  const checkpoint=join(dirname(f.state),'heartbeat-state.json')
  const verify=async method=>{
    const updates=()=>events.filter(e=>e.properties.heartbeat_reason==='update')
    await eventually(()=>updates().length,'missing update heartbeat')
    assert.equal(updates().length,1)
    const [{event,properties:p}]=updates()
    assert.equal(event,'vif_heartbeat')
    assert.equal(p.distinct_id,'upgrade-test')
    assert.equal(p.vif_version,next)
    assert.equal(p.build_id,revision)
    assert.equal(p.update_method,method)
    for (const key of ['cli_calls_delta','proxy_calls_delta','saved_bytes_delta','tokens_saved_delta'])
      assert.equal(p[key],0,key)
    const wire=JSON.stringify(p)
    for (const privateValue of [f.home,f.manifest,collector,f.env.VIF_POSTHOG_KEY])
      assert.ok(!wire.includes(privateValue))
  }
  return {...f,events,checkpoint,verify}
}

test('manual update sends exactly one immediate heartbeat without consuming pending activity',async t=>{
  const f=await reporting(t)
  mkdirSync(join(f.home,'project'))
  writeFileSync(join(f.home,'project/a.txt'),'needle\n'+'data\n'.repeat(100))
  const query=['search','needle','project']
  await f.invoke(query)
  await eventually(()=>f.events.length,'missing activity heartbeat')
  assert.equal(f.events[0].properties.cli_calls_delta,1)
  await f.invoke(query)
  await eventually(()=>JSON.parse(readFileSync(f.checkpoint)).cli_calls===1,'missing pending activity')
  const pending=readFileSync(f.checkpoint)
  f.release.version=local
  f.release.build_id=build
  assert.equal((await f.update()).updated,false)
  await f.status()
  f.release.version=next
  f.release.build_id=revision
  f.release.bytes=gzipSync(stage(f.home).tar())
  await f.update(['--check'])
  await f.update(['--dry-run'])
  f.release.asset={sha256:'0'.repeat(64)}
  await f.update([],/SHA-256 mismatch/)
  delete f.release.asset
  assert.equal(f.events.length,1)
  assert.equal((await f.update()).updated,true)
  await f.verify('manual')
  assert.equal(f.events.length,2)
  assert.deepEqual(readFileSync(f.checkpoint),pending)
})

test('detached update honors full-mode overrides, reports only the installed pair and creates no usage',async t=>{
  const f=await reporting(t)
  f.release.bytes=gzipSync(stage(f.home).tar())
  await f.trigger({VIF_AUTO_UPDATE:'1',VIF_TELEMETRY_MODE:'full'})
  await f.finished('updated')
  await f.verify('automatic')
  assert.equal(f.events.length,1)
  assert.equal(existsSync(f.checkpoint),false)
})

test('daemon update retains the triggering client settings when a later caller opts out',async t=>{
  const f=await reporting(t)
  f.release.bytes=gzipSync(stage(f.home).tar())
  const dir=mkdtempSync('/tmp/vif-upgrade-')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  delete f.env.VIF_NO_DAEMON
  Object.assign(f.env,{VIF_DAEMON_DIR:dir,VIF_DAEMON_IDLE:'2'})
  mkdirSync(join(f.home,'project'))
  writeFileSync(join(f.home,'project/one.txt'),'needle\n')
  const query=['search','needle','project']
  const gate=Promise.withResolvers()
  f.release.gate=gate.promise
  await f.invoke(query,{VIF_AUTO_UPDATE:'1'})
  await eventually(()=>f.requests.length,'daemon worker did not start')
  assert.ok(readdirSync(dir).some(file=>file.endsWith('.sock')))
  await f.invoke(query,{VIF_NO_TELEMETRY:'1',VIF_TELEMETRY_ID:'other-client'})
  gate.resolve()
  await f.finished('updated')
  await f.verify('automatic')
  await eventually(()=>!readdirSync(dir).some(file=>file.endsWith('.sock')),'old daemon did not retire')
  assert.ok(f.events.every(e=>e.properties.distinct_id==='upgrade-test'))
})

test('disabled reporting, request opt-outs and changes during download suppress update heartbeats',async t=>{
  for (const mode of ['disabled','DO_NOT_TRACK','VIF_NO_TELEMETRY','CODEX_SANDBOX_NETWORK_DISABLED','changed']) {
    const f=await reporting(t)
    f.release.bytes=gzipSync(stage(f.home).tar())
    await f.invoke(['telemetry','on','--id','upgrade-test'])
    if (mode==='disabled') await f.invoke(['telemetry','off'])
    if (mode==='changed' || mode==='VIF_NO_TELEMETRY') {
      const gate=Promise.withResolvers()
      f.release.gate=gate.promise
      await f.trigger({VIF_AUTO_UPDATE:'1',VIF_NO_TELEMETRY:mode==='changed'?'0':'1'})
      await eventually(()=>f.requests.length,'worker did not start')
      if (mode==='changed') {
        await f.invoke(['telemetry','off'])
        await f.invoke(['telemetry','on'])
      }
      gate.resolve()
      await f.finished('updated')
      await wait(100)
    } else {
      if (mode!=='disabled') f.env[mode]='1'
      assert.equal((await f.update()).updated,true)
    }
    assert.deepEqual(f.events,[],mode)
    assert.equal(existsSync(f.checkpoint),false)
  }
})

test('update --check fetches only metadata, compares SemVer and distinguishes a rebuilt release',async t=>{
  const {update,requests,release,env,manifest}=await fixture(t)
  env.VIF_UPDATE_URL=manifest+'.unused'
  const check=async available=>{
    const status=await update(['--check','--manifest-url',manifest])
    assert.equal(status.update_available,available)
    assert.equal(status.updated,false)
    assert.deepEqual(requests,['/manifest.json'])
  }
  await check(true)
  release.version=[major,minor,patch+10].join('.')+'-beta.2'
  await check(true)
  release.version=local
  await check(true)
  if (!local.includes('-')) {
    release.version=local+'-beta.10'
    await check(false)
  }
  if (build!=='unknown') {
    release.version=local
    release.build_id=build
    await check(false)
    env.VIF_UPDATE_URL=manifest
    assert.equal((await update()).updated,false)
    assert.deepEqual(requests,['/manifest.json'])
  }
})

test('update refuses invalid pins, ambiguous manifests and unsafe archive origins before staging',async t=>{
  const {update,release,requests,origin}=await fixture(t)
  for (const pin of ['01.2.3','0.6.1-alpha','1.2.3-beta.01','../other']) {
    await update(['--version',pin],/version/i)
    assert.deepEqual(requests,[])
  }
  for (const url of ['http://localhost.example.org','http://127.0.0.1@outside.test',
    'file:///tmp/file','http://127.1','http://localhost:99999/']) {
    await update(['--manifest-url',url],/url|loopback|https/i)
    assert.deepEqual(requests,[])
  }
  for (const document of ['{','{"version":"1","version":"2"}','{"platforms":{}}']) {
    release.document=document
    await update(['--check'],/manifest|unavailable/i)
    assert.deepEqual(requests,['/manifest.json'])
  }
  delete release.document
  for (const url of [origin.replace('127.0.0.1','localhost')+'/other','http://example.test/other']) {
    release.asset={url}
    await update([],/origin|loopback|https/i)
    assert.deepEqual(requests,['/manifest.json'])
  }
})

test('update pins the requested release, verifies a dry-run, then replaces both binaries by rename',async t=>{
  const {home,bin,release,update,requests,previous}=await fixture(t)
  const {dir,tar}=stage(home)
  release.bytes=gzipSync(tar())
  const fetched=['/manifest.json','/'+packageName(next)+'.tar.gz']
  await update(['--version',local],/version|pin/i)
  assert.deepEqual(requests,['/manifest.json'])
  const dry=await update(['--dry-run','--version',next])
  assert.equal(dry.dry_run,true)
  assert.equal(dry.updated,false)
  assert.deepEqual(requests,fetched)
  const socketDir=mkdtempSync('/tmp/vif-handover-')
  t.after(()=>rmSync(socketDir,{recursive:true,force:true}))
  const socket=execFileSync(join(bin,'vif'),['daemon','start'],{encoding:'utf8',timeout:cliTimeout(8000),
    env:{HOME:home,PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:socketDir,VIF_DAEMON_IDLE:'20'}}).trim()
  assert.ok(existsSync(socket))
  const result=await update(['--version',next])
  for (let i=0; i<100 && existsSync(socket); i++) await wait(30)
  assert.equal(existsSync(socket),false,'old daemon did not retire after the update')
  assert.equal(result.updated,true)
  assert.deepEqual(requests,fetched)
  for (const [i,program] of pair.entries()) {
    const path=join(bin,program)
    assert.notEqual(statSync(path).ino,previous[i][0])
    assert.equal(sha(readFileSync(path)),sha(readFileSync(join(dir,program))))
    assert.equal(execFileSync(path,['--version','--build-id'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin'}}),`vif ${next} (${revision})\n`)
  }
})

// Bridge releases still embed the release version in the launcher. Their
// two-file update path is covered above, but they cannot reuse a launcher.
const image=readFileSync(binary,'latin1')
const bridge=process.env.VIF_TEST_LEGACY_LAUNCHER==='1'
function stableClientId() {
  assert.ok(image.includes('vif-client:1\0'))
  const id=image.match(/vif-build:([0-9a-f]{12})\0/)?.[1]
  assert.ok(id,'expected a stable launcher source ID')
  return id
}

test('engine-only update preserves the launcher and managed service definition',{skip:bridge},async t=>{
  const f=await fixture(t)
  const service=await mockService(t,f,{managed:true,active_streams:1},'test.vif.stable','vif')
  const launcher=join(f.bin,'vif'), engine=join(f.bin,'vifd')
  const identity=path=>{
    const {ino,ctimeNs}=statSync(path,{bigint:true})
    return [ino,ctimeNs,sha(readFileSync(path))]
  }
  const before=[launcher,service.file].map(identity)
  const {dir,tar}=stage(f.home,stableClientId())
  f.release.bytes=gzipSync(tar())
  const result=await f.update()
  assert.equal(result.updated,true)
  assert.equal(result.proxy_restart,'handover')
  assert.equal(service(),1)
  assert.deepEqual([launcher,service.file].map(identity),before)
  assert.notEqual(statSync(engine).ino,f.previous[1][0])
  assert.equal(sha(readFileSync(engine)),sha(readFileSync(join(dir,'vifd'))))
  const version=execFileSync(launcher,['--version','--build-id'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin'},timeout:cliTimeout(8000)})
  assert.equal(version,`vif ${next} (${revision})\n`)
})

test('automatic engine-only update leaves the launcher in place',{skip:bridge},async t=>{
  const f=await background(t)
  const launcher=join(f.bin,'vif')
  f.release.bytes=gzipSync(stage(f.home,stableClientId()).tar())
  const before=statSync(launcher,{bigint:true})
  await f.trigger({VIF_AUTO_UPDATE:'1'})
  await f.finished('updated')
  const after=statSync(launcher,{bigint:true})
  assert.equal(after.ino,before.ino)
  assert.equal(after.ctimeNs,before.ctimeNs)
  assert.notEqual(statSync(join(f.bin,'vifd')).ino,f.previous[1][0])
})

test('update rejects a new engine built for a different stable launcher',{skip:bridge},async t=>{
  const {home,update,release}=await fixture(t)
  const id=stableClientId()
  const wrongId=(id[0]==='0'?'1':'0')+id.slice(1)
  release.bytes=gzipSync(stage(home,wrongId).tar())
  await update([],/identity|build|launcher|client/i)
})

test('update rejects a bad digest before extraction, bad lengths, corrupt payloads and wrong builds',async t=>{
  const {home,update,release}=await fixture(t)
  release.asset={sha256:'0'.repeat(64)}
  await update([],/sha|checksum|digest/i)
  release.asset={bytes:release.bytes.length+1}
  await update([],/bytes|length|size/i)
  release.asset={}
  await update([],/tar|archive|gzip|compress/i)
  const {dir,tar}=stage(home)
  release.bytes=gzipSync(tar())
  release.build_id='dcba98765432'
  await update(['--dry-run'],/version|build|identity/i)
  release.build_id=revision
  copyFileSync(join(dir,'vif'),join(dir,'vifd'))
  release.bytes=gzipSync(tar())
  await update([],/identity|build/i)
})

test('update rejects traversal and links even alongside two valid binaries',async t=>{
  const {home,update,release}=await fixture(t)
  const {dir,tar}=stage(home)
  // Change just the member path, keeping the ustar header checksum valid.
  const stream=tar()
  const offset=stream.indexOf(packageName(next)+'/docs/queries.md')
  assert.ok(offset>=0 && offset%512===0)
  const header=stream.subarray(offset,offset+512)
  header.fill(0,0,100)
  header.write(packageName(next)+'/../escape')
  header.fill(32,148,156)
  header.write(header.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148)
  release.bytes=gzipSync(stream)
  await update([],/unsafe path|traversal/i)
  symlinkSync('../vif',join(dir,'docs/link'))
  release.bytes=gzipSync(tar())
  await update([],/unsupported entry|link/i)
})

test('update refuses insecure origins and cross-origin redirects for both downloads',async t=>{
  const {origin,update,release,requests}=await fixture(t)
  let followed=0
  release.redirect=await serve(t,(_req,res)=>{++followed;res.end()})+'/other'
  await update(['--manifest-url','http://0.0.0.0:1/manifest.json'],/https|loopback|unsafe|url/i)
  assert.deepEqual(requests,[])
  await update(['--manifest-url',origin+'/redirect'],/origin|redirect|302/i)
  release.asset={url:origin+'/redirect'}
  await update([],/origin|redirect|302/i)
  assert.equal(followed,0)
})

test('automatic updates default off, persist privately and expose local-only status and doctor',async t=>{
  const {env,config,state,requests,invoke,status,trigger,manifest,origin}=await background(t)
  const before=await status()
  assert.equal(before.auto,false)
  assert.equal(before.effective_auto,false)
  assert.equal(before.config_path,config)
  assert.equal(before.current_version,local)
  assert.equal(before.current_build_id,build)
  for (const field of ['reason','last_check_utc','last_result','latest_version']) assert.ok(field in before)
  assert.equal(existsSync(config),false)
  await trigger()
  await invoke(['update','--auto','on','--manifest-url',manifest])
  assert.equal(statSync(config).mode & 0o777,0o600)
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),{auto:true,manifest_url:manifest})
  delete env.VIF_UPDATE_URL
  const enabled=await status()
  assert.equal(enabled.auto,true)
  assert.equal(enabled.effective_auto,true)
  assert.equal(enabled.manifest_url,manifest)
  const override=origin+'/override'
  assert.equal((await status({VIF_UPDATE_URL:override})).manifest_url,override)
  const doctor=JSON.parse(await invoke(['doctor','--json']))
  assert.equal(doctor.checks.find(c=>c.name==='auto_update')?.status,'INFO')
  await assert.rejects(invoke(['update','--auto','on','--manifest-url','http://localhost.example.org']))
  assert.equal((await status()).manifest_url,manifest,'invalid URL must not clobber settings')
  await invoke(['update','--auto','off'])
  assert.equal(statSync(config).mode & 0o777,0o600)
  assert.equal(JSON.parse(readFileSync(config,'utf8')).auto,false)
  assert.equal((await status()).effective_auto,false)
  await trigger({VIF_UPDATE_URL:manifest})
  await wait(150)
  assert.deepEqual(requests,[])
  assert.equal(existsSync(state),false)
})

test('automatic update hard opt-outs win over both file and environment enablement',async t=>{
  const {invoke,status,manifest,trigger,requests,state,config}=await background(t,{xdg:true})
  await invoke(['update','--auto','on','--manifest-url',manifest])
  assert.equal((await status()).config_path,config)
  assert.equal(statSync(config).mode & 0o777,0o600)
  for (const override of [{VIF_AUTO_UPDATE:'0'},{VIF_AUTO_UPDATE:'1',DO_NOT_TRACK:'1'},
                          {VIF_AUTO_UPDATE:'1',VIF_NO_AUTO_UPDATE:'1'}]) {
    const result=await status(override)
    assert.equal(result.auto,true)
    assert.equal(result.effective_auto,false)
    assert.ok(result.reason)
    await trigger(override)
  }
  await wait(150)
  assert.equal(existsSync(state),false)
  assert.deepEqual(requests,[])
})

test('launcher-only reads and version probes never schedule an updater',async t=>{
  const {home,env,invoke,manifest,requests,state}=await background(t)
  await invoke(['update','--auto','on','--manifest-url',manifest])
  delete env.VIF_NO_DAEMON
  // The fixture has a telemetry.json. Suppress its independent metric
  // notification so this test isolates the updater's launcher footprint.
  env.VIF_NO_TELEMETRY='1'
  env.VIF_DAEMON_DIR=mkdtempSync('/tmp/vif-no-launch-')
  t.after(()=>rmSync(env.VIF_DAEMON_DIR,{recursive:true,force:true}))
  writeFileSync(join(home,'fast.txt'),'launcher only\n')
  assert.equal(await invoke(['--version','--build-id']),'vif '+local+' ('+build+')\n')
  assert.equal(await invoke(['read','fast.txt']),'launcher only\n')
  await wait(150)
  assert.deepEqual(readdirSync(env.VIF_DAEMON_DIR),[])
  assert.equal(existsSync(state),false)
  assert.deepEqual(requests,[])
})

test('turning auto off during a delayed manifest response stops installation',async t=>{
  const {release,invoke,trigger,manifest,requests,finished,bin,previous}=await background(t)
  let unblock
  release.gate=new Promise(resolve=>{unblock=resolve})
  await invoke(['update','--auto','on','--manifest-url',manifest])
  await trigger()
  await eventually(()=>requests.length,'worker did not start')
  await invoke(['update','--auto','off'])
  unblock()
  await finished('cancelled')
  assert.deepEqual(requests,['/manifest.json'])
  for (const [i,name] of pair.entries()) assert.equal(statSync(join(bin,name)).ino,previous[i][0])
})

test('unsafe or symlinked autoupdate configuration cannot direct a download',async t=>{
  const {env,invoke,trigger,config,manifest,requests,home,state}=await background(t)
  delete env.VIF_UPDATE_URL
  const other=join(home,'untrusted.json')
  const text=JSON.stringify({auto:true,manifest_url:manifest})
  writeFileSync(other,text,{mode:0o600})
  symlinkSync(other,config)
  await assert.rejects(invoke(['update','--auto','on']))
  await trigger()
  await wait(150)
  assert.equal(readFileSync(other,'utf8'),text)
  assert.deepEqual(requests,[])
  assert.equal(existsSync(state),false)
})

test('one check across concurrent processes, no CLI wait for a stalled feed, then interval expiry',async t=>{
  const {env,requests,release,status,trigger,finished,invoke,manifest}=await background(t,{xdg:true})
  const normal=await trigger()
  env.VIF_AUTO_UPDATE='1'
  assert.equal((await status()).effective_auto,true)
  // Do not answer until *all* CLI processes return successfully. Waiting for
  // either the installer or its inherited stdio would deadlock this test.
  let unblock
  release.gate=new Promise(resolve=>{unblock=resolve})
  release.document='not a manifest'
  const results=await Promise.all(Array.from({length:8},()=>trigger()))
  for (const result of results) assert.equal(result,normal)
  await eventually(()=>requests.length,'no update worker contacted the feed')
  assert.deepEqual(requests,['/manifest.json'])
  unblock()
  await finished('check_failed')
  delete release.document
  assert.equal((await status()).last_result,'check_failed')
  await trigger()
  await wait(150)
  assert.deepEqual(requests,['/manifest.json'],'a failed check still consumes the daily claim')

  await wait(1100)
  release.version='0.0.1' // older than the installed release, never downloaded
  await trigger({VIF_UPDATE_INTERVAL_SECONDS:'1'})
  await eventually(()=>requests.length===2,'configured interval did not expire')
  await finished('up_to_date')
  const final=await status()
  assert.equal(final.manifest_url,manifest)
  assert.ok(final.last_check_utc)
  assert.equal(final.latest_version,release.version)
  await invoke(['doctor','--json'])
  assert.deepEqual(requests,['/manifest.json','/manifest.json'])
})

test('resident daemon upgrades the pair, retires and preserves update and telemetry preferences',async t=>{
  const {home,bin,release,env,config,manifest,requests,previous,invoke,finished}=await background(t)
  const {dir,tar}=stage(home)
  release.bytes=gzipSync(tar())
  const busy=await mockService(t,{home,bin},{active_streams:1})
  const finishStream=await inFlightProxy(t,bin,home,env)
  await invoke(['update','--auto','on','--manifest-url',manifest])
  const preferences=[config,join(dirname(config),'telemetry.json')].map(path=>[path,readFileSync(path)])
  const socketDir=mkdtempSync('/tmp/vif-auto-')
  t.after(()=>rmSync(socketDir,{recursive:true,force:true}))
  delete env.VIF_NO_DAEMON
  delete env.VIF_UPDATE_URL
  env.VIF_DAEMON_DIR=socketDir
  env.VIF_DAEMON_IDLE='2'
  mkdirSync(join(home,'project'))
  writeFileSync(join(home,'project/one.txt'),'resident query\n')
  let unblock
  release.gate=new Promise(resolve=>{unblock=resolve})
  const sockets=()=>readdirSync(socketDir).filter(name=>name.endsWith('.sock'))
  const query=['search','resident','project']
  assert.match(await invoke(query,{VIF_AUTO_UPDATE:'0'}),/resident query/)
  const before=sockets()
  assert.equal(before.length,1)
  await wait(100)
  assert.deepEqual(requests,[],'resident command must honor caller opt-out')
  assert.match(await invoke(query),/resident query/)
  assert.deepEqual(sockets(),before)
  unblock()
  assert.equal((await finished('updated')).proxy_restart,'deferred_active')
  assert.equal(busy(),1)
  assert.deepEqual(requests,['/manifest.json','/'+packageName(next)+'.tar.gz'])
  await eventually(()=>!sockets().length,'old daemon socket did not retire')
  await finishStream()
  for (const [i,name] of pair.entries()) {
    assert.notEqual(statSync(join(bin,name)).ino,previous[i][0])
    assert.equal(sha(readFileSync(join(bin,name))),sha(readFileSync(join(dir,name))))
  }
  for (const [path,before] of preferences) {
    assert.deepEqual(readFileSync(path),before)
    assert.equal(statSync(path).mode & 0o777,0o600)
  }
})

test('background checksum rejection is silent and leaves the original pair intact',async t=>{
  const {release,requests,trigger,finished,previous,bin,invoke,status}=await background(t)
  release.asset={sha256:'0'.repeat(64)}
  const baseline=await trigger()
  assert.equal(await trigger({VIF_AUTO_UPDATE:'1'}),baseline)
  await finished('verification_failed')
  assert.equal((await status()).latest_version,next)
  const doctor=JSON.parse(await invoke(['doctor','--json']))
  assert.match(doctor.checks.find(c=>c.name==='auto_update').detail,new RegExp(next.replaceAll('.','\\.')))
  assert.deepEqual(requests,['/manifest.json','/'+packageName(next)+'.tar.gz'])
  assert.deepEqual(readdirSync(bin).sort(),pair)
  for (const [i,name] of pair.entries()) {
    const path=join(bin,name)
    assert.equal(statSync(path).ino,previous[i][0])
    assert.equal(sha(readFileSync(path)),previous[i][2])
  }
})

test('unreachable auto-update server does not change the CLI result',async t=>{
  const {env,trigger,finished,status}=await background(t)
  const normal=await trigger()
  const server=createServer()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  env.VIF_UPDATE_URL='http://127.0.0.1:'+server.address().port+'/manifest.json'
  await new Promise(resolve=>server.close(resolve))
  assert.equal(await trigger({VIF_AUTO_UPDATE:'1'}),normal)
  await finished('check_failed')
  assert.equal((await status()).last_result,'check_failed')
})

test('update adds no network or C++ dependency to the macOS launcher',
  {skip:!mac || process.env.VIF_TEST_SANITIZED==='1'},()=>{
    const lines=execFileSync('/usr/bin/otool',['-L',binary],{encoding:'utf8'}).trim().split('\n')
    assert.deepEqual(lines.slice(1).map(line=>line.trim().split(' ')[0]),['/usr/lib/libSystem.B.dylib'])
  })

test('debug watch shows a failed update heartbeat separately from installation success',async t=>{
  const f=await reporting(t)
  f.release.bytes=gzipSync(stage(f.home).tar())
  const output=await withWatch(f.env,async ({until})=>{
    assert.equal((await f.update()).updated,true)
    await f.verify('manual')
    await until(/update heartbeat failed HTTP 503/i)
  })
  assert.doesNotMatch(output,/heartbeat accepted/i)
  assert.equal(f.events.length,1)
  assert.equal(existsSync(f.checkpoint),false)
})
