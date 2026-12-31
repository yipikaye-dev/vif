// Explicitly paid trials. Fresh, short-lived Codex homes prevent ordinary
// sessions, hooks, the dashboard watcher and the daily proxy from participating.
import {stageCLI} from './cli_pair.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { config, runSession } from './agent.mjs'
import { fixtureServer, setup } from './fixtures.mjs'
import { proxyStats, settings, startProxy } from './proxy_live.mjs'
import { answerChecks, outputSchemas, v04Tasks } from './v04_tasks.mjs'

const upstream='https://openrouter.ai/api/v1'
const model=process.env.VIF_EVAL_MODEL, effort='low'
const hint=' Prefer vif pack "goal" for definitions, callers and tests, vif search PATTERN FILE or vif read FILE:start-end, vif check -- COMMAND for tests, vif agg DIR --where k=v,status=500..599 --group-by FIELD --top K [--unique-by FIELD] for logs, and vif web URL --follow 8 --query "goal" for docs.'
const limits={adaptive:true,max_bytes:3072}

export function schedule(tasks) {
  const arms=['standard','cli','proxy']
  return [1,2].flatMap(round=>tasks.flatMap((task,i)=>{
    const first=i%arms.length
    const order=arms.slice(first).concat(arms.slice(0,first))
    return (round===1?order:order.reverse()).map(arm=>({round,task,arm}))
  }))
}

export function plan(arm,task,server,bin) {
  const cli=arm!=='standard'
  const path=[...(cli?[bin]:[]),dirname(process.execPath),'/usr/bin','/bin','/opt/homebrew/bin']
  if (!cli && path.some(p=>existsSync(join(p,'vif')))) throw Error('Stock PATH contains vif')
  const http=!!task.pages
  const policy=http?'Use only the supplied local HTTP server and shell tools. No edits.':
    task.write?'Use apply_patch for the requested fixes only. No network.':'Inspect the supplied files only. No edits or network.'
  return {provider:'openrouter',...(cli?{bin}:{}),path:path.join(':'),http,
    ...(http?{port:new URL(server.base).port}:{}),
    instructions:'Stay in this fixture. No installing software or accessing other workspaces. '+policy+(cli?hint:'')}
}

export function proxyUsage(rows, turns=0) {
  const priced=rows.filter(r=>Number.isFinite(r.cost) && r.cost>=0)
  const cost=priced.reduce((n,r)=>n+r.cost,0)
  return {cost:priced.length && priced.length===rows.length && rows.length>=turns?cost:null,
    proxy:{...proxyStats(rows),priced_requests:priced.length,reported_cost:priced.length?cost:null}}
}

async function run(ctx,entry,task,server) {
  const {binary,codex,auth,catalog,signal}=ctx
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'vif-v04-'))
  const work=join(dir,'work'),root=join(dir,'home'),bin=join(dir,'bin'),temp=join(work,'.tmp')
  const log=join(dir,'usage.jsonl')
  const arm=entry.arm==='standard'?'baseline':'cli'
  let proxy, result
  try {
    for (const p of [work,root,join(root,'config'),bin]) mkdirSync(p,{mode:0o700})
    if (arm==='cli') stageCLI(binary,bin)
    if (entry.arm==='proxy') proxy=await startProxy(binary,dir,log,limits)
    const comparison=plan(entry.arm,task,server,bin)
    const evidence=task.observe?.()
    comparison.observeItem=item=>evidence?.accept(item)
    if (task.write) {
      mkdirSync(temp,{mode:0o700})
      Object.assign(comparison,{writeRoot:work,temp,active:()=>realpathSync(work)===work})
    }
    const common=config(codex,binary,work,arm,null,false,entry.task==='debug',{effort,root,auth,comparison})
    const [provider,models,...section]=settings(proxy?.base??upstream,auth,catalog)
    writeFileSync(join(root,'config','config.toml'),[provider,models,common,...section,''].join('\n'),{mode:0o600})
    server.select(task)
    setup(work,task)
    await runSession({codex,model,effort,work,root,live:arm,signal,comparison,timeout:150,
      jobs:[task],prepare:()=>task.prompt,record(_,__,stats,elapsed) {
        const http=task.pages?server.coverage():undefined
        const tools={}
        for (const c of stats.calls) {
          const name=c.cli?'vif '+c.cli:c.curl?'curl':'shell'
          tools[name]=(tools[name]??0)+1
        }
        const pass=stats.status==='completed' && !!stats.calls.length &&
          (!http || http.fetched===http.required) && task.verify(stats,work,evidence)
        result={...entry,output_schema:task.outputSchema?entry.task:null,
          ...stats.usage(elapsed),pass,score:pass?'1/1':'0/1',tools,http,
          answer_checks:answerChecks(stats.answer,task.expected),
          checks:evidence?.flags,shell_calls:stats.calls.length,
          shell_bytes:stats.calls.reduce((n,c)=>n+(c.bytes??0),0),responses:stats.responses}
      }})
    if (proxy) {
      // Codex can finish before the last SSE stream has closed. Give the
      // final metadata append a bounded grace period outside the timed run.
      for (let i=0;i<40 && result.llm_turns;i++) {
        if (existsSync(log) && readFileSync(log,'utf8').split('\n').length>result.llm_turns) break
        await sleep(25)
      }
      await proxy.stop()
      proxy=null
      const rows=existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[]
      Object.assign(result,proxyUsage(rows,result.llm_turns))
    }
    return result
  } finally {
    if (proxy) await proxy.stop()
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  }
}

