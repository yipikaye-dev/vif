// Offline only. Every scheduled slot appears exactly once, including missing
// trials. Compare against the standard arm for the same task and round.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {basename} from 'node:path'
import {fileURLToPath} from 'node:url'

const arms = ['standard','cli','proxy']
const labels = {standard:'Standard Codex', cli:'Vif CLI', proxy:'CLI + proxy'}
const tasks = {
  repair:'Reproduce both HTTP failures, fix the queue and retry helper with exactly two operator changes and verify 201 passing tests.',
  repo:'Trace the payout route through the queue and handler. Match all seven authorization, retry, error and test details.',
  incidents:'Rank the five most frequent production US failure groups across 64,000 log records, with exact counts and tie order.',
  http:'Extract the six production settings and stable version from a local HTTP index, six guides and a JSON endpoint.',
  debug:'Run the diagnostics and API export in order. Match the request ID, component, application line and retry delay.'
}
const dash = '—'
const fmt = n => n == null ? dash : n.toLocaleString('en-US')
const row = values => '| '+values.join(' | ')+' |'
const cell = text => String(text).replace(/[\r\n|<>~]/g,' ')
const ratio = (a,b) => a != null && b>0 ? a/b : null
const pct = value => value == null ? dash : (100*value).toFixed(1)+'%'
const cost = usd => usd == null ? dash : '$'+usd.toFixed(6)
const key = r => r.round+'/'+r.task
const sum = (rows,field) => rows.length && rows.every(r=>r[field]!=null)
  ? rows.reduce((n,r)=>n+r[field],0) : null
function amount(value,baseline) {
  const change=ratio(value,baseline)
  return fmt(value)+(change==null ? '' : ' ('+(change>1?'+':'')+pct(change-1)+')')
}

function ledger({tasks,rounds,trials,output_schemas:schemas}) {
  assert(Number.isSafeInteger(rounds) && rounds>0 && rounds<=100,'Invalid round count')
  assert(tasks.length && new Set(tasks).size===tasks.length,'Expected distinct tasks')
  if (schemas) assert.deepEqual(Object.keys(schemas).sort(),tasks.filter(k=>k!=='repair').sort(),
    'Each structured task must have one shared output schema')
  const seen=new Set()
  const entries=trials.map(t=>{
    const id=key(t)+'/'+t.arm
    assert(arms.includes(t.arm) && tasks.includes(t.task) && Number.isInteger(t.round) &&
      t.round>=1 && t.round<=rounds,'Unknown trial '+id)
    assert(!seen.has(id),'Duplicate trial '+id)
    seen.add(id)
    if (schemas) assert.equal(t.output_schema,t.task==='repair'?null:t.task,'Inconsistent output schema for '+id)
    for (const k of ['input_tokens','cached_input_tokens','uncached_input_tokens','llm_turns'])
      assert(t[k]==null || (Number.isSafeInteger(t[k]) && t[k]>=0),'Invalid '+k)
    for (const k of ['wall_ms','cost'])
      assert(t[k]==null || (Number.isFinite(t[k]) && t[k]>=0),'Invalid '+k)
    const {input_tokens:input,cached_input_tokens:cached}=t
    const uncached=input!=null && cached!=null ? input-cached : t.uncached_input_tokens
    assert(uncached==null || (uncached>=0 && (input==null || uncached<=input)),'Invalid cache split')
    assert(t.uncached_input_tokens==null || t.uncached_input_tokens===uncached,'Inconsistent uncached input')
    if (t.score!=null) assert.equal(t.score,t.pass?'1/1':'0/1','Score and pass disagree')
    if (t.pass && t.status) assert.equal(t.status,'completed','Only completed tasks may pass')
    // A client can finish a turn before the proxy has logged its final
    // stream. Leave the raw subtotal in the activity table in that case.
    const incomplete=t.arm==='proxy' && t.proxy?.requests<t.llm_turns
    return {...t,uncached_input_tokens:uncached,cost:incomplete?null:t.cost}
  })
  for (let round=1;round<=rounds;round++) for (const task of tasks) for (const arm of arms) {
    if (!seen.has(round+'/'+task+'/'+arm)) entries.push({round,task,arm,missing:true})
  }
  const stock=new Map(entries.filter(t=>t.arm==='standard').map(t=>[key(t),t]))
  return entries.map(t=>{
    if (t.arm==='standard') return t
    const base=stock.get(key(t)), factor=ratio(base.wall_ms,t.wall_ms)
    const rated=base.pass && t.pass && factor>0
    return {...t,outcome:!rated?'unscored':factor>=1.05?'win':factor<0.95?'loss':'tie'}
  })
}

