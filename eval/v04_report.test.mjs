import test from 'node:test'
import assert from 'node:assert/strict'
import {report} from './v04_report.mjs'

function fixture() {
  const trials=[]
  for (const round of [1,2]) {
    const reversed=round===2
    const arms=['standard','cli','proxy']
    for (const arm of reversed?arms.reverse():arms) {
      const proxy=arm==='proxy'
      const standard=arm==='standard'
      const input=standard?(reversed?300:100):100
      trials.push({
        round,task:'repair',arm,status:'completed',pass:true,score:'1/1',
        wall_ms:standard?(reversed?950:1050):proxy?(reversed?1200:700):1000,
        llm_turns:2,input_tokens:input,cached_input_tokens:reversed?75:25,
        tools:standard?{shell:2}:{pack:1,check:1},
        ...(proxy&&{cost:0.001,proxy:{requests:2,replaced:3,tool_outputs:4,
          raw_bytes:3000,compressed_bytes:500,memo_hits:2,transform_us:333,errors:0}})
      })
    }
  }
  return {tasks:['repair'],rounds:2,model:'test',trials}
}

test('benchmark titles use the recorded binary version',()=>{
  for (const version of ['0.4.0','0.4.1']) {
    const text=report({...fixture(),vif:'vif '+version})
    assert.equal(text.split('\n')[0],'# Vif '+version+' end-to-end benchmark')
  }
})

test('v0.4 sums weighted input, KV and wall time while matching reversed trials by task and round',()=>{
  const text=report(fixture())
  assert.ok(text.includes('| Standard Codex | 2.000 | — | 4 | 400 | 300 | 25.0% | — | 2/2 | — |'))
  assert.ok(text.includes('| Vif CLI | 2.000 | 1.00× | 4 | 200 (-50.0%) | 100 (-66.7%) | 50.0% | — | 2/2 | 1/1/0/0 |'))
  assert.ok(text.includes('| CLI + proxy | 1.900 | 1.05× | 4 | 200 (-50.0%) | 100 (-66.7%) | 50.0% | $0.002000 | 2/2 | 1/0/1/0 |'))
  assert.ok(text.includes('| 1 | repair | Vif CLI | 1.000 | 1.05× | 2 | 100 (0.0%) | 75 (0.0%) | 25.0% | — | win | 1/1 | pack ×1, check ×1 |'))
  assert.ok(text.includes('| 2 | repair | Vif CLI | 1.000 | 0.95× |'))
  assert.ok(text.includes('| 2 | repair | CLI + proxy | 1.200 | 0.79× |'))
  assert.ok(text.indexOf('| 2 | repair | CLI + proxy') < text.indexOf('| 2 | repair | Standard Codex'))
  assert.ok(text.includes('| All | 4 | 6,000 | 1,000 | 6 / 8 | 4 | 0.666 | 0 |'))
})

test('failed attempts count toward raw time and score and cannot win a comparison',()=>{
  const data=fixture()
  Object.assign(data.trials[2],{pass:false,score:'0/1',status:'timeout',error:'private message'})
  const text=report(data)
  assert.ok(text.includes('| CLI + proxy | 1.900 |'))
  assert.ok(text.includes('| 1/2 | 0/0/1/1 |'))
  assert.ok(text.includes('| unscored | 0/1 timeout |'))
  assert.match(text,/When all three answers passed/)
  const matched=text.split('## When all three answers passed')[1].split('## Task totals')[0]
  assert.match(matched,/Standard Codex \| 0\.950 \|/)
  assert.match(matched,/CLI \+ proxy \| 1\.200 \|/)
  assert.doesNotMatch(matched,/1\.900/)
  assert.doesNotMatch(text,/private message/)
})

test('missing measurements and trials leave unavailable totals blank',()=>{
  const data=fixture()
  data.trials.pop()
  Object.assign(data.trials[3],{cost:null,input_tokens:null,cached_input_tokens:null})
  const text=report(data)
  assert.match(text,/5 of 6 scheduled trials/)
  assert.match(text,/missing \|/)
  assert.ok(text.includes('| CLI + proxy | 1.900 | — | 4 | — | — | — | — | 2/2 | 1/0/0/1 |'))
  assert.doesNotMatch(text,/NaN|Infinity|\$0\.000000/)
})

