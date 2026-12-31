// The data boundary for step metadata, used before persistence and again
// when serving a ledger. Never project tool result text or raw diagnostics.
import {dirname, join} from 'node:path'
import {preview,safeFolder} from './live_privacy.mjs'
import {literalStages} from './live_guard.mjs'
import {stepInputs,stepNotes,webURL} from './step_plan.mjs'

export const stepPath = abPath => join(dirname(abPath),'steps.jsonl')
export const stepWindow = 4096
const errors = ['unsafe','unavailable','failed','timeout','cancelled','output_limit','network']
const count = n => Number.isSafeInteger(n) && n>=0
const metric = n => Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER
export function safeCommand(text) {
  if (typeof text!=='string' || !text.trim() || text.length>16384 ||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return
  // Keep percent encoding intact. The same URL policy screens query keys
  // for both new and previously saved web commands, including JSON labels.
  if (/^(?:curl |vif web(?:_query)? |mcp__vif__web_query )/.test(text)) {
    const scan=text.replace(/\\u([\da-f]{4})/ig,(_,n)=>String.fromCharCode(parseInt(n,16)))
      .replace(/\\(["'/\\])/g,'$1')
    const urls=scan.match(/https?:\/\/[^\s'"]+/gi)
    if (!urls || !urls.every(webURL)) return
  }
  let s = text
  while (Buffer.byteLength(JSON.stringify(s))>1400) s=s.slice(0,Math.floor(s.length*.9))
  return s===text ? text : s+'…'
}

// Reuse the read planner's validated targets. Never fall back to a search
// expression, full URL, or arbitrary shell arguments when a prompt is absent.
export function stepLabel(step,count=1,folder='',fallback='Read step') {
  const dir=safeFolder(step?.cwd_name) || safeFolder(folder)
  const suffix=Number.isSafeInteger(count) && count>1 ? ' +'+(count-1) : ''
  let action, target
  for (const side of [step?.vif,step?.base]) {
    const command=safeCommand(side?.command)
    if (!command) continue
    const mcp=/^mcp__vif__(code_query|web_query) (.+)$/.exec(command)
    const args=mcp ? ['vif',mcp[1],mcp[2]] : literalStages(command)?.[0]?.args
    if (!args) continue
    const inputs=stepInputs(args)
    if (!inputs) continue
    action ??= args[0]==='vif' ? 'vif '+args[1] : args[0]
    if (inputs.urls.length) target=new URL(inputs.urls[0]).hostname
    else target=inputs.paths.find(p=>p!=='.' && p.replace(/^\.\//,'').split('/').filter(Boolean).every(safeFolder))
    if (target) break
  }
  const prefix=dir ? dir+' · ' : ''
  const name=target || action || fallback
  const room=140-prefix.length-suffix.length
  return preview(prefix+(name.length>room?'…'+name.slice(1-room):name)+suffix)
}

function side(raw) {
  const command = safeCommand(raw?.command)
  if (!command) return
  const daemon=raw.daemon
  return {command, ms:metric(raw.ms)?raw.ms:null,bytes:count(raw.bytes)?raw.bytes:null,
    ...(typeof daemon?.launched==='boolean' && count(daemon.connect_us) && count(daemon.request_us) ?
      {daemon:{launched:daemon.launched,connect_us:daemon.connect_us,request_us:daemon.request_us}}:{}),
    ...(metric(raw.recorded_ms)?{recorded_ms:raw.recorded_ms}:{}),
    ...(count(raw.recorded_bytes)?{recorded_bytes:raw.recorded_bytes}:{}),
    ...(raw.paired_limits===true?{paired_limits:true}:{}),
    ok:typeof raw.ok==='boolean'?raw.ok:null,
    ...(errors.includes(raw.error)?{error:raw.error}:{})}
}
export function stepRow(raw) {
  if (raw?.mode!=='step'||typeof raw.id!=='string'||!/^[a-f0-9]{32}$/.test(raw.id)||
      !count(raw.ts_ms)||raw.ts_ms>8640000000000000||!['base','vif'].includes(raw.observed)) return
  const base=side(raw.base), vif=side(raw.vif)
  if (!base||!vif) return
  let status=['pending','replaying','done','error','cancelled','timeout'].includes(raw.status)?raw.status:'incomplete'
  if (status==='error' && [base,vif].some(a=>a.error==='output_limit') &&
      [base,vif].every(a=>a.ok || a.error==='output_limit')) status='incomplete'
  if (status==='done' && ![base,vif].every(a=>a.ok && a.ms>0 && a.bytes!==null)) status='incomplete'
  const original=raw.observed==='base'?base:vif
  const mcp=raw.observed_transport==='mcp' || raw.transport==='mcp'
  if (status==='done' && raw.local!==true && !mcp && original.ms<1 && original.recorded_ms==null)
    status='unmatched'
  if (raw.status==='unmatched') status='unmatched'
  return {id:raw.id,mode:'step',ts_ms:raw.ts_ms,observed:raw.observed,base,vif,status,
    ...(typeof raw.turn_id==='string' && /^[a-f0-9]{32}$/.test(raw.turn_id)?{turn_id:raw.turn_id}:{}),
    ...(raw.local===true?{local:true}:{}),
    ...(raw.local===true && ['base','vif'].includes(raw.first_arm)?{first_arm:raw.first_arm}:{}),
    ...(raw.sharedWeb===true && raw.web===true?{sharedWeb:true}:{}),
    ...(count(raw.rerun_ms)&&raw.rerun_ms<=8640000000000000?{rerun_ms:raw.rerun_ms}:{}),
    ...(['cli','vif1','mcp'].includes(raw.transport)?{transport:raw.transport}:{}),
    ...(raw.observed_transport==='mcp'?{observed_transport:'mcp'}:{}),
    cwd_name:safeFolder(raw.cwd_name),
    note:stepNotes.includes(raw.note)?raw.note:undefined,web:raw.web===true,wrapper:raw.wrapper===true}
}

export function stepTotals(rows) {
  const summary={pairs:0,total:rows.length,pending:0,wins:0,losses:0,ties:0,
    base:{ms:0,bytes:0},vif:{ms:0,bytes:0}}
  for (const r of rows) {
    if (r.status==='pending'||r.status==='replaying') summary.pending++
    if (r.status!=='done') continue
    summary.pairs++
    const speed=r.base.ms/r.vif.ms
    summary[speed>=1.05?'wins':speed<.95?'losses':'ties']++
    for (const key of ['base','vif']) {
      summary[key].ms+=r[key].ms
      summary[key].bytes+=r[key].bytes
    }
  }
  summary.speedup=summary.pairs?summary.base.ms/summary.vif.ms:null
  return {summary,rows:rows.slice(0,200)}
}
