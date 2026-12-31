// Usage: VIF_BIN=build/vif node eval/log-throughput.mjs
// Each timed observation is one complete resident MCP tools/call round trip.
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir, cpus, platform} from 'node:os'
import {server} from '../tests/mcp.mjs'

const root = mkdtempSync(join(tmpdir(), 'vif-throughput-'))
let close
try {
  const s = server({after: fn => { close = fn }}, root)
  await s.call('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'bench',version:'1'}})
  s.send({jsonrpc:'2.0',method:'notifications/initialized'})
  for (const format of ['logfmt','jsonl']) {
    let block = ''
    const counts = new Map()
    for (let i=0; i<4096; ++i) {
      const row = {
        req:i, env:i%5 ? 'prod':'dev', region:i%3 ? 'us':'eu', status:[200,404,500,503][i%4],
        service:['mail','payments','jobs','search','web'][Math.floor(i/7)%5],
        elapsed_ms:i%997, event:'request_completed'
      }
      block += (format==='jsonl' ? JSON.stringify(row) :
        Object.entries(row).map(([k,v])=>k+'='+v).join(' '))+'\n'
      if (row.env==='prod' && row.region==='us' && row.status>=500)
        counts.set(row.service, (counts.get(row.service) ?? 0)+1)
    }
    const copies = Math.ceil(52*1024*1024 / block.length)
    writeFileSync(join(root, format), block.repeat(copies))
    const expected = Array.from(counts, ([value,n])=>({value,count:n*copies}))
      .sort((a,b)=>b.count-a.count || a.value.localeCompare(b.value))
    const args = {op:'aggregate',paths:[format],where:{env:'prod',region:'us',status:[500,599]},group_by:'service',top_k:5}
    const ms = []
    for (let trial=0;trial<8;++trial) {
      const start = performance.now()
      const result = await s.query('code_query', args)
      ms.push(Number((performance.now()-start).toFixed(3)))
      assert.equal(result.truncated, false)
      assert.deepEqual(result.results, expected)
      assert.equal(result.matches, expected.reduce((sum,item)=>sum+item.count,0))
    }
    const sorted = ms.slice(1).sort((a,b)=>a-b)
    console.log(JSON.stringify({os:platform(),cpu:cpus()[0].model,format,bytes:block.length*copies,
      rows:copies*4096,first_ms:ms[0],median_ms:sorted[3],warm_ms:ms.slice(1)}))
  }
} finally {
  try { await close?.() } finally { rmSync(root, {recursive:true,force:true}) }
}
