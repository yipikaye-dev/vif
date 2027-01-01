import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'vif-report-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd=join(home,'classifiedProject')
  const log=join(home,'.local/state/vif/usage.jsonl')
  mkdirSync(cwd)
  mkdirSync(join(home,'.local/state/vif'),{recursive:true})
  const env={HOME:home,SHELL:join(cwd,'zsh'),PATH:'/usr/bin:/bin',VIF_NO_DAEMON:'1'}
  const options={cwd,env,encoding:'utf8',timeout:cliTimeout(5000),stdio:['pipe','pipe','pipe']}
  const run=(...args)=>execFileSync(binary,args,options)
  return {env,options,home,log,cwd,run}
}

const event=(fields={})=>({ts_ms:Date.now(),tool:'run',op:'git-diff',elapsed_us:134,
  input_bytes:1037,output_bytes:44,ok:false,cache_hit:false,truncated:false,error_kind:'command',...fields})

test('bugreport defaults to local JSON with fresh standalone doctor and launcher metadata',t=>{
  const {run}=fixture(t)
  const r=JSON.parse(run('bugreport'))
  assert.equal(r.version,run('--version').trim().split(' ')[1])
  assert.equal(r.build_id,run('--build-id').trim())
  assert.equal(r.os,process.platform==='darwin'?'macos':'linux')
  assert.match(r.arch,/^(arm64|x86_64)$/)
  assert.equal(r.shell,'zsh')
  assert.equal(r.days,7)
  assert.equal(r.usage_readable,false)
  assert.equal(r.launcher.bytes,statSync(binary).size)
  assert.deepEqual(r.launcher,r.doctor.checks.find(c=>c.name==='vif'))
  assert.equal(r.launcher.build_id,r.build_id)
  assert.equal(r.doctor.status,'PASS')
  assert.deepEqual(r.recent_errors,[])
  assert.deepEqual(r.stats,JSON.parse(run('stats','--json','--days','7','--by-cmd','--recalls','--secrets')))
  assert.match(run('bugreport','--help'),/--out PATH/)
})

