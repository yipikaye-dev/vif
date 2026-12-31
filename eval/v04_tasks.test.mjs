import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { answerChecks, outputSchemas, v04Tasks } from './v04_tasks.mjs'
import {schedule} from './v04_bench.mjs'

const cases = v04Tasks('http://127.0.0.1:4170')
test('all 24 structured trials constrain shape without giving away answers or changing repair',()=>{
  assert.deepEqual(Object.keys(outputSchemas),['repo','incidents','http','debug'])
  let structured=0
  for (const {task} of schedule(Object.keys(cases))) {
    const {outputSchema:s,expected}=cases[task]
    if (task==='repair') {
      assert.ok(!Object.hasOwn(cases[task],'outputSchema'))
      continue
    }
    structured++
    assert.equal(s,outputSchemas[task])
    assert.equal(s.type,'object')
    assert.equal(s.additionalProperties,false)
    assert.deepEqual(s.required,Object.keys(expected))
    assert.deepEqual(Object.keys(s.properties),s.required)
    assert.doesNotMatch(JSON.stringify(s),/"(?:enum|const|default|examples)":/)
    for (const [name,value] of Object.entries(expected)) {
      const spec=s.properties[name]
      if (!Array.isArray(value)) assert.deepEqual(spec,{type:typeof value})
      else {
        assert.equal(spec.type,'array')
        assert.equal(spec.minItems,5)
        assert.equal(spec.maxItems,5)
        assert.equal(spec.items.type,'array')
        assert.equal(spec.items.minItems,2)
        assert.equal(spec.items.maxItems,2)
        assert.deepEqual(spec.items.items.anyOf,[{type:'string'},{type:'number'}])
      }
    }
  }
  assert.equal(structured,24)
})
function project(t, task) {
  const dir = mkdtempSync(join(tmpdir(),'vif-v04-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  for (const [name,text] of Object.entries(task.files)) writeFileSync(join(dir,name),text)
  return dir
}
const event = (command, exitCode, aggregatedOutput) => ({type:'commandExecution',command,exitCode,aggregatedOutput})

test('per-field diagnostics distinguish missing, mistyped and extra keys without storing model text',()=>{
  const answer='{"requestID":"tx719","line":"83","seconds":37,"private-key":"private-value"}'
  const checks=answerChecks(answer,cases.debug.expected)
  assert.deepEqual(checks,{json_object:true,extra_keys:true,fields:{
    requestID:{present:true,match:true}, component:{present:false,match:false},
    line:{present:true,match:false}, seconds:{present:true,match:true}
  }})
  assert.doesNotMatch(JSON.stringify(checks),/private|tx719|dispatch|83|37/)
  for (const answer of ['unparseable','null','[]','42','"text"']) {
    const check=answerChecks(answer,cases.debug.expected)
    assert.equal(check.json_object,false)
    assert.ok(Object.values(check.fields).every(field=>!field.present && !field.match))
  }
  assert.equal(answerChecks('anything',cases.repair.expected),undefined)
})

test('diagnostics track strict object scores including nested log counts and order',()=>{
  for (const task of [cases.repo,cases.incidents,cases.http,cases.debug]) {
    const checks=answerChecks(JSON.stringify(task.expected),task.expected)
    assert.equal(checks.json_object,true)
    assert.equal(checks.extra_keys,false)
    assert.deepEqual(Object.keys(checks.fields),Object.keys(task.expected))
    assert.ok(Object.values(checks.fields).every(field=>field.present && field.match))
  }
  const {expected}=cases.incidents
  const answer=JSON.stringify({top:[...expected.top].reverse()})
  assert.deepEqual(answerChecks(answer,expected).fields.top,{present:true,match:false})
  assert.equal(cases.incidents.verify({answer}),false)
})

test('v0.4 uses arm-neutral prompts, fixed fixtures and strict JSON scores',()=>{
  assert.deepEqual(Object.keys(cases),['repair','repo','incidents','http','debug'])
  assert.deepEqual(Object.keys(cases).filter(n=>cases[n].write),['repair'])
  for (const task of Object.values(cases)) assert.doesNotMatch(task.prompt,/web_query|vif|MCP|shell networking/i)
  for (const task of [cases.http,cases.incidents,cases.repo]) {
    assert.ok(task.verify({answer:JSON.stringify(task.expected)}))
    assert.ok(!task.verify({answer:JSON.stringify({...task.expected,extra:true})}))
    assert.ok(!task.verify({answer:'incomplete'}))
  }
  assert.equal(Object.keys(cases.http.pages).length,8)
  assert.deepEqual(cases.http.files,{})
  assert.equal(cases.http.delay,80)
  assert.equal(Object.values(cases.incidents.files).reduce((n,file)=>n+file.split('\n').length-1,0),64000)
})

for (const compact of [false,true]) test('repair requires exact source and failed then passing suite '+(compact?'via check':'via node'),t=>{
  const task=cases.repair, dir=project(t,task), evidence=task.observe()
  const stats={calls:[{ok:false},{ok:true}]}
  const cmd=(compact?'vif check -- ':'')+'node --test --test-reporter=spec queue.test.mjs'
  const good=event(cmd,0,compact?'PASS (exit 0, 0.41s) — 201 passed':'ℹ pass 201\nℹ fail 0')
  evidence.accept(good)
  evidence.accept(event(cmd,1,'HTTP 400\nHTTP 500'))
  assert.deepEqual(evidence.flags,{reproduced:true,reran:false})
  evidence.accept(good)
  assert.equal(evidence.flags.reran,true)
  assert.equal(task.observe().flags.reran,false)
  writeFileSync(join(dir,'retry.mjs'),task.files['retry.mjs'].replace('> 500','>= 500'))
  assert.ok(!task.verify(stats,dir,evidence))
  writeFileSync(join(dir,'queue.mjs'),task.files['queue.mjs'].replace('<= 400','< 400'))
  assert.ok(task.verify(stats,dir,evidence))
  assert.ok(!task.verify(stats,dir,task.observe()))
  rmSync(join(dir,'queue.test.mjs'))
  symlinkSync('queue.mjs',join(dir,'queue.test.mjs'))
  assert.ok(!task.verify(stats,dir,evidence))
})

test('debug produces two oversized responses and requires ordered evidence plus exact typed fields',t=>{
  const task=cases.debug, dir=project(t,task), evidence=task.observe()
  // Execute only the static, trusted fixture shipped with the evaluator.
  function run(...args) {
    const result=spawnSync(process.execPath,args,{cwd:dir,encoding:'utf8',timeout:10000})
    assert.ok(Buffer.byteLength(result.stdout)>8192)
    return event(['node',...args],result.status,result.stdout)
  }
  const error=run('diagnose.mjs'), schema=run('schema.mjs','dispatch')
  const stats={answer:'{"requestID":"tx719","component":"dispatch","line":83,"seconds":37}'}
  assert.match(error.aggregatedOutput,/ERROR request=tx719 component=dispatch/)
  assert.match(error.aggregatedOutput,/delivery\.py", line 83/)
  assert.equal(JSON.parse(schema.aggregatedOutput).paths['/jobs'].post.responses['429'].headers['Retry-After'].schema.default,37)
  evidence.accept(schema)
  evidence.accept(error)
  assert.ok(!task.verify(stats,dir,evidence))
  evidence.accept(schema)
  assert.ok(task.verify(stats,dir,evidence))
  assert.ok(!task.verify({answer:stats.answer.replace('37','"37"')},dir,evidence))
})
