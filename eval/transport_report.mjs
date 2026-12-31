import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {pinnedCmakeSha} from './fixtures.mjs'

const modes = ['cold','warm']
const reportArms = report => report.suite==='vif-cli-v1' ? ['baseline','cli'] : ['baseline','cli','mcp']
const tasks = ['pdf','repo','incidents','manual','http']
const labels = {baseline:'Baseline',cli:'CLI',mcp:'MCP'}
const count = n => Number.isSafeInteger(n) && n >= 0
const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0)

// Validate membership and ordering independently of JSON array order. A
// repeated task or position cannot stand in for a missing matched trial.
export function verifyTransport(report) {
  assert.equal(report.complete,true,'Incomplete transport report')
  const arms = reportArms(report)
  if (report.suite==='vif-cli-v1') {
    assert(Number.isInteger(report.rounds) && report.rounds>=1 && report.rounds<=10,'Expected 1..10 rounds')
    assert(typeof report.model==='string' && /^[\w.-]+$/.test(report.model),'Unexpected model')
    assert.equal(report.cmake_sha256,pinnedCmakeSha,'Mismatched pinned CMake fixture')
  } else {
    assert.equal(report.rounds,2,'Expected two rounds')
    assert.equal(report.model,'gpt-6-astra','Unexpected model')
  }
  assert(Array.isArray(report.runs))
  assert.equal(report.runs.length,modes.length*arms.length*tasks.length*report.rounds,'Unpaired runs')
  const positions = new Map(), seen = new Set(), slots = new Set()
  for (const r of report.runs) {
    assert(modes.includes(r.mode) && arms.includes(r.arm) && tasks.includes(r.task),'Unknown mode, arm or task')
    assert(count(r.round) && r.round >= 1 && r.round <= report.rounds,'Invalid round')
    assert(count(r.position) && r.position >= 1 && r.position <= tasks.length,'Invalid position')
    const group = [r.mode,r.round,r.task].join('/')
    const key = group+'/'+r.arm
    const slot = [r.mode,r.round,r.arm,r.position].join('/')
    assert(!seen.has(key),'Duplicate run '+key)
    // Position belongs to the conversation. Each cold attempt starts at one.
    if (r.mode==='cold') assert.equal(r.position,1,'Unexpected cold position')
    else assert(!slots.has(slot),'Duplicate position '+slot)
    seen.add(key)
    slots.add(slot)
    if (positions.has(group)) assert.equal(r.position,positions.get(group),'Unmatched position '+group)
    positions.set(group,r.position)
    for (const name of ['exact','pass','used_expected_tool'])
      assert.equal(typeof r[name],'boolean','Missing '+name+' in '+key)
    const pages = {manual:1,http:8}[r.task]
    if (r.pass) assert(r.exact && r.used_expected_tool && r.status==='completed' &&
      (!pages || (r.http?.required===pages && r.http.fetched===pages)),'Invalid pass '+key)
    for (const name of ['wall_ms','llm_turns','input_tokens','cached_input_tokens','uncached_input_tokens'])
      assert(count(r[name]),'Invalid '+name+' in '+key)
    assert(r.wall_ms && r.llm_turns && r.input_tokens,'Missing measurement '+key)
    assert.equal(r.cached_input_tokens+r.uncached_input_tokens,r.input_tokens,'Input split '+key)
    assert(Array.isArray(r.response_tokens) && r.response_tokens.length===r.llm_turns,'Response count '+key)
    for (const t of r.response_tokens)
      assert(count(t.input) && count(t.cached) && count(t.output) && t.cached<=t.input,'Invalid response usage '+key)
    assert.equal(sum(r.response_tokens,'input'),r.input_tokens,'Response input '+key)
    assert.equal(sum(r.response_tokens,'cached'),r.cached_input_tokens,'Response cached '+key)
    if (r.output_tokens != null) assert.equal(sum(r.response_tokens,'output'),r.output_tokens,'Response output '+key)
  }
}

const number = n => n.toLocaleString('en-US')
const delta = (n,base) => (n>base?'+':'')+number(n-base)
const row = values => '| '+values.join(' | ')+' |'
const factor = (base,arm) => (base.ms/arm.ms).toFixed(2)+'×'
const total = (rows,arms) => arms.map(arm=>{
  const selected = rows.filter(r=>r.arm===arm)
  const ratio = key => selected.filter(r=>r[key]).length+'/'+selected.length
  return {arm:labels[arm],ms:sum(selected,'wall_ms'),turns:sum(selected,'llm_turns'),
    input:sum(selected,'input_tokens'),uncached:sum(selected,'uncached_input_tokens'),
    exact:ratio('exact'),pass:ratio('pass'),used:ratio('used_expected_tool')}
})