test('task totals and deltas use their own baselines, including increases and zero cost',()=>{
  const data=fixture()
  data.tasks.push('debug')
  const other=data.trials.map(t=>({...t,task:'debug',input_tokens:t.arm==='standard'?100:150,cost:0,cached_input_tokens:0}))
  const text=report({...data,trials:[...data.trials,...other]})
  assert.ok(text.includes('| debug | Vif CLI | 2.000 | 1.00× | 4 | 300 (+50.0%) | 300 (+50.0%) | 0.0% | $0.000000 |'))
  assert.ok(text.includes('| All | 8 | 12,000 | 2,000 | 12 / 16 | 8 | 1.332 | 0 |'))
  assert.ok(text.includes('| 2 | debug | CLI + proxy | 1.200 | 0.79× | 2 | 150 (+50.0%) |'))
})

test('duplicate slots, inconsistent token accounting and false scores are rejected',()=>{
  const data=fixture()
  assert.throws(()=>report({...data,trials:[...data.trials,...data.trials]}),/Duplicate trial/)
  for (const [field,value] of [['cached_input_tokens',101],['uncached_input_tokens',20],['score','0/1'],['cost',-1]]) {
    const bad=fixture()
    bad.trials[0][field]=value
    assert.throws(()=>report(bad))
  }
})

test('schema reports require matching constraints across arms and leave archived runs unchanged',()=>{
  const data=fixture()
  assert.doesNotMatch(report(data),/output-schema/)
  data.tasks.push('debug')
  data.output_schemas={debug:{type:'object'}}
  for (const row of data.trials) row.output_schema=null
  data.trials.push(...data.trials.map(t=>({...t,task:'debug',output_schema:'debug'})))
  assert.match(report(data),/structured task \(6 trials\).*--output-schema/)
  data.trials.at(-1).output_schema=null
  assert.throws(()=>report(data),/Inconsistent output schema/)
  delete data.output_schemas.debug
  assert.throws(()=>report(data),/shared output schema/)
})

test('partial provider pricing remains visible without claiming a complete cost',()=>{
  const data=fixture()
  for (const t of data.trials.filter(t=>t.arm==='proxy')) {
    t.cost=null
    Object.assign(t.proxy,t.round===1?{priced_requests:1,reported_cost:0.0025}:{priced_requests:0,reported_cost:null})
  }
  const text=report(data)
  assert.ok(text.includes('| All | 4 | 6,000 | 1,000 | 6 / 8 | 4 | 0.666 | 0 | 1 | $0.002500 |'))
  assert.ok(text.includes('| 50.0% | — | 2/2 | 1/0/1/0 |'))
})

test('fewer proxy events than Codex model responses makes the price a subtotal',()=>{
  const data=fixture()
  const row=data.trials.find(t=>t.arm==='proxy')
  Object.assign(row.proxy,{requests:1,priced_requests:1,reported_cost:0.001})
  const text=report(data)
  assert.match(text,/repair round 1 \(1 logged request for 2 model responses\)/)
  assert.match(text,/CLI \+ proxy \| 1\.900 .*50\.0% \| — \| 2\/2/)
  assert.match(text,/\$0\.001000/)
  assert.equal(row.cost,0.001)
})

test('the report links the actual ledger and identifies missed checks without exposing answers',()=>{
  const data=fixture()
  Object.assign(data.trials[1],{status:'completed',pass:false,score:'0/1',shell_calls:1,
    answer:'private answer',answer_checks:{json_object:true,extra_keys:true,fields:{
      line:{present:false,match:false},seconds:{present:true,match:false},component:{present:true,match:true}
    }}})
  const text=report(data,'/tmp/sessions/repeat trial.json')
  assert.ok(text.includes('[Raw results](repeat%20trial.json)'))
  assert.match(text,/Extra keys · Missing line · Wrong value or type for seconds/)
  assert.doesNotMatch(text,/component|private answer|tmp\/sessions/)
  data.trials[1].answer_checks.json_object=false
  assert.match(report(data),/Expected a JSON object/)
})
