import assert from 'node:assert/strict'
import test from 'node:test'
import {renderTable, summarize} from './live_table.mjs'

const base = {
  status: 'completed', wall_ms: 10000, llm_turns: 5, input_tokens: 12400,
  cached_input_tokens: 7400, uncached_input_tokens: 5000, vif_calls: 0
}
const vif = {
  status: 'completed', wall_ms: 5000, llm_turns: 2, input_tokens: 8000,
  cached_input_tokens: 2000, uncached_input_tokens: 6000, vif_calls: 1
}
const first = {id: 'a', ts_ms: 1234, preview: 'Locate route', status: 'done', base, vif}
const second = {...first, id: 'b', ts_ms: 4321, preview: 'Find docs',
  base: {...base, wall_ms: 2000}, vif: {...vif, wall_ms: 4000}}

test('aggregate speedup uses cumulative durations, including slower pairs', () => {
  const totals = summarize([first, second])
  assert.equal(totals.pairs, 2)
  assert.equal(totals.speedup, 12000 / 9000)
  assert.equal(totals.time_saved_pct, 25)
  assert.deepEqual(totals.vif, {wall_ms: 9000, llm_turns: 4, input_tokens: 16000,
    cached_input_tokens: 4000, uncached_input_tokens: 12000})
  assert.equal(totals.base.uncached_input_tokens, 10000)
  assert.match(renderTable([second]), /100\.0% more time.*0\.50× Standard Codex\/Vif/)
})

test('only complete, correctly attributed pairs affect totals', () => {
  const excluded = ['pending', 'timeout', 'cancelled', 'error', 'incomplete', 'skipped (write)',
    'skipped (context)', 'skipped (private)', 'skipped (no vif)'].map(status => ({...first, status}))
  excluded.push({...first, base: null}, {...first, vif: undefined}, {...first, base: vif})
  for (const invalid of [{vif_calls: 0}, {status: 'failed'}, {wall_ms: 0}, {llm_turns: null},
    {input_tokens: null}, {cached_input_tokens: -1}, {uncached_input_tokens: 42}]) {
    excluded.push({...first, vif: {...vif, ...invalid}})
  }
  assert.deepEqual(summarize(excluded), summarize([]))
  assert.deepEqual(summarize([...excluded, first]), summarize([first]))
  const pending = renderTable([{...first, status: 'pending', base: null}, {...first, vif: base}])
  assert.match(pending, /0 paired prompts/)
  assert.match(pending, /5\.000\s+—.*pending/)
  assert.match(pending, /skipped \(no Vif\)/)
  assert.doesNotMatch(pending, /NaN|Infinity|×/)
  const web = renderTable([{...first, status: 'incomplete', vif: {...vif, web_calls: 1}}])
  assert.match(web, /5\.000\s+10\.000\s+—\s+5→2\s+12,400→8,000\s+incomplete/)
  assert.doesNotMatch(web, /×/)
})

test('wide display labels durations and shows Standard Codex → Vif deltas and extra costs', () => {
  const table = renderTable([first])
  assert.match(table, /^Standard Codex vs Vif.*1 paired prompt\b/)
  assert.match(table, /10\.000 s → 5\.000 s.*50\.0% less time.*2\.00×/)
  assert.match(table, /Turns 5 → 2 \(3 saved\)/)
  assert.match(table, /Input 12,400 → 8,000 \(4,400 saved\)/)
  assert.match(table, /Uncached 5,000 → 6,000 \(1,000 extra\)/)
  assert.match(table, /TIME\s+PROMPT\s+Vif s\s+Standard Codex s\s+SPEEDUP\s+TURNS\s+TOKENS\s+STATUS/)
  assert.match(table, /Locate route\s+5\.000\s+10\.000\s+2\.00×\s+5→2\s+12,400→8,000\s+done/)
  const [header, row] = table.split('\n').slice(-2)
  assert.equal(header.indexOf('PROMPT'), row.indexOf('Locate route'))
  assert.equal(header.indexOf('STATUS'), row.indexOf('done'))
})