test('bugreport rejects free text from environment, logs, hooks, models, blob names and local health',async t=>{
  const {home,env,log,cwd,options}=fixture(t)
  const key=['sk','dummyCredential'.repeat(3)].join('-')
  const secret=[cwd,'private.ts','PROMPT_CANARY','OUTPUT_CANARY',key,'ARG_CANARY',
    'https://invalid.example/private?q=QUERY_CANARY'].join(' ')
  env.SHELL=join(cwd,'customShell')
  env.VIF_TELEMETRY_ID='private-label'
  env.VIF_BLOB_DIR=join(cwd,'raw-blobs')
  mkdirSync(env.VIF_BLOB_DIR,{mode:0o700})
  writeFileSync(join(env.VIF_BLOB_DIR,'classifiedFile.txt'),secret,{mode:0o600})
  mkdirSync(join(cwd,'.codex'))
  writeFileSync(join(cwd,'AGENTS.md'),secret)
  writeFileSync(join(cwd,'.codex/hooks.json'),JSON.stringify({hooks:{PreToolUse:[{
    matcher:'Bash',hooks:[{type:'command',command:secret}]}]}}))
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/_vif/health')
    assert.equal(req.headers.authorization,undefined)
    const body=JSON.stringify({service:'vif-proxy',version:secret,requests:3,build_id:key,
      output_shaper:secret,secret,tool:secret,active_streams:1,mask_secrets:[secret],
      output_holdout:{payload:secret},uptime_s:[{nested:secret}],stabilize_tools:true})
    res.writeHead(200,{'Content-Length':Buffer.byteLength(body)})
    res.end(body)
  })
  server.listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await once(server,'listening')
  env.VIF_PROXY_URL='http://127.0.0.1:'+server.address().port
  env.VIF_LOG=join(cwd,'private-log.jsonl')
  writeFileSync(log,JSON.stringify(event({exit_code:27})),{mode:0o600})
  writeFileSync(env.VIF_LOG,[event({tool:secret,op:secret,error_kind:secret,exit_code:secret,cmd:secret}),
    event({tool:'proxy',error_kind:'upstream_4xx',http_status:429,replaced:0,cache_hits:0,op:secret,
      argv:[secret],error:secret,masked_secrets:{[key]:4,OPENAI:2},prefix_drift:secret,source:secret,
      recalled_blobs:1,recalled_bytes:12,curl_code:56,raw_sha256:'deadbeef',auth:'Bearer '+key}),
    event({tool:'run',op:secret,error_kind:'command',exit_code:8,secret})].map(j=>JSON.stringify(j)).join('\n'),
    {mode:0o600})
  const {stdout,stderr}=await promisify(execFile)(binary,['bugreport','--json'],options)
  assert.equal(stderr,'')
  for (const x of [home,key,'customShell','classified','_CANARY','.ts','invalid.example','deadbeef',
    'private-label','raw-blobs','private-log','127.0.0.1','/.codex','/Users','/home']) assert(!stdout.includes(x))
  const r=JSON.parse(stdout)
  assert.equal(r.shell,'other')
  assert.deepEqual(r.doctor.checks.find(c=>c.name==='proxy').health,
    {ok:true,active_streams:1,requests:3,stabilize_tools:true})
  assert.equal(r.stats.proxy.recalled_blobs,1)
  assert.deepEqual(r.stats.proxy.masked_secrets,{OPENAI:2})
  assert.equal(r.stats.by_cmd['run:unknown'].calls,1)
  assert.equal(r.recent_errors.length,3)
  assert.equal(r.recent_errors.find(e=>e.tool==='proxy').http_status,429)
  assert.equal(r.recent_errors.find(e=>e.tool==='unknown').error_class,'unknown')
  assert.equal(r.recent_errors.find(e=>e.tool==='run').exit_code,8)
})

test('bugreport follows the UTC stats window and keeps only the 50 newest errors in timestamp order',t=>{
  const {run,log}=fixture(t)
  const yesterday=(Math.floor(Date.now()/86_400_000)-0.5)*86_400_000
  const data=Array.from({length:60},(_,i)=>event({ts_ms:yesterday-i,exit_code:i+1}))
  data.push(event({ts_ms:yesterday-5*86_400_000}),event({ok:true,ts_ms:yesterday+2,error_kind:null}),
    event({ok:true,ts_ms:yesterday+1,error_kind:null,exit_code:42}))
  writeFileSync(log,'not json\n'+('x'.repeat(5000))+'\n'+data.map(j=>JSON.stringify(j)).join('\n'),{mode:0o600})
  const r=JSON.parse(run('bugreport','--days','3','--json'))
  assert.equal(r.recent_errors.length,50)
  assert.equal(r.recent_errors[0].exit_code,42)
  assert.equal(r.recent_errors[49].exit_code,49)
  assert.equal(r.stats.cli.calls,62)
  assert.deepEqual(r.stats,JSON.parse(run('stats','--json','--days','3','--by-cmd','--recalls','--secrets')))
  assert.equal(JSON.parse(run('bugreport','--days','1')).stats.cli.calls,0)
})

test('bugreport creates a private file exclusively and never echoes a failed destination',t=>{
  const {run,cwd,log}=fixture(t)
  const out=join(cwd,'private-destination.json')
  assert.equal(run('bugreport','--out',out),'')
  assert.equal(statSync(out).mode&0o777,0o600)
  const before=readFileSync(out,'utf8')
  assert.equal(JSON.parse(before).days,7)
  symlinkSync(out,log)
  assert.equal(JSON.parse(run('bugreport','--json')).usage_readable,false)
  for(const args of [['--out',out],['--out',log],['--days','0'],['--days','-7'],['--days','2x'],['--out'],['--unknown']]) {
    assert.throws(()=>run('bugreport',...args),err=>{
      assert.notEqual(err.status,0)
      assert(!err.stdout)
      assert(!err.stderr.includes(cwd))
      return true
    })
  }
  assert.equal(readFileSync(out,'utf8'),before)
  const json=join(cwd,'report2.json')
  assert.equal(run('bugreport','--out',json,'--json'),readFileSync(json,'utf8'))
})