export function transportReport(report) {
  verifyTransport(report)
  const arms = reportArms(report)
  const rounds = report.rounds===1 ? 'One round' : report.rounds===2 ? 'Two rounds' : report.rounds+' rounds'
  const lines = [
    '## Codex transport comparison','',
    rounds+' with '+report.model+'. All measured runs contribute to totals, including failures. Speedup divides baseline wall time by arm wall time.',
    '',
    '| Mode | Arm | Wall ms | Speedup | Turns | Input | Uncached | Exact | Passed | Used expected tool |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ]
  for (const mode of modes) {
    const results = total(report.runs.filter(r=>r.mode===mode),arms)
    for (const r of results) lines.push(row([mode,r.arm,number(r.ms),factor(results[0],r),
      number(r.turns),number(r.input),number(r.uncached),r.exact,r.pass,r.used]))
  }
  lines.push('',(arms.length===2?'Pairs follow baseline / CLI order.':'Triples follow baseline / CLI / MCP order.')+
    (report.rounds===1?'':report.rounds===2?' Each task sums both rounds.':' Each task sums all rounds.'))
  for (const mode of modes) {
    lines.push('',mode==='cold'?'### Cold sessions':'### Warm sessions','',
      row(['Task','Baseline ms',...arms.slice(1).map(arm=>labels[arm]+' ms (speedup)'),'Turns','Input','Uncached','Passed']),
      row(['---',...Array(arms.length+4).fill('---:')]))
    for (const task of tasks) {
      const results = total(report.runs.filter(r=>r.mode===mode && r.task===task),arms)
      const [base,...others] = results
      const time = r => number(r.ms)+' ('+factor(base,r)+')'
      const values = key => results.map(r=>number(r[key])).join(' / ')
      lines.push(row([task,number(base.ms),...others.map(time),values('turns'),values('input'),
        values('uncached'),results.map(r=>r.pass).join(' · ')]))
    }
  }
  lines.push('','### Cold PDF lookup, first model response','',
    'Token differences are relative to the baseline in the same round. Cached input can vary between trials.','',
    '| Round | Arm | Input | Δ input | Cached | Δ cached | Uncached | Δ uncached |',
    '| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (let round=1;round<=report.rounds;round++) {
    const pdf = report.runs.filter(r=>r.mode==='cold' && r.round===round && r.task==='pdf')
    const first = arm => pdf.find(r=>r.arm===arm).response_tokens[0]
    const base = first('baseline')
    for (const arm of arms) {
      const {input,cached} = first(arm)
      lines.push(row([round,labels[arm],number(input),delta(input,base.input),number(cached),
        delta(cached,base.cached),number(input-cached),delta(input-cached,base.input-base.cached)]))
    }
  }
  return lines.join('\n')
}

export function prefixReport(report, trials) {
  assert(report.complete && report.suite==='vif-prefix-v1' && report.rounds===2 && report.runs.length===10,
    'Expected two complete prefix rounds')
  for (const field of ['binary_sha256','model','effort','codex','cli_hint'])
    assert(report[field] && report[field]===trials[field], 'Mismatched '+field)
  const lines = ['## First response with no tool calls','',
    'Each cell gives round 1 / round 2. Deltas use the shell baseline from the same round.','',
    '| Setup | Input | Δ input | Cached | Uncached | Δ uncached |',
    '| --- | ---: | ---: | ---: | ---: | ---: |']
  let base
  for (const [arm,label] of Object.entries({baseline:'Shell',stub:'Empty signatures',
    original:'Original MCP',mcp:'Slim MCP',cli:'CLI hint'})) {
    const probes = [1,2].map(round=>{
      const probe=report.runs.find(r=>r.round===round && r.arm===arm)
      assert(probe?.pass && probe.status==='completed' && probe.llm_turns===1 && !probe.tool_calls.length,
        'Invalid no-tool probe '+arm+' '+round)
      const {input,cached}=probe.response_tokens[0]
      assert(count(input) && input && count(cached) && cached<=input && input===probe.input_tokens &&
        cached===probe.cached_input_tokens && input-cached===probe.uncached_input_tokens)
      return {input,cached,uncached:input-cached}
    })
    base ??= probes
    const pair = (key,diff=false)=>probes.map((p,i)=>diff?delta(p[key],base[i][key]):number(p[key])).join(' / ')
    lines.push(row([label,pair('input'),pair('input',true),pair('cached'),pair('uncached'),pair('uncached',true)]))
  }
  return lines.join('\n')
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  assert([3,4].includes(process.argv.length),'Usage: node eval/transport_report.mjs REPORT.json [PREFIX.json]')
  const read = path=>JSON.parse(readFileSync(path,'utf8'))
  const trials=read(process.argv[2])
  const output=[transportReport(trials)]
  if (process.argv[3]) output.push(prefixReport(read(process.argv[3]),trials))
  console.log(output.join('\n\n'))
}
