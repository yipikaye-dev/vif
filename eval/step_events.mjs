// Rollouts can mirror one invocation through a typed item, a legacy event
// and a response item. Observe each completion without waiting for the turn.
// Commands and MCP arguments stay transient. Nothing here authorizes replay.
import {createHash} from 'node:crypto'
import {isAbsolute,resolve} from 'node:path'
import {commandCall,rawResult,toolCall} from './live_calls.mjs'
import {localFolder} from './live_session.mjs'

const kind = v => typeof v === 'string' ? v.replaceAll('_','').toLowerCase() : ''
const invocation = item => item.call_id ?? item.callId ?? item.id
const digest = text => createHash('sha256').update(text).digest('hex').slice(0,32)
const parse = v => { try { return typeof v==='string' ? JSON.parse(v) : v } catch { return null } }
const valid = v => Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
const command = v => typeof v==='string' ? !!v.length : Array.isArray(v) && v.length>0 && v.every(x=>typeof x==='string')
function directory(value,base) {
  if (value==null) return base
  const path=localFolder(value)
  if (!path) return null
  return isAbsolute(path) ? path : base ? resolve(base,path) : null
}

function timestamp(row,p) {
  const t=p.completed_at_ms ?? p.completedAtMs
  if (Number.isSafeInteger(t)) return t
  const v=row.timestamp ?? p.completed_at
  if (typeof v!=='number' && typeof v!=='string') return null
  const ms=typeof v==='number' ? Math.round(v<1e11?v*1000:v) : Date.parse(v)
  return valid(ms) ? ms : null
}

function vif(item) {
  const ns=item.server ?? item.namespace
  const name=item.tool ?? item.name
  if (ns && ns!=='vif' && ns!=='mcp__vif' || typeof name!=='string') return
  const tool=/^mcp__vif__(.+)$/.exec(name)?.[1] ?? (ns ? name : null)
  if (['code_query','web_query','run_check'].includes(tool)) return {tool,args:parse(item.arguments) ?? null}
}

