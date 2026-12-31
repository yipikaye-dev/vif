// A shell invocation can contain several independent read pipelines. Treat
// recorded text as data. Only generated argv accepted by the runner executes.
import {createHash} from 'node:crypto'
import {realpathSync,statSync} from 'node:fs'
import {basename,isAbsolute,resolve,sep} from 'node:path'
import {decodeSteps} from './step_shell.mjs'
import {homeDir,homeRead,permitsHome} from './step_home.mjs'
import {safeWorkdir} from './live_runner.mjs'
import {stepRow,safeCommand} from './step_data.mjs'
import {batchReads,compactCommand,compactReplay,planStep,localTimingPlan} from './step_plan.mjs'
import {pairOrder,runStep,stepClient,validateStepInputs} from './step_run.mjs'

const quote = a => /^[\w+,.\/:=@%-]+$/.test(a)?a:"'"+a.replaceAll("'","'\\''")+"'"
const render = pipelines => pipelines.map(stages=>stages.map(argv=>argv.map(quote).join(' ')).join(' | ')).join(' ; ')

// Never apply path normalization to patterns, awk programs or sed expressions.
// Reject traversal before resolving. The runner still checks each component
// for symlinks and revalidates the working directory at launch.
const canonical = path => process.platform==='darwin'?path.replace(/^\/(tmp|var)(?=\/|$)/,'/private/$1'):path
function operand(value,cwd) {
  if (typeof value!=='string' || !isAbsolute(value)) return value
  if (value.split(sep).includes('..')) throw Error('Traversal')
  const path=resolve(canonical(value))
  if (path===cwd) return '.'
  if (!path.startsWith(cwd+sep)) throw Error('Outside working directory')
  const local=path.slice(cwd.length+1)
  if (local.startsWith('-')) throw Error('Ambiguous option')
  return local
}
function queryPaths(q,cwd) {
  if (Array.isArray(q?.paths)) q.paths=q.paths.map(p=>operand(p,cwd))
  if (Array.isArray(q?.ranges)) for(const r of q.ranges) r.path=operand(r.path,cwd)
}
function localOperands(args,cwd,normalize=operand) {
  const vif=args[0]==='vif'
  const name=vif?args[1]:args[0]
  if (vif && name==='code_query' && args.length===3) {
    const q=JSON.parse(args[2])
    queryPaths(q,cwd)
    if (Array.isArray(q.queries)) for (const sub of q.queries) queryPaths(sub,cwd)
    args[2]=JSON.stringify(q)
    return
  }
  if (!(vif?['read','search','agg','locate','pack','blob','stats']:['cat','head','sed','find','rg','grep','sort','awk']).includes(name)) return
  let pattern=['search','rg','grep','locate','pack','awk','sed'].includes(name)
  let positional=false
  for (let i=vif?2:1;i<args.length;i++) {
    const a=args[i]
    if (!positional && a.startsWith('-')) {
      if (a==='--') positional=true
      if (a==='--files' && name==='rg') pattern=false
      if (vif && /^--(?:paths|root)=/.test(a)) {
        const n=a.indexOf('=')+1
        args[i]=a.slice(0,n)+operand(a.slice(n),cwd)
      }
      if (vif && a==='--root' && args[i+1]) args[i+1]=operand(args[i+1],cwd)
      if (['-C','--context','-g','--glob','--include','-m','--max-count','--root',
        '--max-bytes','--max-tokens','--limit','--depth','--where','--group-by','--unique-by',
        '--unique','--dedupe','--top','--mode'].includes(a)) i++
      if (a==='-e' || a==='--regexp') { i++;pattern=false }
      continue
    }
    if (pattern) {pattern=false;continue}
    args[i]=normalize(a,cwd)
  }
}

function changeFolder(args,cwd,root,auth) {
  const path=args.at(-1)
  if (!(args.length===2 || (args.length===3 && args[1]==='--')) ||
      !path || path.startsWith('-') || path.split(sep).includes('..')) return
  const folder=resolve(cwd,canonical(path))
  if (folder!==root && !folder.startsWith(root+sep)) return
  if (realpathSync(folder)===folder && safeWorkdir(folder,auth)) return folder
}

