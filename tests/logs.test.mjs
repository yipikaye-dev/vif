import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {cliTimeout} from './mcp.mjs'

const binary = process.env.VIF_BIN || resolve(dirname(fileURLToPath(import.meta.url)), '../build/vif')
const root = mkdtempSync(join(tmpdir(), 'vif-logs-'))
after(() => rmSync(root, { recursive: true, force: true }))

function run(args) {
  const result = spawnSync(binary, ['code_query', '--root', root], {
    input: JSON.stringify({ op:'aggregate', ...args }), encoding:'utf8', timeout:cliTimeout(15000)
  })
  assert.ifError(result.error)
  return result
}

function query(args) {
  const { status, stdout, stderr } = run(args)
  assert.equal(status, 0, stderr)
  const budget = Math.min(args.max_bytes ?? 32768, 4 * (args.max_tokens ?? 8192))
  assert.ok(Buffer.byteLength(stdout.trimEnd()) <= budget)
  return JSON.parse(stdout)
}

const logfmt = [
  'level=error retry=true status=503 service="billing worker" id=req-A',
  'level=error retry=true status=503 service=cache id=req-B',
  'level=error retry=false status=503 service=cache id=req-C',
  'level=warning retry=true status=503 service=cache id=req-D',
  'level=error retry=true status=502 service=cache id=req-E'
]
const jsonl = [
  {level:'error', retry:true, status:503, service:'billing worker', id:'req-F'},
  {level:'error', retry:true, status:503, service:'search', id:'req-G'},
  {level:'error', retry:true, status:503, service:'billing worker', id:'req-H'},
  {level:'error', retry:false, status:503, service:'search', id:'req-I'}
].map(row=>JSON.stringify(row))
writeFileSync(join(root, 'events.log'), logfmt.join('\r\n')+'\r\n')
writeFileSync(join(root, 'events.jsonl'), jsonl.join('\n'))
const mixed = {
  paths:['events.log','events.jsonl'],
  where:{level:'error', retry:true, status:503},
  group_by:'service'
}

test('rank reports deterministic byte order and ties across the requested boundary', () => {
  const text = 'B\nZ\nc\nZ\na\nA\nB\nz'
  const ranked = top_k => query({text,top_k})
  const first = ranked(1)
  assert.equal(first.order,'count_desc,value_asc')
  assert.equal(first.tied_at_cutoff,true)
  assert.deepEqual(first.results,[{value:'B',count:2}])
  assert.equal(ranked(2).tied_at_cutoff,false)
  assert.equal(ranked(3).tied_at_cutoff,true)
  assert.equal(ranked(6).tied_at_cutoff,false)
  assert.equal(ranked(10).tied_at_cutoff,false)
  assert.deepEqual(ranked(6).results.map(x=>x.value),['B','Z','A','a','c','z'])
  const clipped=query({text:'A'.repeat(500)+'\nB',top_k:1,max_bytes:256})
  assert.equal(clipped.truncated,true)
  assert.equal(clipped.tied_at_cutoff,true)
})

test('unique_by takes the first eligible record across files and retains order in all modes', () => {
  writeFileSync(join(root,'ids.log'), [
    'id=7 env=test g=no','env=prod id=7','id=7 env=prod g=first',
    'env=prod g=skip','env=prod id="" g=skip',
    String.raw`env=prod id="a\"b" g="first"`
  ].join('\n'))
  writeFileSync(join(root,'ids.jsonl'), [
    {id:7,env:'prod',g:'later'},{id:'a"b',env:'prod',g:'later'},
    {id:null,env:'prod',g:'skip'},{id:{nested:1},env:'prod',g:'skip'},
    {id:'ok',env:'prod',g:'second'},{id:'ok',env:'prod',g:'later'}
  ].map(x=>JSON.stringify(x)).join('\n'))
  const args={paths:['ids.log','ids.jsonl'],where:{env:'prod'},unique_by:'id',group_by:'g'}
  const ranked=query(args)
  assert.equal(ranked.matches,3)
  assert.deepEqual(ranked.results,[{value:'first',count:2},{value:'second',count:1}])
  assert.deepEqual(query({...args,mode:'filter'}).results,['first','first','second'])
  assert.deepEqual(query({...args,mode:'dedupe'}).results,['first','second'])
  assert.equal(query({...args,mode:'count'}).matches,3)
  assert.equal(query({...args,mode:'count',paths:args.paths.slice().reverse()}).matches,3)
  assert.deepEqual(query({...args,mode:'filter',paths:args.paths.slice().reverse()}).results,
    ['later','later','second'])
  const text='id=x g=a\nid=x g=b\nid=x g=c\nid=y g=d'
  assert.deepEqual(query({text,pattern:'g=([b-d])',group:1,mode:'filter',unique_by:'id'}).results,['b','d'])
  assert.deepEqual(query({text,mode:'filter',unique_by:'id',group_by:'id'}).results,['x','y'])
  for(const unique_by of ['',42,'x'.repeat(257),['id']])
    assert.notEqual(run({text,unique_by}).status,0)
})