test('recent limits only rows, and narrow screens preserve metrics without overflow', () => {
  const recent = renderTable([first, second], {recent: 1})
  assert.match(recent, /2 paired prompts/)
  assert.match(recent, /Find docs/)
  assert.doesNotMatch(recent, /Locate route/)
  assert.doesNotMatch(renderTable([first], {recent: 0}), /Locate route|PROMPT/)
  assert.match(renderTable([first], {width: 42}), /Vif 5\.000s  Standard Codex 10\.000s  2\.00×/)
  const skipped = {...first, status: 'skipped (write)', preview: 'long '.repeat(80), base: null}
  for (const width of [32, 40, 60, 80, 100, 120]) {
    const table = renderTable([first, skipped], {width})
    assert.ok(table.split('\n').every(line => line.length <= width), table)
    assert.match(table, /12,400→8,000/)
    assert.match(table, /skipped \(write\)/)
  }
})

test('the display never falls back to raw prompts or accepts terminal controls', () => {
  const record = {...first, prompt: 'PRIVATE', cwd: '/PRIVATE', command: 'echo PRIVATE',
    status: 'PRIVATE\n\x1b[2J', preview: 'Some\ntext \x1b[2J\u202e'}
  const table = renderTable([record, {...record, preview: null}])
  assert.doesNotMatch(table, /PRIVATE|\x1b|\u202e/)
  assert.match(table, /Some text.*incomplete/)
})

const unstyle = text => text.replace(/\x1b\[[0-9;]*m/g, '')

test('speedup thresholds use unrounded durations, with independent turn and token colors', () => {
  for (const [ms,color] of [[1050,32],[1049,33],[950,33],[949,31]]) {
    const row = {...first, base:{...base,wall_ms:ms},vif:{...vif,wall_ms:1000}}
    const text = renderTable([row],{color:true})
    assert.equal(unstyle(text),renderTable([row]))
    assert.match(text,/\x1b\[1mStandard Codex vs Vif/)
    assert.match(text,/\x1b\[36mWall time/)
    assert.match(text,/\x1b\[32m\s*5→2/)
    assert.match(text,/\x1b\[32m\s*12,400→8,000/)
    assert.match(text,/\x1b\[31m\s*\(1,000 extra\)/)
    assert.match(text,new RegExp('\\x1b\\['+color+'m\\s*done'))
    assert.match(text,new RegExp('\\x1b\\['+color+'m\\s*[0-9.]+×'))
  }
})

test('watch keeps a ticking footer and aligned columns at narrow, short and wide sizes', () => {
  const rows = ['done','skipped (write)','pending','replaying','timeout','failed'].map(status=>({...first,status}))
  const now = 1700000000000
  const options = {now,watch:true,color:true}
  const styled = renderTable(rows,options)
  assert.match(styled,/\x1b\[2m\s*skipped \(write\)/)
  assert.match(styled,/\x1b\[33m\s*⠋ pending/)
  assert.match(styled,/\x1b\[33m\s*⠋ replaying/)
  assert.match(styled,/\x1b\[31m\s*timeout/)
  assert.match(styled,/\x1b\[31m\s*failed/)
  assert.match(styled,/\x1b\[2m─/)
  const next = renderTable(rows,{...options,now:now+1000})
  assert.match(unstyle(next),/⠙ Live \d\d:\d\d:\d\d/)
  assert.notEqual(unstyle(next).split('\n').at(-1),unstyle(styled).split('\n').at(-1))
  for (const width of [32,40,50,51,72,80,88,100,120,220]) {
    const rendered = renderTable(rows,{...options,width,height:14})
    const plain = renderTable(rows,{...options,width,height:14,color:false})
    assert.equal(unstyle(rendered),plain)
    assert.doesNotMatch(plain,/\x1b/)
    assert(plain.split('\n').every(line=>line.length<=Math.min(width,120)))
    assert(plain.split('\n').length<=14)
    assert.match(plain.split('\n').at(-1),/Live .*Ctrl-C stops/)
  }
})
