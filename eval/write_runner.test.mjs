import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {runArm} from './live_runner.mjs'
import {withClones} from './write_clone.mjs'

// Local stand-in for the protocol. No model, credentials, network or build.
async function mock() {
  const {default:assert}=await import('node:assert/strict')
  const {createInterface}=await import('node:readline')
  const {appendFileSync,existsSync,readFileSync,writeFileSync}=await import('node:fs')
  const {HOME,CODEX_HOME,PATH}=process.env
  assert.equal(process.cwd(),HOME)
  assert.equal(CODEX_HOME,HOME+'/config')
  assert.deepEqual(process.argv.slice(2),['app-server','--stdio','--strict-config'])
  const cfg=readFileSync(CODEX_HOME+'/config.toml','utf8')
  assert.ok(cfg.includes(JSON.stringify(process.argv[1])+'="read"'))
  assert.doesNotMatch(cfg,/mcp_servers|--allow-exec|enabled=true/)
  for (const flag of ['inherit="none"','hooks=false','allow_login_shell=false','web_search="disabled"',
    'multi_agent=false','browser_use=false','computer_use=false','image_generation=false','apps=false',
    'plugins=false','project_doc_max_bytes=0','trust_level="untrusted"','request_permissions_tool=false','code_mode_host=true',
    'VIF_FIXTURE_PORT="0"','[permissions.fixture.network]\nenabled=false',JSON.stringify(HOME)+'="deny"'])
    assert.ok(cfg.includes(flag))
  const temp=JSON.parse(cfg.match(/^TMPDIR=(.*)$/m)[1])
  assert.ok(cfg.includes('HOME='+JSON.stringify(temp)))
  const bin=PATH.split(':')[0], vif=existsSync(bin+'/vif')
  assert.equal(existsSync(bin+'/vif-run-check'),vif)
  if (!vif) assert.ok(PATH.split(':').every(p=>!existsSync(p+'/vif')))
  const trace=data=>appendFileSync(process.argv[1]+'.trace',JSON.stringify(data)+'\n')
  trace({HOME,temp,bin})
  const send=event=>console.log(JSON.stringify(event))
  let cwd,model
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line)
    const reply=result=>send({id,result})
    if (method==='initialize') reply({})
    if (method==='thread/start') {
      cwd=params.cwd
      model=params.model
      const [root]=params.runtimeWorkspaceRoots
      assert.ok(temp.startsWith(root+'/.vif-scratch-'))
      assert.ok(cwd===root || cwd.startsWith(root+'/'))
      assert.deepEqual(cfg.split('\n').filter(s=>s.endsWith('="write"')),[JSON.stringify(root)+'="write"'])
      for (const name of ['.git','.codex','.agents']) assert.ok(cfg.includes(JSON.stringify(root+'/'+name)+'="deny"'))
      assert.equal(params.permissions,'fixture')
      assert.equal(params.approvalPolicy,'never')
      assert.equal(params.ephemeral,true)
      assert.deepEqual(params.dynamicTools,[])
      assert.deepEqual(params.selectedCapabilityRoots,[])
      assert.match(params.developerInstructions,/apply_patch/)
      assert.equal(params.developerInstructions.includes('vif pack'),vif)
      assert.equal(params.developerInstructions.includes('vif check --'),vif)
      const sandbox={type:'workspaceWrite',writableRoots:cwd===root?[]:[root],networkAccess:false,
        excludeTmpdirEnvVar:true,excludeSlashTmp:true}
      const result={cwd,model,modelProvider:'openai',reasoningEffort:'low',approvalPolicy:'never',sandbox,
        thread:{id:'local',model,modelProvider:'openai',cwd,ephemeral:true},activePermissionProfile:{id:'fixture',extends:null},
        runtimeWorkspaceRoots:[root],instructionSources:[]}
      if (model==='outside') sandbox.writableRoots.push('/outside')
      if (model==='workspace') result.runtimeWorkspaceRoots.push('/outside')
      if (model==='cwd') result.thread.cwd='/outside'
      if (model==='shared') result.thread.ephemeral=false
      if (model==='network') sandbox.networkAccess=true
      if (model==='temp') sandbox.excludeTmpdirEnvVar=false
      if (model==='tmp') delete sandbox.excludeSlashTmp
      if (model==='readonly') sandbox.type='readOnly'
      if (model==='approval') result.approvalPolicy='on-request'
      if (model==='profile') result.activePermissionProfile.extends=':workspace'
      if (model==='instructions') result.instructionSources.push('/outside')
      if (model==='early') send({id:1000,result:{data:[]}})
      reply(result)
    }
    if (method==='mcpServerStatus/list')
      reply({data:model==='external'?[{name:'vif'}]:[],nextCursor:model==='cursor'?'next':null})
    if (method!=='turn/start') continue
    trace({submitted:true})
    if (model==='wait') continue
    const item=item=>send({method:'item/completed',params:{item}})
    if (model==='edit') {
      writeFileSync(cwd+'/updated.txt','updated')
      item({type:'fileChange',status:'completed',changes:[{path:'private.txt',diff:'private contents'}]})
      item({type:'fileChange',status:'failed'})
    } else {
      item({type:'commandExecution',command:(vif?'vif check -- ':'')+'make test',exitCode:0,aggregatedOutput:'private'})
    }
    send({method:'thread/tokenUsage/updated',params:{tokenUsage:{total:{
      inputTokens:40,cachedInputTokens:10,outputTokens:10,totalTokens:50
    }}}})
    send({method:'turn/completed',params:{turn:{status:'completed'}}})
  }
}