test('unique_by resolves duplicates across parallel shards before applying output limits', () => {
  const repeated = 'id=a g=later detail='+'x'.repeat(250)+'\n'
  writeFileSync(join(root,'spanning.log'),'id=a g=first\n'+repeated.repeat(28000)+'id=b g=last')
  const args={paths:['spanning.log'],unique_by:'id',group_by:'g',mode:'filter'}
  assert.deepEqual(query(args).results,['first','last'])
  const prefix=query({...args, limit:1})
  assert.deepEqual(prefix.results,['first'])
  assert.equal(prefix.matches,2)
  assert.equal(prefix.truncated,true)
})

test('all aggregate modes return bounded format and samples on misses, including unique_by', () => {
  const text='id=a level=ok\nid=b level=ok'
  for(const mode of ['rank','filter','dedupe','count']) {
    for(const miss of [{where:{level:'error'}},{group_by:'gone'},{pattern:'absent'},{unique_by:'missing'}]){
      const result=query({text,mode,...miss,max_bytes:256})
      assert.equal(result.matches,0)
      assert.equal(result.detected_format,'logfmt')
      assert.deepEqual(result.fields,['id','level'])
      assert.deepEqual(result.samples,text.split('\n'))
    }
    const empty=query({text:'',mode})
    assert.equal(empty.detected_format,'unknown')
    assert.deepEqual(empty.samples,[])
  }
})

test('logfmt and JSONL files share exact string, boolean and numeric predicates', () => {
  const ranked = query(mixed)
  assert.equal(ranked.files, 2)
  assert.equal(ranked.matches, 5)
  assert.equal(ranked.distinct, 3)
  assert.deepEqual(ranked.results, [
    {value:'billing worker',count:3}, {value:'cache',count:1}, {value:'search',count:1}
  ])
  const top = query({...mixed, mode:'rank', top_k:1})
  assert.deepEqual(top.results, ranked.results.slice(0,1))
  assert.equal(top.truncated, true)
  assert.deepEqual(query({...mixed, mode:'filter'}).results,
    ['billing worker','cache','billing worker','search','billing worker'])
  assert.deepEqual(query({...mixed, mode:'dedupe'}).results, ['billing worker','cache','search'])
  assert.equal(query({...mixed, mode:'count'}).matches, 5)
  const failures = {...mixed, where:{...mixed.where,retry:false}}
  assert.deepEqual(query({...failures, mode:'filter'}).results, ['cache','search'])
})

test('where alone preserves raw lines and group_by uses the value after the regex gate', () => {
  const text = logfmt.join('\n')
  const raw = query({text, where:{service:'billing worker'}, mode:'filter'})
  assert.deepEqual(raw.results, [logfmt[0]])
  const gated = query({...mixed, pattern:'req-(B|C|H)', mode:'filter'})
  assert.deepEqual(gated.results, ['cache','billing worker'])
  assert.equal(gated.matches, 2)
  const grouped = query({text,group_by:'service'})
  assert.deepEqual(grouped.results, [{value:'cache',count:4},{value:'billing worker',count:1}])
})

test('numeric ranges include both endpoints, and inequalities compare numbers', () => {
  const text = [
    'ms=9 id=low', '{"ms":10,"id":"start"}', 'ms=10.5 id=middle',
    '{"ms":11,"id":"end"}', 'ms=100 id=high', 'ms=invalid id=bad', 'id=missing'
  ].join('\n')
  const values = ms => query({text, where:{ms}, group_by:'id', mode:'filter'}).results
  assert.deepEqual(values([10,11]), ['start','middle','end'])
  assert.deepEqual(values('>=10.5'), ['middle','end','high'])
  assert.deepEqual(values('>11'), ['high'])
  assert.deepEqual(values('<=10'), ['low','start'])
  assert.deepEqual(values('<10.5'), ['low','start'])
})

test('quoted logfmt fields and JSON escapes are decoded, malformed and incomplete rows skipped', () => {
  const text = [
    'msg="key=value not a field" service="edge api"',
    String.raw`{"msg":"key=value not a field","service":"edge\u0020api"}`,
    String.raw`{"msg":"key=value not a field","service":"say \"ok\"\nC:\\tmp"}`,
    'msg="key=value not a field" service="unfinished',
    '{"msg":"key=value not a field","service":"invalid"',
    'msg="key=value not a field"',
    '{"service":"missing msg"}',
    'not a record'
  ].join('\n')
  const rows = query({text,where:{msg:'key=value not a field'},group_by:'service',mode:'filter'})
  assert.deepEqual(rows.results, ['edge api','edge api','say "ok"\nC:\\tmp'])
  assert.equal(rows.matches, 3)
  assert.equal(query({text,where:{key:'value'},mode:'count'}).matches, 0)
})

test('rejects invalid selectors, malformed conditions and competing captures', () => {
  const bad = [
    {group_by:''}, {group_by:['service']}, {group_by:42},
    {pattern:'(.*)', group:1, group_by:'service'},
    {where:null}, {where:[]}, {where:'status=503'}, {where:{status:{min:500}}},
    {where:{status:[500]}}, {where:{status:[500,501,502]}},
    {where:{status:['x',599]}}, {where:{status:[599,500]}}
  ]
  for (const args of bad) {
    const {status} = run({text:logfmt[0], ...args})
    assert.notEqual(status, 0, JSON.stringify(args))
  }
})