function candidate(stages,cwd,allowWeb,access) {
  let scope=access.recent
  const files=[]
  for (const args of stages) {
    args[0]=args[0].replace(/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\//,'')
    if (args[0].endsWith('/vif')) args[0]='vif'
    if (access.live && args===stages[0] && ['cat','head','sed','rg','grep'].includes(args[0])) {
      localOperands(args,cwd,value=>{
        files.push(value)
        if (!isAbsolute(value) || (!access.home && resolve(canonical(value)).startsWith(cwd+sep)))
          return operand(value,cwd)
        scope=homeRead(canonical(value),access.auth)
        if (!scope) throw Error('Unverified target')
        return scope.path
      })
    } else localOperands(args,cwd)
  }
  if (access.home && !scope) return
  if (scope && !access.recent) {
    if (files.length!==1) return
    cwd=scope.cwd
  }
  const plan=planStep(stages)
  if (!plan || !safeCommand(render([stages])) || !safeCommand(render(plan.pipelines))) return
  const control=localTimingPlan(stages,plan,{allowWeb})
  if (scope && !control) return
  const [exe,op]=stages[0]
  const web=exe==='curl'||(exe==='vif' && ['web','web_query'].includes(op))
  const read=!scope && control && plan.observed==='base' && plan.pipelines[0][0][1]==='read'
  return {cwd,stages,control,plan,web,read,scope}
}

// Only contiguous stock reads may share one vif read. Unknown stages,
// directory changes, searches and reversals of the observed side break a batch.
function groups(parts,root,auth,allowWeb,ok,access) {
  const out=[]
  let stages=[],batch,cwd=root,conditional=false
  // Only a successful *final* && chain proves that a guarded command ran.
  // Do not guess a changed directory or trigger an unobserved network call.
  const lastBreak=parts.slice(0,-1).findLastIndex(p=>p.next===';' || p.next==='\n')
  for (const [index,{args,next,invalid}] of parts.entries()) {
    const uncertain=conditional && (ok!==true || index<=lastBreak)
    if (next!=='|') conditional=next==='&&'
    if (invalid) { batch=null; stages=[]; continue }
    stages.push(args)
    if (next==='|') continue
    const pipeline=stages
    stages=[]
    if (pipeline[0][0]==='cd') {
      batch=null
      if (uncertain) break
      try { cwd=pipeline.length===1 && changeFolder(args,cwd,root,auth) } catch { break }
      if (!cwd) break
      continue
    }
    let item
    try { item=candidate(pipeline,cwd,allowWeb,access) } catch { /* Drop only this unsupported operation. */ }
    if (!item || (uncertain && (item.web || item.scope)) || (ok===false && (uncertain || index===parts.length-1))) {
      batch=null
      continue
    }
    if (item.read && batch?.length<16) batch.push(item)
    else {
      out.push([item])
      batch=item.read ? out.at(-1) : null
    }
  }
  return out
}

function jobFor(group,event,id,split,sharedWeb) {
  const {cwd,web,scope,plan:{observed}}=group[0]
  const control=group.flatMap(item=>item.control??[])
  const recipes=group.flatMap(item=>item.plan.pipelines)
  const pipelines=group.length>1?batchReads(recipes):recipes
  if (!pipelines.length || pipelines.length>16 || control.length>16) return
  const opposite=observed==='base'?'vif':'base'
  const original=event.tool ? 'mcp__vif__'+event.tool+' '+group[0].stages[0][2] : render(group.map(item=>item.stages))
  const reply=render(pipelines)
  if (!safeCommand(original) || !safeCommand(reply)) return
  const row=stepRow({id,ts_ms:event.ts_ms,turn_id:event.turn_id,mode:'step',observed,status:'pending',
    cwd_name:scope?undefined:basename(cwd),
    note:group.find(item=>item.plan.note)?.plan.note,web,sharedWeb,wrapper:!split && event.metricSource==='wrapper',
    ...(event.tool?{observed_transport:'mcp'}:{}),
    [observed]:{command:original,...(split?{}:{ms:event.ms,bytes:event.bytes}),ok:true},
    [opposite]:{command:reply}})
  if (row) return {row,opposite,cwd,scope,identity:statSync(cwd),pipelines,control,original}
}

function prepareJobs(event,auth,allowWeb=false,live=false,recent) {
  if (!event?.id || typeof event.cwd!=='string' || !isAbsolute(event.cwd)) return []
  const parts=decodeSteps(event)
  if (!parts?.length || parts.length>64) return []
  const root=realpathSync(event.cwd)
  const access={live:live && event.ok===true && !event.tool && root===canonical(event.cwd),
    home:root===homeDir(),recent,auth}
  if (recent ? !permitsHome(recent,root) : !(access.live && access.home) && !safeWorkdir(root,auth)) return []
  const multi=parts.slice(0,-1).some(p=>p.next!=='|')
  // A failed trailing command doesn't invalidate preceding independent reads.
  // Never infer a conditional suffix ran after a failure, or issue a GET on
  // incomplete evidence.
  if (event.ok!==true && !(event.ok===null && event.completed)) {
    if (!live || !multi || event.ok!==false) return []
  }
  const list=groups(parts,root,auth,allowWeb || live,event.ok,access)
  const split=list.length!==1 || multi && list[0].length!==parts.filter(p=>p.next!=='|').length
  if (!live && (split || parts.some(p=>p.invalid))) return []
  const jobs=[]
  for (const [i,group] of list.entries()) {
    const {web,control}=group[0]
    if ((!control && (split || event.ok!==true)) || (web && event.ok!==true)) continue
    const id=i===0?event.id:createHash('sha256').update('part:'+event.id+':'+i).digest('hex').slice(0,32)
    try {
      const job=jobFor(group,event,id,split || event.ok!==true,live && web && !!control)
      if (job) jobs.push(job)
    } catch { /* An inaccessible directory or oversized batch cannot mask its siblings. */ }
  }
  return jobs
}

function prepare(event,auth,allowWeb=false) {
  return prepareJobs(event,auth,allowWeb)[0]
}

// Only parse the observed operation. Never run a saved shell string or trust
// a previously translated counterpart. MCP rows carry a JSON request instead.
function sourceEvent(row,cwd,command) {
  const observed=row[row.observed]
  const event={cwd,id:row.id,ts_ms:row.ts_ms,turn_id:row.turn_id,ok:true,metricSource:row.wrapper?'wrapper':'tool',
    ms:observed.recorded_ms??(row.local?null:observed.ms),
    bytes:observed.recorded_bytes??(row.local?null:observed.bytes)}
  if(row.observed_transport!=='mcp' && row.transport!=='mcp') return {...event,command}
  const match=/^mcp__vif__(code_query|web_query) (.+)$/.exec(command)
  if(match)return {...event,tool:match[1],args:JSON.parse(match[2])}
}

// An explicit historical rerun can upgrade the legacy CLI recipe. Preserve
// live observations, explicit --json requests, MCP contracts and pipelines.
function upgradeRead(job,auth) {
  const {row,control,cwd}=job
  if (row.observed_transport==='mcp' || row.observed!=='vif' || control.length!==1 ||
      control[0].length!==1 || control[0][0][1]!=='code_query') return job
  const q=JSON.parse(control[0][0][2])
  if (!['read','search'].includes(q.op) || q.respect_gitignore!==undefined) return job
  try {
    const command=render([[compactCommand(q)]])
    const updated=prepare(sourceEvent(row,cwd,command),auth)
    if (updated?.control.length && updated.original===command && updated.row.observed==='vif' &&
        !updated.row.web && JSON.stringify(updated.pipelines)===JSON.stringify(job.pipelines)) {
      updated.row.note=compactReplay
      return updated
    }
  } catch { /* Preserve the JSON recipe if there is no exact shortcut. */ }
  return job
}

export class Steps {
  constructor(ledger,options,run=runStep) {
    this.ledger=ledger
    this.options=options
    this.run=run
    if (options.stepTransport!=='cli') this.client=stepClient(options.binary)
    this.nextFirst=pairOrder(ledger.rows.values())
    this.pending=new Map()
    this.recent=new Map()
    options.signal?.addEventListener('abort',()=>this.recent.clear(),{once:true})
    this.idle=Promise.resolve()
  }
  async close() {
    await this.idle
    await this.client?.close()
  }
  accept(event) {
    if (this.options.signal?.aborted) return
    let jobs,first
    try { jobs=prepareJobs(event,this.options.auth,false,true) } catch { return }
    for (const job of jobs) {
      const {row}=job
      if (this.ledger.rows.has(row.id) || this.pending.has(row.id)) continue
      if (this.pending.size>=256) {
        row.status='incomplete'
        this.ledger.append(row)
        continue
      }
      this.schedule(job)
      first??=row
    }
    return first
  }
  schedule(job) {
    const {row,cwd,identity,original}=job
    // Only the latest commands retain their complete input and working
    // directory in memory. No absolute path is added to the on-disk ledger.
    this.recent.delete(row.id)
    this.recent.set(row.id,{cwd,identity,original,scope:job.scope})
    if(this.recent.size>256)this.recent.delete(this.recent.keys().next().value)
    this.pending.set(row.id,row)
    this.idle=this.idle.then(()=>this.compare(job)).catch(()=>{
      console.error('Could not record a step comparison. Check private access to steps.jsonl.')
    }).finally(()=>this.pending.delete(row.id))
    return row
  }
  rerunMode(id) {
    if(this.options.signal?.aborted || this.pending.has(id))return
    const row=stepRow(this.ledger.rows.get(id))
    if(!row || ['pending','replaying'].includes(row.status))return
    if(this.recent.has(id))return 'ready'
    if(row.cwd_name && !row[row.observed].command.includes('…'))return 'folder'
  }
  rerun(id,cwd,web=false,unmatched=false) {
    const mode=this.rerunMode(id)
    if(!mode || this.pending.size>=256 || (!unmatched && (mode==='ready')!==(cwd===undefined)))return
    const saved=stepRow(this.ledger.rows.get(id))
    if(!saved || saved.web!==web)return
    const recent=this.recent.get(id)
    if(unmatched && (web || saved.status!=='unmatched' || !cwd || recent && recent.cwd!==cwd))return
    const command=recent?.original??saved[saved.observed].command
    try {
      const folder=recent?.cwd??cwd
      if(!isAbsolute(folder) || realpathSync(folder)!==folder)return
      let job=prepareJobs(sourceEvent(saved,folder,command),this.options.auth,web,false,recent?.scope)[0]
      if(!job || job.cwd!==folder || job.original!==command || job.row.observed!==saved.observed ||
         job.row.web!==web || !job.control.length || job.row.cwd_name!==saved.cwd_name)return
      if(recent && (recent.identity.ino!==job.identity.ino || recent.identity.dev!==job.identity.dev))return
      if(!recent && !web)job=upgradeRead(job,this.options.auth)
      if(saved.note===compactReplay)job.row.note=compactReplay
      if(![job.control,job.pipelines].every(p=>validateStepInputs(p,folder,this.options.binary,job.scope)))return
      job.row.rerun_ms=Date.now()
      return this.schedule(job)
    } catch { return undefined }
  }
  async compare({row,opposite,pipelines,cwd,identity,control,scope}) {
    const {binary:bin,signal,auth}=this.options
    if (signal?.aborted) return
    row.status='replaying'
    const shared=row.sharedWeb?{}:undefined
    const measure=async plan=>{
      const st=statSync(cwd)
      if (identity.dev!==st.dev || identity.ino!==st.ino || realpathSync(cwd)!==cwd ||
          !(scope ? permitsHome(scope,cwd) : safeWorkdir(cwd,auth)))
        throw Error()
      return this.run(plan,{cwd,bin,signal,shared,scope,paired:control.length>0,client:this.client})
    }
    const arms=[[opposite,pipelines]]
    if(control.length) {
      const original=row[row.observed]
      // A remeasurement compares today's two results. A different byte
      // count from yesterday is evidence of drift, not a clock failure.
      row.local=true
      row[row.observed]={command:original.command,recorded_ms:original.ms,recorded_bytes:original.bytes}
      arms.push([row.observed,control])
      row.first_arm=this.nextFirst()
      if(row.first_arm===row.observed)arms.reverse()
    }
    for(const [side,plan] of arms) {
      if(signal?.aborted)break
      const {transport,...result}=await measure(plan).catch(()=>({ok:false,error:'failed'}))
      if (side==='vif' && transport) row.transport=transport
      row[side]={...row[side],...result}
    }
    const status=arms.some(([side])=>row[side].error==='timeout')?'timeout':
      arms.some(([side])=>!row[side].ok)?'error':'done'
    row.status=signal?.aborted?'cancelled':status
    const projected=stepRow(row)
    if (projected) this.ledger.append(projected)
  }
}