// Only unwrap one literal data object. No expressions, interpolation or eval.
// Regular nested invocations still produce independent CommandExecution items.
function literal(body) {
  const json=parse(body)
  if (json) return json
  const obj=Object.create(null)
  const pair=/\s*(\w+|"[\w]+"|'[\w]+')\s*:\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\['"\\nrt])*'|`(?:[^`\\]|\\['"`\\nrt])*`|true|false|0|[1-9]\d*)\s*(,|$)/y
  const fields=body.slice(1,-1).trim()
  while (pair.lastIndex<fields.length) {
    const m=pair.exec(fields)
    if (!m) return
    const key=m[1].replaceAll(/['"]/g,'')
    if (Object.hasOwn(obj,key)) return
    const value=m[2]
    if (value.startsWith('`') && value.includes('${')) return
    obj[key]=/^['`]/.test(value) ? value.slice(1,-1).replace(/\\(.)/g,(_,c)=>({n:'\n',t:'\t',r:'\r'})[c]??c) : parse(value)
    if (obj[key]==null) return
  }
  return obj
}

function rawCall(p,cwd) {
  let {name,namespace}=p
  let args=parse(p.arguments)
  if (['exec','functions.exec'].includes(name) && typeof p.input==='string') {
    const code=p.input.trim().replace(/^\/\/ @exec:[^\n]*\n/,'').trim().replace(/;\s*$/,'')
      .replace(/^text\s*\((.*)\)$/s,'$1').trim().replace(/^\((await\s+tools\.exec_command\(.*\))\)\.output$/s,'$1')
    const m=/^await\s+tools\.(exec_command|mcp__vif__\w+)\(\s*(\{.*\})\s*\)$/s.exec(code)
    if (!m || namespace && namespace!=='functions') return
    name=m[1]
    namespace=null
    args=literal(m[2])
    if (!args) return
  }
  if (['exec_command','functions.exec_command','shell','shell_command'].includes(name) &&
      (!namespace || namespace==='functions')) {
    const cmd=args?.cmd ?? args?.command
    if (command(cmd)) return {command:cmd,cwd:directory(args.workdir ?? args.cwd,cwd)}
    return
  }
  const tool=vif({name,namespace,arguments:args})
  if (tool) return {...tool,cwd}
}

function metrics(output,outputOnly) {
  if (Array.isArray(output) && output.every(part=>typeof part?.text==='string'))
    output=output.map(part=>part.text).join('')
  let text=typeof output==='string' ? output : null
  if (text && /^(?:Script running with cell ID|Script failed|(?:Chunk ID: [^\n]*\n)?(?:Wall time: [^\n]*\n)?Process running with session ID)/.test(text)) return
  const wrapper=/^Script completed\n(?:Wall time: (\d+(?:\.\d+)?) seconds\n)?Output:\n/.exec(text)
  if (wrapper) text=text.slice(wrapper[0].length)
  const wrapperMs=Number(wrapper?.[1])*1000
  const fallback=valid(wrapperMs) ? {ms:wrapperMs,metricSource:'wrapper'} : {}
  // A projected stdout string is arbitrary file data, even if it looks like
  // a tool envelope. Do not infer execution or status from its contents.
  if (outputOnly) return {...fallback,bytes:text==null?null:Buffer.byteLength(text)}
  const child=parse(text ?? output)
  if (child?.session_id!=null && child.exit_code==null) return
  if (typeof child?.output==='string' && (child.exit_code!=null || child.wall_time_seconds!=null)) {
    const ms=child.wall_time_seconds*1000
    return {...(valid(child.wall_time_seconds) && valid(ms)?{ms}:fallback),bytes:Buffer.byteLength(child.output),
      ok:Number.isInteger(child.exit_code)?child.exit_code===0:null}
  }
  const result=rawResult(text ?? output)
  if (valid(result.ms) && !child?.metadata) result.metricSource='wrapper'
  if (result.ms==null) Object.assign(result,fallback)
  if (text!=null && result.bytes==null) result.bytes=Buffer.byteLength(text)
  return result
}

function fingerprint(step) {
  let cmd=step.command
  if (Array.isArray(cmd)) cmd=cmd.length===3 && /^-l?c$/.test(cmd[1]) ? cmd[2] : cmd.join(' ')
  const args=step.args
  const sorted=args && typeof args==='object' ? Object.keys(args).sort().map(k=>[k,args[k]]) : null
  return digest(JSON.stringify([step.cwd,cmd,step.tool,sorted]))
}

export class StepEvents {
  constructor(onStep,source='') {
    this.onStep=onStep
    this.source=source
    this.ordinal=0
    this.cwd=null
    this.pending=new Map()
    this.seen=new Set()
  }

  accept(row,live) {
    const p=row?.payload
    if (!p || typeof p!=='object') return
    if (row.type==='session_meta') {
      this.ignore=p.originator==='vif_eval'
      this.cwd=directory(p.cwd,null)
      return
    }
    if (this.ignore) return
    if (row.type==='turn_context') {
      this.cwd=directory(p.cwd,this.cwd)
      return
    }
    const type=kind(p.type)
    if (row.type==='event_msg' && ['taskstarted','taskcomplete','turnaborted','taskfailed'].includes(type)) {
      this.pending.clear()
      this.turn=p.turn_id
      this.ordinal=0
      return
    }
    if (!['response_item','event_msg'].includes(row.type)) return
    const ts_ms=timestamp(row,p)
    const key=invocation(p)
    if (row.type==='response_item' && key) {
      if (['functioncall','customtoolcall'].includes(type)) {
        // Only a single small literal wrapper needs to wait for output.
        // Arbitrary scripts still report independently typed child items.
        if (p.input?.length>65536 || p.arguments?.length>65536) return
        const step=rawCall(p,this.cwd)
        if (step) {
          if (this.pending.size>=256) this.pending.delete(this.pending.keys().next().value)
          const outputOnly=typeof p.input==='string' && /\)\.output\s*\)?\s*;?\s*$/.test(p.input)
          const wrapper=['exec','functions.exec'].includes(p.name)
          this.pending.set(key,{step,fp:wrapper?fingerprint(step):null,outputOnly,sources:new Set()})
        }
        return
      }
      if (['functioncalloutput','customtoolcalloutput'].includes(type)) {
        const pending=this.pending.get(key)
        this.pending.delete(key)
        if (!pending || pending.sources.size) return
        const result=metrics(p.output,pending.outputOnly)
        if (result) {
          if (p.is_error || p.isError) result.ok=false
          this.complete(pending.step,key,ts_ms,result,live,p.output!=null)
        }
        return
      }
    }
    const item=type==='itemcompleted' ? p.item : p
    const name=kind(item?.type)
    if (!item || ['running','inprogress','started'].includes(kind(item.status))) return
    const explicit=item.call_id ?? item.callId ?? p.call_id ?? p.callId
    const id=explicit ?? item.id ?? key
    const pending=this.pending.get(id)?.step
    const cwd=directory(item.cwd ?? item.workdir,pending?.cwd ?? this.cwd)
    const source=name.endsWith('end')?'legacy':'typed'
    const finished=type==='itemcompleted' || source==='legacy' || kind(item.status)==='completed'
    const emit=(step,result)=>{
      // Match an unlabelled desktop child to its enclosing literal exec
      // only while the wrapper is open. Distinct explicit call IDs always
      // denote distinct invocations, even with identical commands.
      this.complete(step,id,ts_ms,result,live,finished,source,explicit!=null)
    }
    if (['commandexecution','execcommandend'].includes(name)) {
      const cmd=item.command ?? pending?.command
      if (command(cmd)) emit({command:cmd,cwd},commandCall(item,cmd,null))
    } else if (['mcptoolcall','mcptoolcallend'].includes(name)) {
      const tool=vif(item.invocation ?? item)
      if (tool) emit({...tool,cwd},toolCall(item,tool.tool))
    }
  }

  complete(step,key,ts_ms,result,live,finished,source,explicit) {
    // Preserve stable global IDs across inherited sessions. Local ordinals
    // like "call-1" can repeat in other subagents and later turns.
    const global=typeof key==='string' && /^(?:(?:exec-)?[a-f0-9-]{32,36}|call_[\w-]{20,})$/i.test(key)
    const identity=global ? key : JSON.stringify([this.source,this.turn,key??[ts_ms,this.ordinal++,fingerprint(step)]])
    const id=digest('step:'+identity)
    if (this.seen.has(id)) return
    this.seen.add(id)
    if (this.seen.size>4096) this.seen.delete(this.seen.values().next().value)
    if (source && this.pending.size) {
      let pending=this.pending.get(key)
      if (!pending && !explicit) {
        const fp=fingerprint(step)
        for (const request of this.pending.values()) {
          if (request.fp===fp && !request.sources.has(source)) { pending=request; break }
        }
      }
      if (pending) {
        const mirror=pending.sources.size>0
        pending.sources.add(source)
        if (mirror) return
      }
    }
    if (!live) return
    const {ms,bytes,ok,metricSource}=result
    this.onStep({id,ts_ms,...step,ms:valid(ms)?Number(ms.toFixed(6)):null,bytes:valid(bytes)?bytes:null,
      ok:typeof ok==='boolean'?ok:null,...(ok==null && finished ? {completed:true} : {}),
      ...(metricSource ? {metricSource} : {})})
  }
}