function measures(entries,base) {
  const wall=sum(entries,'wall_ms'), input=sum(entries,'input_tokens')
  const factor=base && ratio(sum(base,'wall_ms'),wall)
  return [
    wall==null?dash:(wall/1000).toFixed(3), factor>0?factor.toFixed(2)+'×':dash,
    fmt(sum(entries,'llm_turns')),amount(input,base && sum(base,'input_tokens')),
    amount(sum(entries,'uncached_input_tokens'),base && sum(base,'uncached_input_tokens')),
    pct(ratio(sum(entries,'cached_input_tokens'),input)),cost(sum(entries,'cost'))
  ]
}

const columns=['Arm','Wall s','Speedup','Turns','Input (Δ)','Uncached (Δ)','KV hit','Cost']
function table(lines,headers,rows) {
  lines.push('',row(headers),row(headers.map(()=> '---')),...rows.map(row))
}
function totals(entries) {
  const stock=entries.filter(t=>t.arm==='standard')
  return arms.map(arm=>{
    const group=entries.filter(t=>t.arm===arm)
    const n=group.filter(t=>!t.missing).length
    const outcomes=['win','tie','loss','unscored'].map(result=>group.filter(t=>t.outcome===result).length)
    return [labels[arm],...measures(group,arm==='standard'?null:stock),
      n?group.filter(t=>t.pass).length+'/'+n:dash,arm==='standard'?dash:outcomes.join('/')]
  })
}

function tools(t) {
  if (!t.tools) return fmt(t.shell_calls)
  return Object.entries(t.tools).map(([name,n])=>cell(name)+' ×'+fmt(n)).join(', ') || '0'
}
function result(t) {
  if (t.missing) return 'missing'
  const status=t.status ?? (t.error?'error':'completed')
  const score=t.score ?? (t.pass?'1/1':'0/1')
  return status==='completed'?score:score+' '+(/^[a-z_]{1,30}$/.test(status)?status:'error')
}

function commonPasses(entries) {
  const passed=new Map()
  for (const t of entries) if (t.pass) passed.set(key(t),(passed.get(key(t))??0)+1)
  return entries.filter(t=>passed.get(key(t))===arms.length)
}

// Use only oracle labels and flags. Never echo answer text, unexpected
// response keys, command arguments or provider error messages.
function missedChecks(t) {
  const checks=[]
  if (t.status!=='completed') return result(t)
  if (!t.shell_calls) checks.push('No recorded shell call')
  if (t.http && t.http.fetched!==t.http.required) checks.push('Incomplete HTTP coverage')
  for (const name of ['reproduced','reran','diagnosed','schema'])
    if (t.checks?.[name]===false) checks.push('Failed check '+name)
  const answer=t.answer_checks
  if (answer && !answer.json_object) checks.push('Expected a JSON object')
  else if (answer) {
    if (answer.extra_keys) checks.push('Extra keys')
    for (const [name,field] of Object.entries(answer.fields)) {
      if (!field.match) checks.push((field.present?'Wrong value or type for ':'Missing ')+cell(name))
    }
  }
  return checks.join(' · ') || 'Exact task verifier failed'
}

