import assert from 'node:assert/strict'
import {test} from 'node:test'
import {config,Metrics} from './agent.mjs'
import {plan,probeDebug,proxyUsage,schedule} from './v04_bench.mjs'

test('offline proxy evidence probe returns only four field presence flags',async ()=>{
  const fields=await probeDebug()
  assert.deepEqual(Object.keys(fields),['requestID','component','line','seconds'])
  assert.ok(Object.values(fields).every(v=>typeof v==='boolean'))
  assert.ok(fields.requestID && fields.component && fields.line && fields.seconds)
})

test('v0.4 pairs every arm and reverses the order within each task',()=>{
  const tasks=['repair','repo','incidents','http','debug']
  const trials=schedule(tasks)
  assert.equal(trials.length,30)
  for (const task of tasks) {
    const groups=[1,2].map(round=>trials.filter(t=>t.task===task && t.round===round).map(t=>t.arm))
    assert.deepEqual(groups[0],groups[1].reverse())
    assert.deepEqual(groups[0].sort(),['cli','proxy','standard'])
  }
  assert.equal(new Set(trials.filter((t,i)=>i%3===0).map(t=>t.arm)).size,3)
})

test('only the two CLI arms receive the CLI path and identical instructions',()=>{
  const bin='/trial/bin',server={base:'http://127.0.0.1:3456'}
  const [baseline,cli,proxy]=['standard','cli','proxy'].map(arm=>plan(arm,{pages:{}},server,bin))
  assert.equal(baseline.path.split(':').includes(bin),false)
  assert.doesNotMatch(baseline.instructions,/vif/)
  assert.deepEqual(cli,proxy)
  assert.equal(cli.path.split(':')[0],bin)
  assert.match(cli.instructions,/vif pack/)
  for (const comparison of [baseline,cli,proxy]) {
    const standard=comparison===baseline
    const settings=config('/codex',bin+'/vif','/trial/work',standard?'baseline':'cli',null,false,false,
      {root:'/trial/home',auth:'/provider/key',effort:'low',comparison})
    assert.match(settings,/hooks=false/)
    assert.doesNotMatch(settings,/mcp_servers/)
    assert.equal(settings.includes('VIF_ROUTE_BYPASS="1"'),standard)
    assert.match(settings,/VIF_FIXTURE_PORT="3456"/)
    assert.match(settings,/domains=\{"127.0.0.1"="allow"\}/)
    assert.match(settings,/"\/provider\/key"="deny"/)
  }
  assert.equal(plan('proxy',{},server,bin).http,false)
})

test('provider billing is available only with complete coverage, including real zeroes',()=>{
  const row={tool_outputs:2,replaced:1,cache_hits:1,raw_bytes:5000,compressed_bytes:1000,elapsed_us:16,ok:true}
  assert.equal(proxyUsage([]).cost,null)
  assert.equal(proxyUsage([{...row,cost:0}]).cost,0)
  const priced={...row,cost:0.03}
  assert.equal(proxyUsage([priced],2).cost,null)
  assert.equal(proxyUsage([priced],2).proxy.reported_cost,0.03)
  const mixed=proxyUsage([row,priced])
  assert.equal(mixed.cost,null)
  assert.equal(mixed.proxy.reported_cost,0.03)
  assert.equal(mixed.proxy.priced_requests,1)
  assert.equal(mixed.proxy.requests,2)
  assert.equal(mixed.proxy.raw_bytes,10000)
  assert.equal(proxyUsage([priced,priced]).cost,0.06)
})

test('repair instrumentation recognizes pack and check without retaining command arguments',()=>{
  const stats=new Metrics()
  for (const cmd of ['vif pack "private fixture"','vif check -- node --test private.mjs'])
    stats.accept({method:'item/completed',params:{item:{type:'commandExecution',
      command:cmd,exitCode:0,aggregatedOutput:'private result'}}})
  assert.deepEqual(stats.calls.map(c=>c.cli),['pack','check'])
  assert.doesNotMatch(JSON.stringify(stats.calls),/private/)
})
