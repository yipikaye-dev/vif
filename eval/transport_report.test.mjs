import assert from 'node:assert/strict'
import test from 'node:test'
import {transportReport, verifyTransport, prefixReport} from './transport_report.mjs'
import {pinnedCmakeSha} from './fixtures.mjs'

function fixture() {
  const runs=[]
  for (const mode of ['cold','warm']) for (const round of [1,2]) {
    const tasks=['pdf','repo','incidents','manual','http']
    if (round===2) tasks.reverse()
    for (const [i,task] of tasks.entries()) {
      for (const [arm,input,cached] of [['baseline',100,45],['cli',110,60],['mcp',145,45]]) {
        const ms = round===2 ? 1000 : arm==='cli' ? 10 : 100
        runs.push({mode,round,arm,task,position:mode==='cold'?1:i+1,wall_ms:mode==='warm' ? 2*ms : ms,
          llm_turns:2,input_tokens:input+150,cached_input_tokens:cached+100,
          uncached_input_tokens:input-cached+50,output_tokens:20,
          exact:true,pass:true,used_expected_tool:true,status:'completed',
          http:task==='http'?{required:8,fetched:8}:task==='manual'?{required:1,fetched:1}:undefined,
          response_tokens:[{input,cached,output:10},{input:150,cached:100,output:10}]})
      }
    }
  }
  return {model:'gpt-6-astra',rounds:2,complete:true,runs}
}

test('transport totals use pooled wall time, include failed runs and preserve the first-token split',()=>{
  const report=fixture()
  Object.assign(report.runs[1],{used_expected_tool:false,pass:false})
  const text=transportReport(report)
  assert(text.includes('| cold | CLI | 5,050 | 1.09× | 20 | 2,600 | 1,000 | 10/10 | 9/10 | 9/10 |'))
  assert(text.includes('| warm | Baseline | 11,000 | 1.00× | 20 | 2,500 | 1,050 |'))
  assert(text.includes('| pdf | 1,100 | 1,010 (1.09×) | 1,100 (1.00×) | 4 / 4 / 4 | 500 / 520 / 590 | 210 / 200 / 300 | 2/2 · 1/2 · 2/2 |'))
  assert(text.includes('| 1 | CLI | 110 | +10 | 60 | +15 | 50 | -5 |'))
  assert(text.includes('| 2 | MCP | 145 | +45 | 45 | 0 | 100 | +45 |'))
  report.runs.reverse()
  assert.equal(transportReport(report),text)
})

test('transport matching rejects incomplete, duplicate and position-mismatched triples',()=>{
  const incomplete=fixture()
  incomplete.runs.pop()
  assert.throws(()=>transportReport(incomplete),/Unpaired/)
  const duplicate=fixture()
  duplicate.runs[4]=duplicate.runs[1]
  assert.throws(()=>transportReport(duplicate),/Duplicate run/)
  const mismatch=fixture()
  const warm=mismatch.runs.filter(r=>r.mode==='warm')
  warm[1].position=2
  warm[4].position=1
  assert.throws(()=>transportReport(mismatch),/Unmatched position/)
  const reused=fixture()
  for (const run of reused.runs.filter(r=>r.mode==='warm').slice(3,6)) run.position=1
  assert.throws(()=>transportReport(reused),/Duplicate position/)
  assert.throws(()=>verifyTransport({...fixture(),complete:false}),/Incomplete/)
  assert.throws(()=>verifyTransport({...fixture(),model:'other'}),/model/)
})

test('CLI-only reports require the pinned fixture, complete pairs and no MCP runs',()=>{
  const data=fixture()
  data.suite='vif-cli-v1'
  data.cmake_sha256=pinnedCmakeSha
  data.runs=data.runs.filter(r=>r.arm!=='mcp')
  const text=transportReport(data)
  assert.doesNotMatch(text,/MCP/)
  assert(text.includes('| pdf | 1,100 | 1,010 (1.09×) | 4 / 4 | 500 / 520 | 210 / 200 | 2/2 · 2/2 |'))
  assert.throws(()=>verifyTransport({...data,cmake_sha256:'other'}),/pinned/)
  assert.throws(()=>verifyTransport({...data,suite:'vif-transports-v1'}),/Unpaired/)
  const single={...data,model:'local-test',rounds:1,runs:data.runs.filter(r=>r.round===1)}
  const short=transportReport(single)
  assert.match(short,/One round with local-test/)
  assert.doesNotMatch(short,/both rounds/)
  for(const rounds of [0,11])assert.throws(()=>verifyTransport({...single,rounds}),/rounds/)
  data.runs[1].arm='mcp'
  assert.throws(()=>verifyTransport(data),/Unknown/)
  data.runs.pop()
  assert.throws(()=>verifyTransport(data),/Unpaired/)
})

test('transport verification rejects malformed usage and unsupported claims of passing',()=>{
  for (const changes of [{input_tokens:null},{uncached_input_tokens:70},{wall_ms:0},
    {response_tokens:[]},{output_tokens:1},{llm_turns:1},{exact:false},{status:'timeout'},
    {used_expected_tool:false},{pass:'yes'},{round:3},{position:0},{arm:'other'},{task:'other'}]) {
    const report=fixture()
    Object.assign(report.runs[0],changes)
    assert.throws(()=>verifyTransport(report),assert.AssertionError)
  }
  const wrong=fixture()
  wrong.runs[0].response_tokens[0].input++
  assert.throws(()=>transportReport(wrong),/Response input/)
  const missing=fixture()
  delete missing.runs.find(r=>r.task==='http').http
  assert.throws(()=>transportReport(missing),/Invalid pass/)
})

test('prefix probes compare the same setup and reject tool calls or missing arms',()=>{
  const trials={binary_sha256:'binary',model:'gpt-6-astra',effort:'low',codex:'cli',cli_hint:'hint'}
  const report={...trials,suite:'vif-prefix-v1',complete:true,rounds:2,runs:[]}
  for (const round of [1,2]) for (const [i,arm] of ['baseline','stub','original','mcp','cli'].entries()) {
    const input=100+i, cached=round===1?0:50
    report.runs.push({round,arm,pass:true,status:'completed',llm_turns:1,tool_calls:[],
      input_tokens:input,cached_input_tokens:cached,uncached_input_tokens:input-cached,
      response_tokens:[{input,cached}]})
  }
  assert.match(prefixReport(report,trials),/CLI hint \| 104 \/ 104 \| \+4 \/ \+4 \| 0 \/ 50 \| 104 \/ 54/)
  assert.throws(()=>prefixReport({...report,suite:'other'},trials),/complete prefix/)
  assert.throws(()=>prefixReport(report,{...trials,codex:'other'}),/Mismatched/)
  report.runs[1].tool_calls.push({tool:'shell'})
  assert.throws(()=>prefixReport(report,trials),/Invalid no-tool/)
  report.runs.pop()
  assert.throws(()=>prefixReport(report,trials),/complete prefix/)
})
