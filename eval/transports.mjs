// Real, billed Codex comparisons require --run or --profile. No personal
// workspace, MCP configuration or session history enters a measured thread.
import {stageCLI} from './cli_pair.mjs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync} from 'node:fs'
import {homedir, platform, arch, tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {cliHint as hint, config, runSession} from './agent.mjs'
import {correct, fixtureServer, pdfFixture, setup, tasks} from './fixtures.mjs'

const self = fileURLToPath(import.meta.url)
const sha = data => createHash('sha256').update(data).digest('hex')
export {hint}
const instructions = 'Read-only. Use only the supplied fixture. No edits, outside sources or delegation. Use vif for retrieval if available, otherwise use the shell (curl for HTTP).'

export function workloads(base, cliOnly=false) {
  const {repo,incidents,manual,http} = tasks(base,'full')
  const pdf = pdfFixture(undefined, cliOnly)
  pdf.question += ' Read the file. Return only the value.'
  // Every HTTP arm must obtain every page from the same loopback endpoint.
  manual.pages = manual.files
  manual.files = {}
  manual.question = manual.question.split(' For shell access')[0]
  http.question = http.question.replace(/ Use web_query .*?disabled\./,'')
  return {pdf,repo,incidents,manual,http}
}

export function plan(rounds, profile, cliOnly=false) {
  const sessions = []
  const arms = cliOnly ? ['baseline','cli'] : ['baseline','cli','mcp']
  const names = ['pdf','repo','incidents','manual','http']
  for (let i=0; i<rounds; i++) {
    const round = i+1
    if (profile) {
      const order = ['baseline','stub','original','mcp','cli']
      for (const arm of i%2 ? order.reverse() : order)
        sessions.push({round,mode:'prefix',arm,batch:['prefix']})
      continue
    }
    const jobs = i%2 ? [...names].reverse() : names
    for (const mode of i%2 ? ['warm','cold'] : ['cold','warm']) {
      const batches = mode === 'cold' ? jobs.map(n=>[n]) : [jobs]
      for (const [j,batch] of batches.entries()) {
        const pivot = j%arms.length
        const order = arms.slice(pivot).concat(arms.slice(0,pivot))
        for (const arm of i%2 ? order.reverse() : order) sessions.push({round,mode,arm,batch})
      }
    }
  }
  return sessions
}

// Same two tool names and read annotations, empty signatures. This server
// has no data access and is used only for the no-tool prefix calibration.
async function stub() {
  const version=readFileSync(new URL('../CMakeLists.txt',import.meta.url),'utf8').match(/^project\(vif VERSION ([\d.]+)/m)[1]
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params} = JSON.parse(line)
    if (id == null) continue
    const result = method==='initialize' ? {protocolVersion:params.protocolVersion,
      capabilities:{tools:{}},serverInfo:{name:'vif',version}} :
      method==='tools/list' ? {tools:['code_query','web_query'].map(name=>({name,
        inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true,openWorldHint:name==='web_query'}}))} : {}
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  }
}

export function score(name, task, arm, stats, http) {
  const exact = name==='prefix' || name==='pdf' ? stats.answer.trim()===task.expected : correct(stats.answer,task)
  const wanted = name==='incidents' ? ['agg'] : task.pages ? ['web'] : ['locate','read','search']
  const used = name==='prefix' ? !stats.calls.length :
    arm==='mcp' ? stats[task.tool]>0 :
    arm==='cli' ? stats.calls.some(c=>c.ok && c.cli && (wanted.includes(c.cli) || c.cli===task.tool)) :
    !stats.calls.some(c=>c.cli) && (task.pages ? stats.calls.some(c=>c.ok && c.curl) : stats.shell>0)
  return {exact,used_expected_tool:used,pass:stats.status==='completed' && exact && used &&
    (!http || http.fetched===http.required)}
}

// Only whole sessions can be reused. Replaying the tail of a warm thread
// would silently turn its next task into a cold start.
export function resumeSessions(report, previous, sessions) {
  assert(previous.complete === false && Array.isArray(previous.runs), 'Expected an interrupted report')
  for (const key of ['suite','model','rounds','effort','codex','platform','binary_sha256','cli_hint','cmake_sha256'])
    assert.equal(previous[key], report[key], 'Cannot resume with changed '+key)
  let cursor=0, done=0
  for (const {arm,mode,round,batch} of sessions) {
    const rows=previous.runs.slice(cursor,cursor+batch.length)
    for (const [i,r] of rows.entries())
      assert(r.round===round && r.mode===mode && r.arm===arm && r.task===batch[i] && r.position===i+1,
        'Unexpected trial order')
    if (rows.length!==batch.length || rows.some(r=>r.status!=='completed'||!r.llm_turns)) {
      assert(cursor+rows.length===previous.runs.length,'Unexpected trials after interruption')
      break
    }
    cursor+=rows.length
    done++
  }
  assert(done < sessions.length, 'All sessions already complete')
  report.runs=previous.runs.slice(0,cursor)
  report.interruptions=[...(previous.interruptions||[]),{started:previous.started,
    completed_sessions:done,discarded:previous.runs.slice(cursor)}]
  return sessions.slice(done)
}