// Independent diagnostic with an echo server. Codex can frame or truncate
// tool output differently, so these observations stay out of the trial log.
export async function probeDebug() {
  const {mockProxy,response}=await import('./proxy_fixture.mjs')
  const proxy=await mockProxy()
  try {
    const task=v04Tasks(proxy.url).debug
    const input=[{role:'user',content:[{type:'input_text',text:task.prompt}]}]
    const retained=[]
    for (const [index,file] of ['delivery.log','dispatch.json'].entries()) {
      const cmd=index?'node schema.mjs dispatch':'node diagnose.mjs'
      const id='call-'+index
      input.push({type:'function_call',name:'exec_command',call_id:id,arguments:JSON.stringify({cmd})},
        response(task.files[file],id))
      const res=await proxy.post('/api/v1/responses',{input})
      if (res.status!==200) throw Error('Offline proxy probe failed')
      retained.push(JSON.parse(res.text).input.at(-1).output)
    }
    const [log,schema]=retained
    return {requestID:log.includes('tx719'),component:log.includes('dispatch'),
      line:/File "\/srv\/queue\/delivery\.py",[ \t]+line 83\b[^\n]*\n\s*transport\.post\("\/jobs"/.test(log),
      seconds:/"default"\s*:\s*37\b/.test(schema)}
  } finally {await proxy.close()}
}

async function main() {
  if (process.argv.length===3 && process.argv[2]==='--probe-debug') {
    console.log(JSON.stringify(await probeDebug()))
    return
  }
  if (process.argv.length!==4 || process.argv[2]!=='--live')
    throw Error('Paid Codex benchmark: node eval/v04_bench.mjs --live NEW_REPORT.json')
  if (process.platform==='darwin' && process.arch!=='arm64') throw Error('Run the macOS benchmark with native arm64 Node')
  const out=resolve(process.argv[3])
  const codex=realpathSync(process.env.CODEX_BIN??execFileSync('which',['codex'],{encoding:'utf8'}).trim())
  const binary=realpathSync(process.env.VIF_BIN??'build-release/vif')
  if (!model || !process.env.OPENROUTER_KEY_FILE || !process.env.VIF_EVAL_CATALOG)
    throw Error('Set VIF_EVAL_MODEL, VIF_EVAL_CATALOG and OPENROUTER_KEY_FILE before using --live')
  const auth=realpathSync(process.env.OPENROUTER_KEY_FILE)
  const catalog=realpathSync(process.env.VIF_EVAL_CATALOG)
  const st=lstatSync(auth)
  if (!st.isFile() || st.uid!==process.getuid() || st.mode&0o077) throw Error('Expected private provider credential file')
  if (!JSON.parse(readFileSync(catalog,'utf8')).models.some(m=>m.slug===model)) throw Error('Missing model')
  const ac=new AbortController()
  for(const s of ['SIGINT','SIGTERM']) process.once(s,()=>ac.abort())
  const server=await fixtureServer()
  try {
    const tasks=v04Tasks(server.base)
    const report={provider:'OpenRouter',model,effort,rounds:2,tasks:Object.keys(tasks),complete:false,
      revision:execFileSync('git',['rev-parse','--short','HEAD'],{encoding:'utf8'}).trim(),
      platform:process.platform+' '+process.arch,node:process.version,
      codex:execFileSync(codex,['--version'],{encoding:'utf8'}).trim(),
      vif:execFileSync(binary,['--version'],{encoding:'utf8'}).trim(),
      binary_sha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),limits,
      output_schemas:outputSchemas,trials:[]}
    const save=(flag='w')=>writeFileSync(out,JSON.stringify(report,null,2)+'\n',{flag,mode:0o600})
    save('wx')
    for (const entry of schedule(report.tasks)) {
      if (ac.signal.aborted) {process.exitCode=130;return}
      const row=await run({codex,binary,auth,catalog,signal:ac.signal},entry,tasks[entry.task],server)
      report.trials.push(row)
      save()
      console.log(report.trials.length,entry.task,entry.arm,row.status,row.wall_ms,row.llm_turns,row.input_tokens,row.pass,row.tools)
      if (report.trials.length===3 && report.trials.every(t=>!t.llm_turns))
        throw Error('No upstream usage on any arm. Partial report retained.')
    }
    report.complete=true
    save()
  } finally {server.close()}
}
if (process.argv[1]===fileURLToPath(import.meta.url)) await main()