test('bugreport retains an actual failing check exit code and discards the arguments and diagnostic text',t=>{
  const {env,run,log}=fixture(t)
  env.VIF_LOG=log
  assert.throws(()=>run('check','--','/bin/sh','-c','echo CHECK_PRIVATE_DIAGNOSTIC >&2; exit 31'),e=>e.status===31)
  const out=run('bugreport','--json')
  assert.doesNotMatch(out,/CHECK_PRIVATE_DIAGNOSTIC|\/bin\/sh|exit 31/)
  const r=JSON.parse(out)
  assert.equal(r.stats.by_cmd['run_check:check'].errors,1)
  assert.equal(r.recent_errors[0].exit_code,31)
})

test('bugreport projects nested and ill-typed data without running hooks or changing local configuration',t=>{
  const {home,cwd,run,env,log}=fixture(t)
  const payload={note:'PRIVATE_HISTORY',cmd:['touch','NOT_EXECUTED']}
  const rows=[[],null,payload,[payload],
    event({op:payload,tool:[payload],exit_code:[payload],error_class:payload,error_kind:[payload]}),
    event({tool:'proxy',op:payload,cache_hits:0,replaced:0,http_status:payload,error_kind:payload,
      curl_code:[payload],input_tokens:12,input_tokens_details:{cached_tokens:payload},cost:payload,
      output_tokens:[payload],output_shaper_mode:payload,masked_secrets:{OPENAI:payload},recalled_bytes:payload,
      prefix_drift:payload,headers:[payload],cache_read_input_tokens:payload}),
    event({ts_ms:payload}),event({elapsed_us:[payload],input_bytes:payload,error_kind:payload})]
  const hooks=join(cwd,'.codex/hooks.json')
  const config=join(home,'.codex/config.toml')
  const project=join(cwd,'AGENTS.md')
  const blob=join(home,'.cache/vif/blobs/1234567890abcdef.txt')
  const logs=rows.map(row=>JSON.stringify(row)).join('\n')
  const files=[[hooks,JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'command',command:'touch NOT_EXECUTED'}]}]}})],
    [config,'[model_providers.test]\nbase_url="https://invalid.example/?q=PRIVATE_HISTORY"\n'],
    [project,'PRIVATE_HISTORY'],[blob,'PRIVATE_HISTORY'],[log,logs]]
  mkdirSync(join(cwd,'.codex'))
  mkdirSync(join(home,'.codex'))
  mkdirSync(join(home,'.cache/vif/blobs'),{recursive:true,mode:0o700})
  for (const [path,contents] of files) writeFileSync(path,contents,{mode:0o600})
  env.VIF_DAEMON_DIR=join(home,'absent_socket')
  delete env.VIF_NO_DAEMON
  const output=run('bugreport','--json')
  assert.doesNotMatch(output,/PRIVATE_HISTORY|NOT_EXECUTED|invalid\.example|classifiedProject|1234567890abcdef/)
  const report=JSON.parse(output)
  assert.equal(report.recent_errors.length,3)
  assert.deepEqual(report.recent_errors.map(e=>e.error_class),['unknown','unknown','unknown'])
  assert.equal(report.stats.proxy.cached_tokens,null)
  assert.equal(report.stats.proxy.cost,null)
  assert.deepEqual(report.stats.proxy.masked_secrets,{})
  assert(!existsSync(join(cwd,'NOT_EXECUTED')))
  assert(!existsSync(env.VIF_DAEMON_DIR))
  for (const [path,contents] of files) assert.equal(readFileSync(path,'utf8'),contents)
})
