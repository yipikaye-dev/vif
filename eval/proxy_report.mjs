// Print Markdown from a completed comparison. Count every paid trial, including
// wrong answers. Incomplete/invalid accounting is a hard error, never a zero.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const sum = (rows, key) => rows.reduce((n,row) => {
  assert(Number.isSafeInteger(row[key]) && row[key]>=0, 'Missing or invalid '+key)
  return n + row[key]
},0)

export function totals(rows) {
  const input=sum(rows,'input_tokens'), cached=sum(rows,'cached_input_tokens')
  assert(input>0 && cached<=input)
  for (const row of rows) {
    assert.equal(row.responses.length,row.llm_turns)
    assert.equal(sum(row.responses,'input'),row.input_tokens)
    assert.equal(sum(row.responses,'cached'),row.cached_input_tokens)
    assert.equal(row.uncached_input_tokens,row.input_tokens-row.cached_input_tokens)
    if(row.arm==='proxy') {
      assert(row.proxy?.requests>0)
      if(row.proxy.request_us) {
        assert.equal(row.proxy.request_us.length,row.proxy.requests)
        assert.equal(row.proxy.request_us.reduce((a,b)=>a+b,0),row.proxy.transform_us)
      }
    }
  }
  return {
    seconds:(sum(rows,'wall_ms')/1000).toFixed(3), turns:sum(rows,'llm_turns'),
    input, cached, rate:(100*cached/input).toFixed(1)+'%', uncached:input-cached,
    pass:rows.filter(x=>x.pass).length+'/'+rows.length
  }
}

export function table({trials}) {
  const tasks = [...new Set(trials.map(x=>x.task))]
  const lines = ['| Task | Transport | Seconds | Turns | Input | Cached | Cache share | Uncached | Passed |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|']
  for(const task of [...tasks,null]) {
    const rows=trials.filter(r=>!task || r.task===task)
    if (task) assert.deepEqual(rows.map(r=>[r.round,r.arm]),[[1,'direct'],[1,'proxy'],[2,'proxy'],[2,'direct']])
    for(const arm of ['direct','proxy']) {
      const stats=totals(rows.filter(r=>r.arm===arm))
      lines.push('| '+[task??'Total',arm,...Object.values(stats)].join(' | ')+' |')
    }
  }
  const p=trials.filter(r=>r.arm==='proxy').map(r=>r.proxy)
  const n=sum(p,'requests'), us=sum(p,'transform_us')
  const raw=sum(p,'raw_bytes'), sent=sum(p,'compressed_bytes')
  lines.push('', n+' requests, '+sum(p,'errors')+' transformation errors. '+raw+' → '+sent+
    ' tool bytes ('+(100-100*sent/raw).toFixed(1)+'% smaller). '+sum(p,'memo_hits')+' local hits, '+
    sum(p,'replaced')+' compressed, '+sum(p,'tool_outputs')+' total tool outputs. '+
    (us/1000).toFixed(3)+' ms total transformation time, '+(us/1000/n).toFixed(3)+' ms mean.')
  return lines.join('\n')
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length,3,'Usage: node eval/proxy_report.mjs RESULTS.json')
  console.log(table(JSON.parse(readFileSync(process.argv[2],'utf8'))))
}
