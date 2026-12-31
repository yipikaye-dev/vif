import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {binary,server} from '../tests/mcp.mjs'
import {config,Metrics} from './agent.mjs'
import {fixtureServer,setup} from './fixtures.mjs'
import {hint,plan,workloads,score,resumeSessions} from './transports.mjs'

test('resuming keeps scored sessions intact and restarts an interrupted warm thread',()=>{
  const sessions=plan(2,false,true)
  const trial={suite:'vif-cli-v1',rounds:2,binary_sha256:'same',cli_hint:hint,model:'gpt-6-astra'}
  const rows=sessions.flatMap(({arm,mode,round,batch})=>batch.map((task,i)=>
    ({arm,mode,round,task,position:i+1,status:'completed',llm_turns:2})))
  const previous={...trial,complete:false,runs:rows.slice(0,22)}
  previous.runs[0].pass=false // A scored wrong answer must never trigger a retry.
  previous.runs[21].status='turn_failed'
  const report={...trial}
  const remaining=resumeSessions(report,previous,sessions)
  assert.equal(remaining.length,12)
  assert.equal(remaining[0].mode,'warm')
  assert.equal(remaining[0].batch.length,5)
  assert.deepEqual(report.runs,rows.slice(0,20))
  assert.deepEqual(report.interruptions[0].discarded,rows.slice(20,22))
  assert.throws(()=>resumeSessions({...trial,cli_hint:'different'},previous,sessions),/changed cli_hint/)
  assert.throws(()=>resumeSessions(trial,{...previous,complete:true},sessions),/interrupted report/)
  assert.throws(()=>resumeSessions(trial,{...previous,runs:rows.slice(1,20)},sessions),/trial order/)
})

test('slim MCP discovery keeps the same read boundary and result semantics',async t=>{
  const root=process.cwd()
  const full=server(t,root)
  const slim=server(t,root,undefined,{},['--slim'])
  const tools=(await slim.call('tools/list')).result.tools
  assert.deepEqual(tools.map(x=>x.name),['code_query','web_query'])
  assert.deepEqual(tools,JSON.parse(execFileSync(binary,['schema','--slim'])))
  const original=(await full.call('tools/list')).result.tools
  assert.deepEqual(original,JSON.parse(execFileSync(binary,['schema'])))
  assert(JSON.stringify(tools).length < JSON.stringify(original).length)
  for(const tool of tools) assert(tool.annotations.readOnlyHint)
  const [code,web]=tools.map(t=>t.inputSchema.properties)
  for(const key of ['query','op','paths','where','group_by','top_k','unique_by','max_tokens']) assert(code[key])
  for(const key of ['urls','query','follow_links','requests','selector','path']) assert(web[key])
  const args={op:'locate',paths:['CMakeLists.txt'],query:'VIF_ENABLE_PDF',depth:1}
  const out=await slim.query('code_query',args)
  assert.deepEqual(out,await full.query('code_query',args))
  assert(out.results.some(r=>r.text.includes('VIF_ENABLE_PDF')))
  const denied=await slim.call('tools/call',{name:'run_check',arguments:{argv:['make']}})
  assert.equal(denied.error.code,-32602)
})

test('counterbalanced trials use common tasks and actual HTTP in every arm',()=>{
  const sessions=plan(2,false)
  assert.equal(sessions.length,36)
  assert.equal(sessions.flatMap(s=>s.batch).length,60)
  for(const mode of ['cold','warm']) for(const arm of ['baseline','cli','mcp']){
    const order=round=>sessions.filter(s=>s.mode===mode&&s.arm===arm&&s.round===round).flatMap(s=>s.batch)
    assert.deepEqual(order(1),['pdf','repo','incidents','manual','http'])
    assert.deepEqual(order(2),order(1).reverse())
  }
  const cases=workloads('http://127.0.0.1:23456')
  for(const [name,n] of [['manual',1],['http',8]]){
    const task=cases[name]
    assert.deepEqual(task.files,{})
    assert.equal(Object.keys(task.pages).length,n)
    assert.doesNotMatch(task.question,/networking is disabled|use the curl tool|web_query/)
  }
  assert.deepEqual(Object.keys(cases.pdf.files),['CMakeLists.txt'])
  assert.equal(plan(2,true).length,10)
})

test('CLI-only schedule balances who runs first for each task in cold and warm sessions',()=>{
  const sessions=plan(2,false,true)
  assert.equal(sessions.length,24)
  assert.equal(sessions.flatMap(s=>s.batch).length,40)
  for(const mode of ['cold','warm']) for(const task of ['pdf','repo','incidents','manual','http']){
    const order=round=>sessions.filter(s=>s.round===round && s.mode===mode && s.batch.includes(task))
      .map(s=>s.arm)
    assert.deepEqual(order(1).sort(),['baseline','cli'])
    assert.deepEqual(order(1),order(2).reverse())
  }
  assert.match(hint,/--limit 1/)
  assert.match(hint,/--paths FILE/)
  assert.match(hint,/vif search PATTERN FILE/)
  assert.match(hint,/vif read FILE:start-end/)
  assert.match(hint,/agg DIR --where/)
  assert.match(hint,/--unique-by FIELD/)
  assert.match(hint,/--mode count/)
  assert.match(hint,/--follow 8/)
})