export function report(data, rawFile='v04-results.json') {
  const entries=ledger(data)
  const meta=[data.provider,data.model,data.effort && data.effort+' reasoning',data.revision,data.codex,
    data.node && 'Node '+data.node,data.platform]
  const version=/^vif (\d+\.\d+\.\d+)$/.exec(data.vif)?.[1]
  const lines=['# Vif '+(version?version+' ':'')+'end-to-end benchmark','',meta.filter(Boolean).map(cell).join(' · '),'',
    '[Raw results]('+encodeURIComponent(basename(rawFile))+') cover '+data.trials.length+' of '+entries.length+
    ' scheduled trials. Each task compares Standard Codex, Vif CLI and Vif CLI with the adaptive proxy.']
  if (data.output_schemas) {
    const count=data.trials.filter(t=>t.output_schema).length
    lines.push('', 'All three arms used the same JSON schema for each structured task ('+count+
      ' trials). Codex app-server received `turn/start.outputSchema`, the equivalent of `codex exec --output-schema`. '+
      'The schemas specify required fields and types. The verifier still checks exact values and the order of log rankings. '+
      'Repair kept its original two-edit and 201-test checks with no output schema.')
  }
  lines.push('', '## Overall')
  const summary=[...columns,'Pass','W/T/L/U']
  table(lines,summary,totals(entries))
  lines.push('','Speedup is Standard Codex wall time divided by arm wall time. Token changes use the same baseline. Totals compare sums. W/T/L/U counts wins (≥1.05×), ties (0.95× to below 1.05×), losses (<0.95×) and unscored pairs. Only pairs with two passing results and measured times qualify for a win, tie or loss.')
  const matched=commonPasses(entries)
  if (matched.length && matched.length<entries.length) {
    lines.push('','## When all three answers passed','',
      'The overall table includes time and tokens spent on incorrect answers. This second view compares the same '+matched.length/3+
      ' task and round combinations where every arm passed. It excludes the other combinations from all three arms equally.')
    table(lines,summary,totals(matched))
  }
  lines.push('', '## Task totals')
  table(lines,['Task','Pass condition'],data.tasks.map(task=>[cell(task),tasks[task]??'See task verifier.']))
  table(lines,['Task',...summary],data.tasks.flatMap(task=>
    totals(entries.filter(t=>t.task===task)).map(values=>[cell(task),...values])))
  lines.push('', '## Every trial in execution order')
  const stock=new Map(entries.filter(t=>t.arm==='standard').map(t=>[key(t),t]))
  table(lines,['Round','Task',...columns,'Result','Score','Tools'],entries.map(t=>[
    t.round,cell(t.task),labels[t.arm],...measures([t],t.arm==='standard'?null:[stock.get(key(t))]),
    t.outcome??dash,result(t),tools(t)]))
  const misses=entries.filter(t=>!t.missing && !t.pass)
  if (misses.length && entries.some(t=>t.answer_checks)) {
    lines.push('', '## Missed checks','',
      'These flags identify which requirements failed. They cannot establish what the model saw or why it chose a particular answer.')
    table(lines,['Round','Task','Arm','Unmet requirements'],misses.map(t=>[
      t.round,cell(t.task),labels[t.arm],missedChecks(t)]))
  }
  lines.push('', '## Proxy activity')
  const proxies=entries.filter(t=>t.arm==='proxy').map(t=>{
    const p=t.proxy??{}
    return {trial:t.round+' · '+cell(t.task),requests:p.requests??p.calls,raw:p.raw_bytes??p.input_bytes,
      sent:p.compressed_bytes??p.output_bytes,hits:p.memo_hits??p.cache_hits,
      replaced:p.replaced,outputs:p.tool_outputs,us:p.transform_us,errors:p.errors,
      priced:p.priced_requests,reported:p.reported_cost}
  })
  const total=Object.fromEntries(Object.keys(proxies[0]).map(k=>[k,k==='trial'?'All':sum(proxies,k)]))
  if (total.priced>0) total.reported=sum(proxies.filter(p=>p.priced>0),'reported')
  table(lines,['Trial','Requests','Raw B','Sent B','Replaced / seen','Local hits','Transform ms','Errors','Priced','Reported USD'],
    [...proxies,total].map(t=>[t.trial,fmt(t.requests),fmt(t.raw),fmt(t.sent),fmt(t.replaced)+' / '+fmt(t.outputs),
      fmt(t.hits),t.us==null?dash:(t.us/1000).toFixed(3),fmt(t.errors),fmt(t.priced),cost(t.reported)]))
  const changed=proxies.filter(r=>r.replaced>0).length
  const partial=entries.filter(t=>t.arm==='proxy' && t.proxy?.requests<t.llm_turns)
  if (partial.length) lines.push('', 'Partial proxy telemetry for '+partial.map(t=>
    cell(t.task)+' round '+t.round+' ('+t.proxy.requests+' logged request'+(t.proxy.requests===1?'':'s')+' for '+t.llm_turns+' model responses)'
  ).join(', ')+'. The activity table includes only observed requests. Their reported charges are a subtotal. '+
    'The cost column above stays blank where coverage is incomplete. Codex recorded the full response and token counts independently.')
  if (total.replaced!=null) lines.push('',
    'The proxy replaced tool output in '+changed+' of '+proxies.length+
    ' trials. The other trials showed no replacements in recorded requests. Timing differences in those trials cannot be credited to compression. See the [offline debugging probe](README.md#debug-evidence-probe) for a separate check of which facts survived pruning.')
  lines.push('', '## Method and limits','',
    '- Each trial uses a fresh Codex app server and a fresh copy of the same task inputs. The starting arm rotates by task. Round two reverses the order for each task.',
    '- The clock starts before spawning Codex and stops on turn completion or failure. It includes model calls, tool startup, edits and test commands. Preparing the fixture, starting the proxy, scoring and cleanup are outside the clock.',
    '- The task prompt is the same across arms. Tool counts describe shell executions and identify the first recognized Vif command in each. Commands can combine several operations. Exact JSON comparisons include types and field values. The HTTP task also requires delivery of every page.',
    '- All arms disable hooks. Standard Codex also sets `VIF_ROUTE_BYPASS=1`. Both Vif arms receive the same short CLI hint. The two direct arms bypass the proxy.',
    '- Each proxy trial starts a private loopback listener using the recorded revision’s adaptive policy. See the [proxy settings](../docs/queries.md#tool-output-compression) and the recorded byte limits for this run.',
    '- Every observed attempt contributes to totals, including failures. Pass uses recorded attempts. Missing trials appear last. A dash means unavailable or inapplicable. Any missing measurement leaves that total blank.',
    '- Turns count model responses. KV hit divides provider-reported cached input by input tokens. Uncached input subtracts cached input.',
    '- Codex exposes no direct-arm billing data. Cost requires prices on all requests in the trial. The proxy table also shows the number of priced requests and the USD subtotal for those requests alone.',
    '- Proxy bytes include repeated tool history. Local hits count reused summaries independently of the upstream KV cache. Errors count requests the proxy flagged unsuccessful, including provider or stream failures. A flagged request can occur in a completed task.',
    '- Each trial is compared with the same task and round. Model behavior, provider load and cache reuse can change across runs. Small samples offer limited evidence about other workloads.',
    '', '## Reproduce','',
    'The [runner](v04_bench.mjs) uses live model calls and may incur charges. Use native arm64 Node on macOS. Supply a release binary via `VIF_BIN`, the provider credential file via `OPENROUTER_KEY_FILE` and a catalog via `VIF_EVAL_CATALOG` containing the model named by `VIF_EVAL_MODEL`. See the [tasks and scoring](v04_tasks.mjs). The report step runs offline.',
    '', '~~~sh','node eval/v04_bench.mjs --live new-output.json','node eval/v04_report.mjs new-output.json','~~~')
  return lines.join('\n')
}

if (process.argv[1]===fileURLToPath(import.meta.url))
  console.log(report(JSON.parse(readFileSync(process.argv[2],'utf8')),process.argv[2]))