function setup(t) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'vif-write-test-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd=join(home,'project'),codex=join(home,'codex'),auth=join(home,'auth.json'),binary=join(home,'vif')
  mkdirSync(cwd)
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'Makefile'),'')
  writeFileSync(auth,'{}')
  writeFileSync(binary,'mock')
  writeFileSync(codex,'#!/usr/bin/env node\n('+mock.toString()+')()\n',{mode:0o700})
  return {cwd,codex,auth,binary,prompt:'test',model:'edit',effort:'low',arm:'baseline',timeout:4}
}
const target=({root,cwd})=>({writeRoot:root,cwd})
const trace=opts=>readFileSync(opts.codex+'.trace','utf8').trim().split('\n').map(line=>JSON.parse(line))

test('only a registered active clone with its own canonical cwd can request writes',async t=>{
  const opts=setup(t)
  for (const writeRoot of [null,'',opts.cwd,tmpdir()])
    assert.equal((await runArm({...opts,writeRoot})).status,'unsafe_cwd')
  let expired
  const {value}=await withClones(opts.cwd,async ({base,vif})=>{
    expired=base.root
    const statuses=[]
    for (const cwd of [opts.cwd,vif.cwd,base.cwd+'/../vif']) {
      statuses.push((await runArm({...opts,writeRoot:base.root,cwd})).status)
    }
    return statuses
  })
  assert.deepEqual(value,['unsafe_cwd','unsafe_cwd','unsafe_cwd'])
  assert.equal((await runArm({...opts,writeRoot:expired,cwd:expired})).status,'unsafe_cwd')
  assert.ok(!existsSync(opts.codex+'.trace'))
})

test('edits and builds need no read calls, private helper only on the CLI arm, clone contents isolated',async t=>{
  const opts=setup(t)
  const launcher=opts.codex+'-launcher'
  symlinkSync(opts.codex,launcher)
  const edits=await withClones(join(opts.cwd,'src'),async ({base,vif})=>[
    await runArm({...opts,...target(base),codex:launcher}),
    await runArm({...opts,...target(vif),arm:'vif',transport:'mcp'})
  ])
  assert.equal(edits.diff_match,true)
  assert.equal(edits.base,1)
  assert.equal(edits.vif,1)
  assert.ok(!existsSync(join(opts.cwd,'src/updated.txt')))
  for (const row of edits.value) {
    assert.equal(row.status,'completed')
    assert.equal(row.shell_calls,0)
    assert.equal(row.vif_calls,0)
    assert.equal(row.edits,1)
    assert.deepEqual(row.calls.map(c=>[c.op,c.ok]),[['file_change',true],['file_change',false]])
    assert.doesNotMatch(JSON.stringify(row),/private|vif-pair-/)
  }
  const {value:[stock,vif]}=await withClones(opts.cwd,async ({base,vif})=>[
    await runArm({...opts,...target(base),model:'build'}),
    await runArm({...opts,...target(vif),arm:'vif',model:'build'})
  ])
  assert.equal(stock.status,'completed')
  assert.equal(stock.shell_calls,1)
  assert.equal(vif.status,'completed')
  assert.equal(vif.vif_calls,1)
  assert.equal(vif.calls[0].op,'check')
  for (const row of trace(opts).filter(r=>r.temp))
    for (const path of [row.temp,row.HOME,row.bin]) assert.ok(!existsSync(path))
})

test('reject broader, incomplete or unverified policies and any host MCP before sending a prompt',async t=>{
  const opts=setup(t)
  const {value}=await withClones(opts.cwd,async ({base})=>{
    const statuses={}
    for (const model of ['outside','workspace','cwd','shared','network','temp','tmp','readonly','approval',
      'profile','instructions','external','cursor','early'])
      statuses[model]=(await runArm({...opts,...target(base),model})).status
    return statuses
  })
  for (const [model,status] of Object.entries(value)) assert.equal(status,model==='early'?'rpc_failed':'sandbox_mismatch',model)
  assert.ok(trace(opts).every(entry=>!entry.submitted))
})

test('abort and timeout reap the app-server and remove both temporary homes',async t=>{
  const opts=setup(t)
  const stop=new AbortController()
  const {value}=await withClones(opts.cwd,async ({base})=>{
    const args={...opts,...target(base)}
    const cancel=await runArm({...args,signal:stop.signal,onProgress:()=>stop.abort()})
    const timeout=await runArm({...args,model:'wait',timeout:0.25})
    return [cancel.status,timeout.status,trace(opts).some(r=>r.temp && [r.temp,r.HOME,r.bin].some(existsSync))]
  })
  assert.deepEqual(value,['cancelled','timeout',false])
})