test('one CLI call and one slim MCP call each recover every fixture answer',async t=>{
  const site=await fixtureServer()
  t.after(()=>site.close())
  const cases=workloads(site.base)
  const manual=site.base+'/manual.html', index=site.base+'/index.html'
  const q='Production EU settlement replay deadline escalation'
  const calls={
    pdf:[['locate',cases.pdf.option],{op:'locate',query:cases.pdf.option}],
    repo:[['locate',cases.repo.question],{op:'locate',query:cases.repo.question}],
    incidents:[['agg','logs','--where','env=prod,region=us','--where','event=failed','--where','latency_ms>=0',
      '--group-by','group','--top','5'],
      {op:'aggregate',paths:['logs'],where:{env:'prod',region:'us',event:'failed',latency_ms:'>=0'},group_by:'group',top_k:5}],
    manual:[['web',manual,'--query',q],{urls:[manual],query:q}],
    http:[['web',index,'--follow','8'],{urls:[index],follow_links:{max_pages:8}}]
  }
  for(const [name,task] of Object.entries(cases)){
    const root=mkdtempSync(join(tmpdir(),'vif-single-'))
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    setup(root,task)
    const [argv,args]=calls[name]
    const port=task.fixturePort || '0'
    site.select(task)
    const options={cwd:root,env:{...process.env,VIF_FIXTURE_PORT:port}}
    const {stdout}=await promisify(execFile)(binary,[...argv,'--json'],options)
    if(task.pages) assert.equal(site.coverage().fetched,Object.keys(task.pages).length)
    site.select(task)
    const agent=server(t,root,port,{},['--slim'])
    const output=await agent.query(task.tool,args)
    assert.deepEqual(output,JSON.parse(stdout))
    if(task.pages) assert.equal(site.coverage().fetched,Object.keys(task.pages).length)
    site.select(task)
    const {stdout:compact}=await promisify(execFile)(binary,argv,options)
    if(task.pages) assert.equal(site.coverage().fetched,Object.keys(task.pages).length)
    const expected=name==='pdf'?[task.expected]:Object.values(task.expected).flat(2)
    for(const value of expected)
      assert(compact.includes(String(value)),name+' text missing '+value)
    if(name==='incidents')assert.deepEqual(output.results.map(r=>[r.value,r.count]),task.expected.top)
    else {
      const text=output.results.map(r=>r.text || JSON.stringify(r.data)).join(' ')
      for(const value of expected)
        assert(text.includes(String(value)),name+' missing '+value)
    }
  }
})

test('CLI and baseline profiles attach no MCP server, slim has exactly one',()=>{
  const trial={bin:'/tmp/bin',path:'/tmp/bin:/usr/bin',port:'8080',http:true,slim:true}
  const settings=arm=>config('/usr/bin/codex','/bin/vif','/project',arm,'8080',false,false,
    {comparison:trial,effort:'low',root:'/config',auth:'/user/auth.json'})
  for(const arm of ['cli','baseline'])assert.doesNotMatch(settings(arm),/mcp_servers/)
  const mcp=settings('vif')
  assert.equal(mcp.match(/\[mcp_servers\./g).length,1)
  assert.match(mcp,/--slim/)
  assert.doesNotMatch(mcp,/--allow-exec/)
  assert.match(mcp,/env=\{VIF_FIXTURE_PORT="8080"\}/)
  assert.match(mcp,/domains=\{"127\.0\.0\.1"="allow"\}/)
  trial.http=false
  assert.match(settings('cli'),/\[permissions.fixture.network\]\nenabled=false/)
  assert.match(settings('vif'),/env=\{VIF_FIXTURE_PORT="8080"\}/)
})

test('compact CLI lookups count for code tasks only, with no arguments or results retained',()=>{
  for (const [op,flags] of [['read','--no-headers'],['search','--ignore-case --context=2']]) {
    const stats=new Metrics()
    stats.status='completed'
    stats.answer='answer'
    stats.accept({method:'item/completed',params:{item:{type:'commandExecution',
      command:'/usr/bin/vif '+op+' PRIVATE '+flags,exitCode:0,aggregatedOutput:'PRIVATE'}}})
    assert.equal(stats.calls[0].cli,op)
    assert.deepEqual(stats.calls[0].flags,op==='read'?['no-headers']:['ignore-case','context'])
    assert.doesNotMatch(JSON.stringify(stats.calls),/PRIVATE/)
    const task={tool:'code_query',expected:'answer'}
    assert.equal(score('pdf',task,'cli',stats).pass,true)
    assert.equal(score('pdf',task,'baseline',stats).pass,false)
    assert.equal(score('incidents',{...task,expected:{}},'cli',stats).used_expected_tool,false)
  }
})

test('scoring requires the correct arm plus full coverage and keeps shell arguments private',()=>{
  const stats=new Metrics()
  const task={pages:{},tool:'web_query',expected:{ok:1}}
  stats.status='completed'
  stats.answer='{"ok":1}'
  const measured=fetched=>score('http',task,'cli',stats,{fetched,required:8})
  const command=(cmd,code)=>stats.accept({method:'item/completed',params:{item:{
    type:'commandExecution',command:cmd,exitCode:code,aggregatedOutput:'PRIVATE'
  }}})
  command('/bin/sh -c "curl PRIVATE"',0)
  command('vif web PRIVATE',1)
  assert.equal(measured(8).pass,false)
  command("/bin/sh -c 'vif web PRIVATE --follow 7'",0)
  assert.deepEqual(stats.calls.at(-1).flags,['follow'])
  assert.equal(measured(7).pass,false)
  assert.equal(measured(8).pass,true)
  assert.equal(score('http',task,'baseline',stats,{fetched:8,required:8}).pass,false)
  command('vif agg PRIVATE --where PRIVATE --where=PRIVATE --group-by PRIVATE --top 5 --PRIVATE',0)
  assert.deepEqual(stats.calls.at(-1).flags,['where','where','group-by','top'])
  assert.doesNotMatch(JSON.stringify(stats.calls),/PRIVATE/)
})