async function main() {
  const {values:f}=parseArgs({options:{
    run:{type:'boolean'},profile:{type:'boolean'},'cli-only':{type:'boolean'},out:{type:'string'},binary:{type:'string'},resume:{type:'string'},
    original:{type:'string'},model:{type:'string',default:'gpt-6-astra'},rounds:{type:'string',default:'2'}
  }})
  assert(f.run!==f.profile && f.out, 'Specify --run or --profile and a new --out FILE')
  const rounds=Number(f.rounds)
  assert(Number.isInteger(rounds) && rounds>=1 && rounds<=10)
  const cliOnly=f['cli-only']
  if(f.resume) assert(cliOnly, '--resume requires --cli-only and a new output file')
  if(cliOnly) assert(f.run && /^[\w.-]+$/.test(f.model),'--cli-only requires --run and a model name')
  const binary=realpathSync(f.binary || 'build/vif')
  const original=f.profile ? realpathSync(f.original || binary) : null
  const codex=realpathSync(execFileSync('which',['codex'],{encoding:'utf8'}).trim())
  const auth=realpathSync(join(process.env.CODEX_HOME || join(homedir(),'.codex'),'auth.json'))
  const report={suite:f.profile?'vif-prefix-v1':cliOnly?'vif-cli-v1':'vif-transports-v1',model:f.model,rounds,effort:'low',
    codex:execFileSync(codex,['--version'],{encoding:'utf8'}).trim(),platform:platform()+'-'+arch(),
    started:new Date().toISOString(),binary_sha256:sha(readFileSync(binary)),
    original_sha256:original?sha(readFileSync(original)):undefined,cli_hint:hint,complete:false,runs:[]}
  const save=(flag='w')=>writeFileSync(f.out,JSON.stringify(report,null,2)+'\n',{flag})
  const server=await fixtureServer()
  try {
    const fixtures=workloads(server.base,cliOnly)
    fixtures.prefix={question:'Reply only OK. Do not use tools.',expected:'OK',files:{}}
    report.cmake_sha256=sha(fixtures.pdf.files['CMakeLists.txt'])
    const sessions=plan(rounds,f.profile,cliOnly)
    const remaining=f.resume ? resumeSessions(report,JSON.parse(readFileSync(f.resume,'utf8')),sessions) : sessions
    mkdirSync(dirname(resolve(f.out)),{recursive:true})
    save('wx')
    for(const {arm,mode,round,batch} of remaining){
      const root=realpathSync(mkdtempSync(join(tmpdir(),'vif-trial-')))
      const work=join(root,'work'), home=join(root,'config'), bin=join(root,'bin')
      try {
        for(const path of [work,home,bin]) mkdirSync(path,{mode:0o700})
        copyFileSync(auth,join(home,'auth.json'))
        const jobs=batch.map(name=>({name,task:fixtures[name]}))
        const http=jobs.some(j=>j.task.pages)
        const port=http?new URL(server.base).port:'0'
        const comparison={bin,http,port,path:[bin,dirname(process.execPath),'/usr/bin','/bin','/opt/homebrew/bin','/usr/local/bin'].join(':'),
          slim:arm==='mcp',stub:arm==='stub'?self:null,instructions:instructions+(arm==='cli'?hint:'')}
        if(arm==='cli')stageCLI(binary,bin)
        const live=['mcp','stub','original'].includes(arm)?'vif':arm
        writeFileSync(join(home,'config.toml'),config(codex,arm==='original'?original:binary,work,live,port,false,false,
          {effort:report.effort,root:home,auth,comparison}),{mode:0o600})
        function prepare({name,task}) {
          for(const item of readdirSync(work)) rmSync(join(work,item),{recursive:true,force:true})
          server.select(task)
          setup(work,task)
          return task.question+(['pdf','prefix'].includes(name)?'':' Return only the JSON object. No prose or Markdown.')
        }
        function record({name,task},index,stats,ms){
          const http=task.pages?server.coverage():undefined
          const row={round,mode,arm,position:index+1,task:name,...stats.usage(ms),
            response_tokens:stats.responses,tool_calls:stats.calls,http,...score(name,task,arm,stats,http)}
          report.runs.push(row)
          save()
          console.log(report.runs.length,mode,round,arm,name,row.status,row.wall_ms,row.llm_turns,row.input_tokens,row.pass)
          if(!row.llm_turns || row.status!=='completed')throw Error('No completed usage. Inspect the partial report.')
        }
        await runSession({codex,model:f.model,jobs,work,root,timeout:120,prepare,record,live,comparison})
      }finally{rmSync(root,{recursive:true,force:true})}
    }
    report.complete=true
    save()
  }finally{server.close()}
}
if(process.argv[1]===self){
  if(process.argv[2]==='--stub')await stub()
  else await main()
}
