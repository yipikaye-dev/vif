// Parse Codex rollouts as data. Never run a recorded command or tool argument.
import {createHash} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'
import {commandInfo} from './live_guard.mjs'
import {preview} from './live_privacy.mjs'
import {externalCommand, literalPatch, WriteScope, writeReasons} from './write_guard.mjs'
import {commandCall, maxCalls, rawResult, rememberAnswer, safeCalls, toolCall, webSearchCall} from './live_calls.mjs'

const kind = name => String(name ?? '').replaceAll('_','').toLowerCase()
// Desktop item cwd uses file:///... while CLI and tool arguments generally
// use paths. Decode once, refusing other schemes and non-local authorities.
export function localFolder(path) {
  if (typeof path!=='string' || !path || /[\x00-\x1f]/.test(path)) return null
  if (!/^[a-z][a-z0-9+.-]*:/i.test(path)) return path
  if (!/^file:\/\/(?:localhost)?\//i.test(path) || /[?#\\]/.test(path)) return null
  try {
    const folder=fileURLToPath(path)
    if (!/[\x00-\x1f]/.test(folder) && !folder.startsWith('//')) return folder
  } catch {}
  return null
}
const milliseconds = v => typeof v === 'number' ? (v < 1e11 ? v*1000 : v) : Date.parse(v)
const count = n => Number.isSafeInteger(n) && n >= 0
const emptyUsage = {input_tokens:0, cached_input_tokens:0, total_tokens:0}
const valid = u => u && count(u.input_tokens) && count(u.cached_input_tokens) && u.input_tokens >= u.cached_input_tokens
export const efforts = ['none','minimal','low','medium','high','xhigh','ultra','max']
export const validModel = s => typeof s === 'string' && s.length <= 96 &&
  /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/i.test(s) &&
  !/(?:\.\.|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{6,}|[a-f0-9]{24})/i.test(s)

// Fields here may be read from older or user-edited ledgers. Keep raw
// diagnostics, opaque IDs, paths and credential-shaped strings out of the UI.
export const modelLabel = s => validModel(s) &&
  /^(?:gpt-|o\d|codex-|[a-z][\w.-]*\/[a-z0-9])/i.test(s) ? s : 'other'
export const reasons = ['provider_unsupported','model_unavailable','model_mismatch','effort_mismatch',
  'unsupported_label','unverified_tool','unknown_shell','file_change','write_tool','image','missing_prompt','messages',
  'missing_model','missing_effort','missing_cwd','usage','failed_read','invalid_event','no_read','interrupted',
  'other_tool','unconfirmed','subagent','web_offline',...writeReasons]
export const skipStates = ['skipped (write)','skipped (other tool)','skipped (image)','skipped (context)',
  'skipped (private)','skipped (no vif)','skipped (aborted)']

const injected = /^\s*(?:<environment_context>|# AGENTS\.md instructions|<permissions instructions>|<app-context>)/

function addMessage(t, item, source) {
  const parts = item.content ?? [{type:'text',text:item.message}]
  // A started user item may have no completed mirror in a partial rollout.
  // Its text is a display hint only, never a prompt for a model replay.
  if (source==='started') {
    if (Array.isArray(parts)) {
      const part=parts.find(p=>['text','input_text'].includes(p?.type) && typeof p.text==='string' &&
        p.text.trim() && !injected.test(p.text))
      if (part) t.openingPreview ??= preview(part.text.slice(0,65536))
    }
    return
  }
  if (!Array.isArray(parts)) { t.context = true; return }
  if (item.images?.length || item.local_images?.length || item.localImages?.length ||
      parts.some(p=>kind(p?.type).includes('image'))) t.image = true
  // Desktop puts AGENTS.md and environment_context in a single multipart
  // user message on thread start, compaction and working-directory changes.
  const textParts = parts.filter(p=>!kind(p?.type).includes('image') &&
    !(source==='raw' && typeof p?.text==='string' && injected.test(p.text)))
  if (!textParts.length) return
  if (textParts.some(p=>!['text','input_text'].includes(p?.type) || typeof p.text!=='string')) {
    t.context = true; return
  }
  const text = textParts.map(p=>p.text).join('\n')
  if (!text.trim() || (t.messages[source]?.length||0)+text.length+1>65537) { t.context=true; return }
  // Steered turns can have more than one user item. Accept ordered, mirrored
  // text only. A second copy with no independent source remains ambiguous.
  if (t.messages[source] != null) t.multiple=true
  t.messages[source] = t.messages[source] ? t.messages[source]+'\n'+text : text
}

// One invocation can be mirrored by an item, a function call and a legacy
// event under different IDs. Keep only a digest of the normalized CLI argv.
function noteRead(t, item, source, type, argv, call) {
  t.touched=true
  if (source === 'started') return
  const key = argv ? createHash('sha256').update(JSON.stringify(argv)).digest('hex') :
    type === 'shell' ? 'shell:' + (call.op ?? '') : type
  if (!t.reads.has(key)) t.reads.set(key,{type,op:call.op,cli:!!argv,counts:{},ids:new Set(),calls:[]})
  const bucket = t.reads.get(key)
  const id = item.call_id ?? item.callId ?? item.id
  if (id) {
    const label = source+':'+id
    if (bucket.ids.has(label)) return
    bucket.ids.add(label)
  }
  const index = bucket.counts[source] ?? 0
  bucket.counts[source] = index + 1
  // Parallel actions can finish out of order. Prefer a matching invocation
  // ID, then fall back to the source-local ordinal for older mirrored IDs.
  const match = id && t.callIds.get(id)
  let slot = match && bucket.calls.includes(match) ? match : bucket.calls[index]
  if (!slot) {
    if (t.calls.length >= maxCalls) return
    slot = bucket.calls[index] = call
    t.calls.push(call)
  } else mergeCall(slot,call)
  if (id && t.callIds.size < maxCalls*5) t.callIds.set(id,slot)
}

function mergeCall(slot,call) {
  if (call.op && (!slot.op || slot.op === 'code_query')) slot.op = call.op
  for (const field of ['ms','bytes','ok']) slot[field] ??= call[field] ?? null
  if (call.ok === false) slot.ok = false
}

function noteCommand(t, item, source, args) {
  t.touched=true
  const command = args ? args.cmd : item.command
  let info = commandInfo(command)
  if ((item.sandbox_permissions && item.sandbox_permissions!=='use_default') ||
      (args && Object.keys(args).some(k=>!execFields.includes(k)))) t.local.veto('unsupported_write')
  const restricted = (args?.sandbox_permissions && args.sandbox_permissions !== 'use_default') ||
    args?.tty || (args?.shell && !/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)$/.test(args.shell))
  const supplied=args?.workdir ?? item.cwd
  const dir=supplied==null?undefined:localFolder(supplied)
  if (dir===null) t.local.veto('outside_project')
  // Distinguish ordinary Git reads from build/edit candidates and incidental
  // context. Check every stage, even if a loopback probe appears in a pipe.
  const local=!restricted && (!info || info.curl || info.type==='web_query') && t.local.build(command,dir)
  if (local===true || local?.type==='context') return
  if (local) info=local
  if (!info || restricted) {
    if (externalCommand(command)) t.local.veto('external_action')
    t.write = true
    t.reason='unsupported_write'
    return
  }
  if (!local) t.local.read(command,info,dir)
  const call = commandCall(item,command,info)
  // A local probe followed by a separate read must not be counted as web.
  if (local && call.op==='curl') delete call.op
  if (info.type === 'read') return noteRead(t,item,source,'shell',null,call)
  const exit = item.exitCode ?? item.exit_code
  if ((exit != null && exit !== 0) || ['failed','cancelled','canceled'].includes(item.status)) t.failedRead=true
  noteRead(t,item,source,info.type,info.argv,call)
}

// A single call with a flat object of primitive literals. This is deliberately
// not a JS interpreter: reject expressions, substitutions, spreads and helpers.
const execFields=['cmd','login','workdir','yield_time_ms','max_output_tokens','shell','sandbox_permissions','tty']
function literalArgs(input,allowed=execFields) {
  const fields = Object.create(null)
  const pair = /\s*(?:"(\w+)"|'(\w+)'|(\w+))\s*:\s*("(?:[^"\\\r\n]|\\["'\\nrt])*"|'(?:[^'\\\r\n]|\\["'\\nrt])*'|`(?:[^`\\]|\\["'`\\nrt])*`|true|false|0|[1-9]\d*)\s*(,|$)/y
  const body = input.slice(1,-1).trim()
  while (pair.lastIndex < body.length) {
    const m = pair.exec(body)
    if (!m) return null
    const key = m[1] ?? m[2] ?? m[3]
    if (Object.hasOwn(fields,key) || !allowed.includes(key)) return null
    const v = m[4]
    if (v.startsWith('`') && v.includes('${')) return null
    fields[key] = /^['"`]/.test(v) ? v.slice(1,-1).replace(/\\(.)/g,(_,c)=>({n:'\n',t:'\t',r:'\r'})[c]??c) : JSON.parse(v)
  }
  return fields
}

// Empty stdin is a poll for an already classified job. Any actual input
// could give the running program a new instruction.
function pollOnly(args) {
  if (typeof args==='string') {
    try { args=JSON.parse(args) } catch { return false }
  }
  return !!args && count(args.session_id) && args.chars==='' &&
    Object.keys(args).every(k=>['session_id','chars','yield_time_ms','max_output_tokens'].includes(k))
}

// A desktop exec item may contain multiple tool calls, e.g. a literal patch
// followed by a test. Split only at statement boundaries outside strings,
// then require every statement to pass the same standalone checks.
function statements(text) {
  const lines=[]
  let start=0, quote='', depth=0
  for (let i=0;i<text.length;i++) {
    const ch=text[i]
    if (quote) {
      if (ch==='\\') i++
      else if (ch===quote) quote=''
    } else if (ch==="'" || ch==='"' || ch==='`') quote=ch
    else if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (!depth && (ch===';' || ch==='\n')) {
      const stmt=text.slice(start,i).trim()
      if (stmt) lines.push(stmt)
      if (lines.length>32) return null
      start=i+1
    }
    if (depth<0) return null
  }
  if (quote || depth) return null
  if (text.slice(start).trim()) lines.push(text.slice(start).trim())
  return lines
}

function noteTool(t, item, source) {
  t.touched=true
  const name = item.tool ?? item.name
  if (typeof name !== 'string') { t.write = true; return }
  const ns = item.namespace ?? item.server
  if (ns!=null && typeof ns!=='string') { t.write=true; t.local.veto(); return }
  const readOnly=item.readOnlyHint===true || item.read_only_hint===true
  if (item.server!=null && !['vif','mcp__vif'].includes(item.server) && !readOnly) t.local.veto('external_action')
  const local=source==='raw' && (!ns || ns==='functions')
  if (local && ['write_stdin','functions.write_stdin'].includes(name) && pollOnly(item.arguments)) return
  if (local && ['apply_patch','functions.apply_patch'].includes(name)) {
    t.local.direct(item)
    return
  }
  const full = !ns || ['vif','mcp__vif'].includes(ns) ? name.match(/^mcp__vif__(code_query|web_query)$/) : null
  const vif = full?.[1] ?? (['vif','mcp__vif'].includes(ns) ? name : null)
  if (['code_query','web_query'].includes(vif)) {
    if (vif==='code_query') t.local.query(item.arguments ?? item.args,item.cwd)
    else t.local.veto('external_action')
    if (item.readOnlyHint === false || item.read_only_hint === false) t.write = true
    const call = toolCall(item,vif)
    if (call.ok === false) t.failedRead=true
    noteRead(t,item,source,vif,null,call)
    return
  }
  if (!readOnly && (!local || /^(?:mcp__|.*send_message|.*spawn_agent|.*followup_task)/.test(name)) &&
      !(source==='raw' && item.call_id && (name.startsWith('mcp__') || ns?.startsWith('mcp__'))))
    t.local.veto('external_action')
  if (name === 'run_check' || name.endsWith('__run_check') ||
      /(?:^|__)(?:send_message|apply_patch|write|delete|update|create|save|commit)(?:_|$)/.test(name)) {
    t.write = true; t.reason='write_tool'; return
  }
  if (source !== 'raw') {
    if (item.readOnlyHint === false || item.read_only_hint === false) { t.write=true; t.reason='write_tool' }
    else if (item.readOnlyHint !== true && item.read_only_hint !== true) t.other = true
    else {
      if (item.id) t.readIds.add(item.id)
      noteRead(t,item,source,'mcp',null,toolCall(item,null))
    }
    return
  }
  if (['exec_command','functions.exec_command'].includes(name) && (!ns || ns === 'functions')) {
    let args = item.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { t.write = true; return }
    }
    if (!args || typeof args.cmd !== 'string') t.write = true
    else noteCommand(t,item,source,args)
  } else if (['exec','functions.exec'].includes(name) && (!ns || ns === 'functions') && typeof item.input === 'string') {
    const blocks=statements(item.input.trim().replace(/^\/\/ @exec:[^\n]*\n/,''))
    if (!blocks?.length) { t.write=true; t.local.veto(); return }
    if (blocks.length>1) {
      for (const input of blocks) noteTool(t,{...item,input},source)
      return
    }
    const code = blocks[0]
      .replace(/^text\s*\((.*)\)$/s, '$1').trim().replace(/^\((await\s+tools\.exec_command\(.*\))\)\.output$/s,'$1')
    const poll=/^await\s+tools\.write_stdin\(\s*(\{.*\})\s*\)$/s.exec(code)
    if (poll && pollOnly(literalArgs(poll[1],['session_id','chars','yield_time_ms','max_output_tokens']))) return
    if (/^await\s+tools\.apply_patch\(/.test(code)) {
      const patch=literalPatch(code)
      if (!patch && /send_message|mcp__|tools\.exec_command/.test(code)) t.local.veto('external_action')
      t.local.patch(patch,item)
      return
    }
    const shell = /^await\s+tools\.exec_command\(\s*(\{.*\})\s*\)$/s.exec(code)
    if (shell) {
      const args = literalArgs(shell[1])
      if (!args || typeof args.cmd !== 'string') t.write = true
      else noteCommand(t,item,'nested',args)
      return
    }
    if (/^ALL_TOOLS(?:\.map\(\w+\s*=>\s*\w+\.name\))?$/.test(code) ||
        /^ALL_TOOLS\.filter\(\s*\w+\s*=>\s*\/[\w |.*_-]+\/i?\.test\(\w+\.name(?:\s*\+\s*["'] ["']\s*\+\s*\w+\.description)?\)\s*\)$/.test(code)) return
    const web = /^await\s+tools\.web__run\((\{.*\})\)$/s.exec(code)
    if (web) {
      t.local.veto('external_action')
      try { JSON.parse(web[1]); noteRead(t,item,'raw','websearch',null,webSearchCall(item)) }
      catch { t.other=true }
      return
    }
    const call = /^await\s+tools\.mcp__vif__(code_query|web_query)\((\{.*\})\)$/s.exec(code)
    if (!call && /send_message|mcp__|spawn_agent|followup_task/.test(code)) t.local.veto('external_action')
    if (!call && !code.includes('tools.exec_command') && !/apply_patch|write_stdin|send_message/.test(code)) {
      t.other=true
      return
    }
    try {
      const args = JSON.parse(call[2])
      if (call[1]==='code_query') t.local.query(args,item.cwd)
      else t.local.veto('external_action')
      noteRead(t,item,'nestedMcp',call[1],null,toolCall(item,call[1],args))
    } catch { t.write = true }
    t.nested = true
  } else if (item.call_id && (name.startsWith('mcp__') || ns?.startsWith('mcp__'))) {
    t.unverified.add(item.call_id)
  } else if (['apply_patch','write_stdin','functions.apply_patch','functions.write_stdin'].includes(name)) t.write = true
  else t.other=true
}

function noteAnswer(t,item) {
  if (item.phase === 'commentary') return
  const text = item.text ?? item.message ?? (Array.isArray(item.content) ?
    item.content.map(p=>typeof p?.text==='string'?p.text:'').join('') : null)
  rememberAnswer(t.arm,text)
}

function recordItem(t, item) {
  switch (kind(item?.type)) {
    case 'usermessage': addMessage(t,item,'item'); break
    case 'mcptoolcall': noteTool(t,item,'item'); break
    case 'commandexecution': noteCommand(t,item,'item'); break
    case 'agentmessage': noteAnswer(t,item); break
    case 'reasoning': case 'contextcompaction':
    case 'plan': break
    case 'imageview': t.touched=true; t.image=true; break
    case 'filechange': t.touched=true; t.local.change(item); break
    case 'websearch': noteRead(t,item,'item','websearch',null,webSearchCall(item)); break
    case 'functioncalloutput': t.context = true; break
    default:
      if (/collab|agentactivity|sendmessage/.test(kind(item?.type))) t.local.veto('external_action')
      t.touched=true; t.other=true
  }
}

export function turnKey(t,source) {
  return createHash('sha256').update('watch:' + (t.id || source + ':' + t.start)).digest('hex').slice(0,32)
}
function finish(t, p, timestamp, source, observing=false) {
  let cli = 0, mcp = 0, web_calls = 0, shell_calls = 0, calls = 0
  for (const read of t.reads.values()) {
    // A nested MCP expression only supplies metadata. It still needs a
    // separate confirmed invocation, as before.
    const {nestedMcp,...confirmed} = read.counts
    const n = Math.max(0,...Object.values(confirmed))
    calls += n
    if (read.type === 'websearch') { web_calls += n; continue }
    if (read.type === 'shell') {
      shell_calls += Math.max(0,n - read.calls.filter(call=>call.ok===false).length)
      if (read.op === 'curl') web_calls += n
      continue
    }
    if (!['code_query','web_query'].includes(read.type)) continue
    if (read.calls.some(c=>c.ok===false)) t.failedRead=true
    if (read.cli) cli += n
    else mcp += n
    if (read.type === 'web_query') web_calls += n
  }
  const vif_calls = cli + mcp
  if (t.ignore || !(t.touched||t.write||t.other)) return
  const observed = vif_calls ? 'vif' : 'base'
  const transport = cli && mcp ? 'mixed' : mcp ? 'mcp' : 'cli'
  const ts_ms = milliseconds(timestamp ?? p.completed_at)
  const wall_ms = Math.round(p.duration_ms ?? (ts_ms - t.start))
  const u = t.usage ?? t.delta
  const llm_turns = t.usage ? t.responses.size : t.turns
  const arm = Object.assign(observing?{}:t.arm,{status:observing?'running':'completed',wall_ms,llm_turns,input_tokens:u?.input_tokens,
    cached_input_tokens:u?.cached_input_tokens,uncached_input_tokens:valid(u) ? u.input_tokens-u.cached_input_tokens : null,
    ...(count(u?.output_tokens) ? {output_tokens:u.output_tokens} : {}),
    ...(calls > maxCalls ? {calls_omitted:calls-maxCalls} : {}),
    vif_calls,web_calls,...(vif_calls ? {} : {shell_calls}),calls:safeCalls(t.calls)})
  if (!observing) rememberAnswer(arm,p.last_agent_message ?? p.lastAgentMessage)
  const prompt = t.messages.item ?? t.messages.event ?? t.messages.raw
  const id = turnKey(t,source)
  const messages=Object.values(t.messages)
  // An eligible edit is always a new pair in separate clones. Historic
  // timings and counters aren't required, and never qualify it as a read.
  const write=t.local.candidate
  const unknown=t.other || [...t.unverified].some(id=>!t.readIds.has(id))
  let skip=null,reason
  if (write && (t.local.reason || web_calls || t.write || unknown)) {
    skip='skipped (write)'; reason=web_calls ? 'external_action' : t.local.reason || 'unsupported_write'
  }
  else if (t.write) {
    skip='skipped (write)'
    reason=t.local.reason || (t.reason==='write_tool' ? 'write_tool' : 'unsupported_write')
  }
  else if (write && (reason=t.local.verify(t.cwd))) skip='skipped (write)'
  else if (t.local.protectedInput) { skip='skipped (other tool)'; reason='unverified_tool' }
  else if (!observing && !write && t.local.outsideReads(t.cwd)) {
    skip='skipped (context)'; reason='outside_project'
  }
  else if (t.image) { skip='skipped (image)'; reason='image' }
  else if (unknown) {
    skip='skipped (other tool)'; reason='unverified_tool'
  } else if (t.interrupted) { skip='skipped (aborted)'; reason='interrupted' }
  else if (!write && !vif_calls && !shell_calls && !web_calls) {
    skip='skipped (other tool)'; reason=t.calls.some(c=>c.ok===false)?'failed_read':'no_read'
  } else {
    if (t.subagent) reason='subagent'
    else if (!write && t.failedRead) reason='failed_read'
    else if (t.context) reason=t.reason||'invalid_event'
    else if (!prompt) reason='missing_prompt'
    else if ((t.multiple && messages.length<2) || messages.some(text=>text!==prompt)) reason='messages'
    else if (t.nested && !t.reads.get('code_query')?.counts.item && !t.reads.get('web_query')?.counts.item) reason='unconfirmed'
    else if (!validModel(t.model)) reason='missing_model'
    else if (!efforts.includes(t.effort)) reason='missing_effort'
    else if (typeof t.cwd !== 'string'||!isAbsolute(t.cwd)) reason='missing_cwd'
    else if (!write && (!count(ts_ms)||!count(wall_ms)||!wall_ms||!llm_turns||!valid(u)||!u.input_tokens)) reason='usage'
    if (reason) skip='skipped (context)'
  }
  return {id,ts_ms,prompt,...(!prompt && t.openingPreview ? {openingPreview:t.openingPreview} : {}),
    cwd:t.cwd,model:t.model,provider:t.provider,effort:t.effort,observed,
    [observed]:arm,skip,reason,transport,started_ms:t.start,...(write && !skip ? {write:true} : {})}
}

export class Session {
  constructor(source = '', partial = false) {
    this.source = source
    this.total = partial ? null : emptyUsage
  }
  invalid() { if (this.t) this.t.context = true }
  activity(now=Date.now()) {
    if (this.t) return finish(this.t,{},now,this.source,true)
  }
  accept(row) {
    const p = row?.payload
    if (!p || typeof p !== 'object') return this.invalid()
    const event = row.type === 'event_msg' ? kind(p.type) : ''
    if (row.type === 'session_meta') {
      this.meta = {cwd:localFolder(p.cwd),provider:p.model_provider ?? p.modelProvider,ignore:p.originator==='vif_eval',
        subagent:!!(p.source?.subagent || p.source?.subAgent || p.source==='subagent' || p.thread_source?.subagent)}
      return
    }
    if (event === 'taskstarted') {
      this.t = {id:p.turn_id, start:milliseconds(row.timestamp ?? p.started_at), cwd:this.meta?.cwd,
        subagent:this.meta?.subagent,ignore:this.meta?.ignore,provider:this.meta?.provider,
        model:this.meta?.model,effort:this.meta?.effort,previous:this.total, turns:0, messages:{}, responses:new Set(),
        reads:new Map(), readIds:new Set(), unverified:new Set(), arm:{}, calls:[], callIds:new Map(), local:new WriteScope()}
      return
    }
    const t = this.t
    if (t && p.turn_id && t.id && p.turn_id !== t.id) return
    if (event === 'tokencount') {
      const u = p.info?.total_token_usage
      if (!valid(u)) return
      const prior = this.total
      this.total = u
      if (t && (u.total_tokens ?? u.input_tokens) > (prior?.total_tokens ?? prior?.input_tokens ?? 0)) {
        t.turns++
        if (t.previous) t.delta = {input_tokens:u.input_tokens-t.previous.input_tokens,
          cached_input_tokens:u.cached_input_tokens-t.previous.cached_input_tokens,
          output_tokens:u.output_tokens-(t.previous === emptyUsage ? 0 : t.previous.output_tokens)}
      }
      return
    }
    if (!t) return
    if (row.type === 'turn_context') {
      if (p.cwd!=null) t.cwd = localFolder(p.cwd)
      t.model = p.model ?? p.collaboration_mode?.settings?.model ?? t.model
      t.effort = p.effort ?? p.reasoning_effort ?? p.collaboration_mode?.settings?.reasoning_effort ?? t.effort
      t.provider=p.model_provider ?? p.modelProvider ?? t.provider
      this.meta={...this.meta,cwd:t.cwd,model:t.model,effort:t.effort,provider:t.provider}
    } else if (row.type === 'token_usage_record' && valid(p.turn_token_usage)) {
      t.usage = p.turn_token_usage
      t.responses.add(p.response_id ?? t.usage.total_tokens ?? t.usage.input_tokens)
      if (valid(p.thread_token_usage)) this.total = p.thread_token_usage
    } else if (row.type === 'response_item') {
      if (p.type === 'message' && p.role === 'user') addMessage(t,p,'raw')
      else if (p.type === 'message' && p.role === 'assistant') noteAnswer(t,p)
      else if (['function_call_output','custom_tool_call_output'].includes(p.type)) {
        const slot = t.callIds.get(p.call_id)
        if (slot) mergeCall(slot,rawResult(p.output))
        if (t.local.patchIds.has(p.call_id) && (p.is_error || rawResult(p.output).ok===false)) t.local.veto()
      }
      else if (['function_call','custom_tool_call'].includes(p.type)) noteTool(t,p,'raw')
      else if (kind(p.type) === 'mcptoolcall') noteTool(t,p,'raw')
      else if (kind(p.type) === 'commandexecution') noteCommand(t,p,'rawItem')
      else if (kind(p.type) === 'websearchcall') noteRead(t,p,'raw','websearch',null,webSearchCall(p))
      else if (kind(p.type)==='filechange') recordItem(t,p)
      else if (kind(p.type).endsWith('call')) t.write = true
    } else if (event === 'usermessage') addMessage(t,p,'event')
    else if (event === 'agentmessage') noteAnswer(t,p)
    else if (event === 'websearchend') noteRead(t,p,'legacy','websearch',null,webSearchCall(p))
    else if (event === 'mcptoolcall' || event === 'commandexecution') recordItem(t,p)
    else if (event === 'itemcompleted') recordItem(t,p.item)
    else if (event === 'itemstarted') {
      const type = kind(p.item?.type)
      if (type==='usermessage') addMessage(t,p.item,'started')
      if (type==='filechange') { t.touched=true; t.local.change(p.item,true) }
      if (/collab|agentactivity|sendmessage/.test(type)) { t.write=true; t.local.veto('external_action') }
      if (type === 'commandexecution') noteCommand(t,p.item,'started')
      if (type === 'mcptoolcall') noteTool(t,p.item,'started')
    }
    else if (event === 'execcommandend' || event === 'execcommandbegin') {
      noteCommand(t,p,event === 'execcommandbegin' ? 'started' : 'legacy')
    } else if (['patchapplybegin','patchapplyend','filechange'].includes(event)) {
      t.touched=true
      t.local.change(p,event==='patchapplybegin')
    }
    else if (/collab|agentactivity|sendmessage/.test(event)) { t.write=true; t.local.veto('external_action') }
    else if (event === 'mcptoolcallend') noteTool(t,{...p,...p.invocation},'legacy')
    else if (event === 'mcptoolcallbegin') noteTool(t,p.invocation ?? p,'started')
    else if (['turnaborted','taskfailed','taskcomplete'].includes(event)) {
      this.t = null
      t.interrupted = event !== 'taskcomplete' || (p.status && p.status !== 'completed')
      return finish(t,p,row.timestamp,this.source)
    }
  }
}
