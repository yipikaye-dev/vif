// End-to-end through a loopback echo provider. The timer in the log covers
// transformation, lookup and spill. Round-trip includes the two HTTP hops.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mockProxy,response} from './proxy_fixture.mjs'

const proxy=await mockProxy()
const median=a=>a.slice().sort((a,b)=>a-b)[Math.floor(a.length/2)]
const lines=(n,format)=>Array.from({length:n},(_,i)=>format(i+1)).join('\n')+'\n'
const pass=lines(2000,i=>'ok '+i+' - can issue report for project '+i)
const request=i=>'request='+i+' region=eu worker='+i%32+' event='+(i===1500?'ERROR timeout':'completed')+' duration_ms='+i%90
const fixtures={
  tests:pass+'# tests 2000\n# pass 2000\n# fail 0\n',
  failure:pass+'not ok 2001 - invalid region\nAssertionError: expected 400, received 500\n    at validate (src/api.ts:43:7)\n# fail 1\n',
  json:JSON.stringify({items:Array.from({length:2000},(_,i)=>({id:i,region:'us-west',status:i===1999?503:200,
    ...(i===1999?{error:'upstream unavailable'}:{})}))}),
  // Each line beginning with a diagnostic key is protected. Also measure
  // ordinary timestamped logs, where the one failure should stand out.
  requests:lines(2000,request),
  logs:lines(2000,i=>'2026-01-01T12:00:00Z '+request(i)),
  source:readFileSync(new URL('../native/execute.cpp',import.meta.url),'utf8')
}
try {
  console.log('11 pairs each, default proxy settings. Median milliseconds.')
  console.log('fixture   raw B    sent B    reduced    first ms    repeat ms    first HTTP ms')
  for(const [name,data] of Object.entries(fixtures)){
    let summary,first=[],cached=[],round=[],bytes
    for(let i=0;i<11;i++){
      // Distinct hashes avoid accidentally measuring an already-warm cache.
      const raw=data+' '.repeat(i)
      const body={input:[response(raw,name+'-'+i)]}
      const a=await proxy.post('/v1/responses',body)
      round.push(a.roundtrip_ms)
      const b=await proxy.post('/v1/responses',body)
      assert.equal(a.status,200)
      assert.equal(a.text,b.text)
      const [one,two]=proxy.stats().slice(-2)
      const text=JSON.parse(a.text).input[0].output
      if (name==='requests') {
        assert.equal(text,raw)
        assert.equal(one.replaced+two.replaced,0)
      } else {
        assert.deepEqual([one.cache_hits,two.cache_hits],[0,1])
        assert.ok(text.includes('[vif proxy:') && Buffer.byteLength(text)<=3072)
      }
      if(name==='failure')assert.ok(text.includes('AssertionError'))
      if(name==='json')assert.ok(text.includes('upstream unavailable'))
      if(name==='logs')assert.ok(text.includes('ERROR timeout'))
      if(!i){summary=one.compressed_bytes;bytes=one.raw_bytes}
      first.push(one.overhead_ms)
      cached.push(two.overhead_ms)
    }
    console.log([name.padEnd(9),String(bytes).padEnd(8),String(summary).padEnd(9),
      ((100*(1-summary/bytes)).toFixed(1)+'%').padEnd(10),
      ...[first,cached,round].map(xs=>median(xs).toFixed(3).padEnd(11))].join(' '))
  }
} finally {await proxy.close()}