test('single large file counts rows spanning parallel partitions and a final unterminated line', () => {
  const pad = 'x'.repeat(311)
  const block = [
    'status=500 service=web detail='+pad,
    '{"status":503,"service":"worker","detail":"'+pad+'"}',
    'status=200 service=ignored detail='+pad,
    'status=599 service=web detail='+pad
  ].join('\n')+'\n'
  const copies = Math.floor(16 * 1024 * 1024 / Buffer.byteLength(block)) + 1
  writeFileSync(join(root,'large.log'), block.repeat(copies)+'status=504 service=tail')
  const result = query({paths:['large.log'], where:{status:[500,599]}, group_by:'service'})
  assert.equal(result.matches, 3*copies+1)
  assert.equal(result.distinct, 3)
  assert.deepEqual(result.results, [
    {value:'web',count:2*copies}, {value:'worker',count:copies}, {value:'tail',count:1}
  ])
  assert.equal(result.truncated, false)
})

test('integer comparisons preserve adjacent 64-bit IDs, including JSONL and negative values', () => {
  const text = [
    'id=9007199254740992 name=a', '{"id":9007199254740993,"name":"b"}',
    'id=18446744073709551615 name=c','id=-9007199254740993 name=d','id=-9007199254740992 name=e'
  ].join('\n')
  const values = id => query({text, where:{id}, group_by:'name', mode:'filter'}).results
  assert.deepEqual(values(2**53), ['a'])
  assert.deepEqual(values([0,2**53]), ['a'])
  assert.deepEqual(values('>=9007199254740993'), ['b','c'])
  assert.deepEqual(values('>18446744073709551614'), ['c'])
  assert.deepEqual(values('<-9007199254740992'), ['d'])
})

test('exact JSON values retain their types, logfmt accepts comparison-like placeholders', () => {
  const text = [
    '{"x":true}', '{"x":"true"}', '{"x":503}', '{"x":"503"}', 'x=<missing>',
    '{"nested":{"x":503}}', '{"x":[503]}', '{"x":null}'
  ].join('\n')
  const values = x => query({text, where:{x}, mode:'filter'}).results
  assert.deepEqual(values(true), ['{"x":true}'])
  assert.deepEqual(values('true'), ['{"x":"true"}'])
  assert.deepEqual(values(503), ['{"x":503}'])
  assert.deepEqual(values('503'), ['{"x":"503"}'])
  assert.deepEqual(values('<missing>'), ['x=<missing>'])
})

test('zero matches report the input fields and original sample lines without another read', () => {
  const text = logfmt.join('\n')
  for (const rule of [{where:{region:'eu'}}, {group_by:'unknown'}, {pattern:'nothing'}]) {
    const result = query({text,...rule})
    assert.equal(result.detected_format,'logfmt')
    assert.equal(result.matches,0)
    assert.deepEqual(result.fields, ['id','level','retry','service','status'])
    assert.deepEqual(result.samples,logfmt.slice(0,2))
    assert.deepEqual(result.results,[])
  }
  const json = query({text:jsonl.join('\n'), where:{status:404}})
  assert.equal(json.detected_format,'jsonl')
  assert.deepEqual(json.samples,jsonl.slice(0,2))
  assert(json.fields.includes('status'))
  assert.equal(query(mixed).samples,undefined)
  const success = query({...mixed, include_schema:true})
  assert.equal(success.detected_format,'mixed')
  assert.deepEqual(success.results,query(mixed).results)
  assert.deepEqual(success.samples,logfmt.slice(0,2))
  const empty = query({text:'',pattern:'x'})
  assert.deepEqual(empty.fields,[])
  assert.deepEqual(empty.samples,[])
})

test('optional field hints never displace matching rows under a tight budget', () => {
  const args = {
    max_bytes:256, group_by:'service',
    text:'service=customer-billing-gateway status=503 latency=900'
  }
  for (const mode of ['rank','dedupe','filter']) {
    const expected = query({...args,mode})
    const actual = query({...args,mode,include_schema:true})
    assert.equal(expected.results.length,1)
    assert.deepEqual(actual.results,expected.results)
    assert.equal(actual.detected_format,'logfmt')
    assert.equal(actual.truncated,true)
  }
})

test('field hints share the byte ceiling with escaped input and filter results', () => {
  const text = ['msg="😊" field=ok '+('🎵'.repeat(2048)), 'msg=second field=x'].join('\n')
  const got = query({text, group_by:'field', mode:'filter', include_schema:true, max_bytes:256})
  assert.equal(got.truncated,true)
  assert(!JSON.stringify(got).includes('�'))
  assert.deepEqual(got.results,['ok','x'])
  const unstructured = query({text:'plain\ntext',pattern:'missing'})
  assert.equal(unstructured.detected_format,'text')
  assert.deepEqual(unstructured.samples,['plain','text'])
  assert.notEqual(run({text,include_schema:1}).status,0)
})
