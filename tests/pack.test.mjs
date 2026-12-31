import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fixtures} from '../eval/proxy_workloads.mjs'
import {binary, server} from './mcp.mjs'

function project(t, files, env={}) {
  const root=mkdtempSync(join(tmpdir(),'vif pack '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for (const [name, text] of Object.entries(files)) {
    const path=join(root,name)
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,text)
  }
  const run=(...args)=>execFileSync(binary,['pack','--root',root,...args],
    {encoding:'utf8',stdio:'pipe',env:{...process.env,VIF_LOG:undefined,...env}})
  return {root,run,query:(...args)=>JSON.parse(run(...args,'--json'))}
}

test('pack resolves incoming references and test aliases and retains exact numbered source',t=>{
  const files={
    'src/quota.ts':'export function limitBurst(n) {\n  return n > 7\n}\n',
    'src/api.ts':"import { limitBurst as capped } from './quota'\nexport function serve(n) {\n  return capped(n)\n}\n",
    'src/index.ts':"export { limitBurst } from './quota'\n",
    'tests/api.test.ts':"import { serve } from '../src/api'\nit('rejects traffic', () => expect(serve(8)).toBe(true))\n"
  }
  const {run,query}=project(t,files)
  const goal='Where does limitBurst reject traffic?'
  const text=run(goal)
  assert.match(text,/^src\/quota.ts:1-3 \[definition\]\nexport function limitBurst/)
  assert.match(text,/src\/api.ts:1-4 \[caller\]\nimport .* as capped/)
  assert.match(text,/\[test\]\n.*\nit\('rejects traffic'/)
  assert.match(text,/src\/index.ts:1 \[importer\]/)
  const {results}=query(goal)
  assert.deepEqual(results.slice(0,3).map(r=>r.via),['definition','caller','test'])
  for (const r of results) assert.equal(r.text,files[r.path].split(/(?<=\n)/).slice(r.start-1,r.end).join(''))
  assert.equal(new Set(results.map(r=>r.path+':'+r.start)).size,results.length)
  assert.ok(query(goal,'--no-tests').results.every(r=>r.via!=='test'))
  assert.deepEqual(query(goal,'--paths','src/quota.ts').results.map(r=>r.path),['src/quota.ts'])
})

test('pack shares a small serialized budget across definitions, callers and tests',t=>{
  const {run,query}=project(t,{
    'lib.py':'def cap_quota(n):\n'+'    # café ♥\n'.repeat(16)+'    return min(n, 10)\n',
    'entry.py':'from .lib import cap_quota as cap\ndef run(n):\n'+'    # caller noise\n'.repeat(12)+'    return cap(n)\n',
    'test_lib.py':'def test_quota():\n    assert cap_quota(11) == 10\n'
  })
  const packets=query('cap_quota','--max-bytes','640')
  assert.deepEqual(packets.results.map(r=>r.via),['definition','caller','test'])
  assert.match(packets.results[1].text,/return cap\(n\)/)
  assert.ok(packets.truncated)
  for (const n of [64,99,160,400]) {
    const args=['cap_quota','--max-bytes','1700','--max-tokens',String(n)]
    for(const flags of [[],['--json']]) {
      const text=run(...args,...flags)
      assert.ok(Buffer.byteLength(text.trimEnd())<=n*4)
      assert.ok(!text.includes('\ufffd'))
      if (flags.length) assert.ok(JSON.parse(text).results[0].text.includes('cap_quota'))
    }
  }
})

test('pack prioritizes direct callers and one matching test even in a busy suite',t=>{
  const {query}=project(t,{
    'src/fee.js':'export function computeFee(x) { return ceilRate(x) }\nfunction ceilRate(n) { return Math.ceil(n) }\n',
    'src/pay.js':"import { computeFee } from './fee'\nexport function pay(n) { return computeFee(n) }\n",
    'tests/fee.spec.js':Array.from({length:20},(_,i)=>"it('"+(i===17?'special refund':i)+"', () => assert(computeFee(1)))").join('\n')
  })
  const packet=query('computeFee special refund')
  assert.ok(packet.results.length<=6)
  assert.deepEqual(packet.results.slice(0,3).map(r=>r.via),['definition','caller','test'])
  assert.match(packet.results[2].text,/special refund/)
  assert.ok(packet.results.some(r=>r.text.includes('Math.ceil')))
  assert.ok(packet.omitted>0 && packet.truncated)
})

test('pack chooses implementation evidence ahead of graph-only helpers',t=>{
  const {query}=project(t,{
    'src/retry.cpp':'void set(int option) {}\nvoid init() {\n'+'  // prologue\n'.repeat(13)+'  set(HTTP_VERSION_2);\n  set(CURLPIPE_MULTIPLEX);\n}\n',
    'page.html':'<label for="sample">Where is HTTP/2 multiplexing configured?</label>\n',
    'tests/retry.test.cpp':'void test_multiplex() { init(); }\n'
  })
  const {results}=query('Where is HTTP/2 multiplexing configured?')
  assert.match(results[0].text,/void init\(\)[\s\S]+CURLPIPE_MULTIPLEX/)
  assert.equal(results[1].via,'test')
  assert.match(query('Where is HTTP/2 multiplexing configured?','--max-bytes','480').results[0].text,/CURLPIPE_MULTIPLEX/)
})

test('pack returns full implementation, caller and test bodies across short index blocks',t=>{
  const pad=n=>'  // enough source to fill the lexical window\n'.repeat(n)
  const files={
    'src/fee.ts':'export function refundFee(qty) {\n'+pad(42)+'  return Math.max(0, qty - 4)\n}\n',
    'src/cart.ts':"import { refundFee } from './fee'\nexport function cancel(qty) {\n"+
      pad(29)+'  return refundFee(qty)\n}\n',
    'tests/cart.test.ts':"import { cancel } from '../src/cart'\nit('refunds the fee', () => {\n"+
      pad(30)+'  expect(cancel(6)).toBe(2)\n})\n'
  }
  const {run,query}=project(t,files)
  const packet=query('refundFee')
  assert.deepEqual(packet.results.slice(0,3).map(r=>r.via),['definition','caller','test'])
  for(const {path,text,start,end,partial} of packet.results){
    assert.ok(!partial)
    assert.equal(text,files[path].split(/(?<=\n)/).slice(start-1,end).join(''))
    assert.match(text,/^(?:import .*\n)?(?:export function|it\().*[\s\S]*\n}\)?\n$/)
  }
  assert.match(run('refundFee'),/Math\.max\(0, qty - 4\)/)
  assert.equal(query('refundFee','--limit','1').results.length,1)
  const short=query('refundFee','--max-bytes','1200')
  assert.ok(short.truncated)
  assert.match(short.results[1].text,/return refundFee/)
  assert.match(short.results[2].text,/expect\(cancel/)
})

test('a named regression test takes priority over tests of a generic handler',t=>{
  const {query}=project(t,{
    'src/api.ts':'export function price(qty) { return qty * 3 }\n',
    'tests/general.test.ts':"import {price} from '../src/api'\nit('price', () => expect(price(1)).toBe(3))\n",
    'tests/rebates.test.ts':"it('new discounts', () => expect(order(5).total).toBe(12))\n"
  })
  const r=query('support rebates in price','--limit','2')
  assert.deepEqual(r.results.map(x=>x.path),['src/api.ts','tests/rebates.test.ts'])
  assert.equal(query('support rebates in price','--no-tests').results.some(x=>x.via==='test'),false)
})

test('pack anchors explicit project paths before build lists and namesakes',t=>{
  const {query}=project(t,{
    'src/account_rules.ts':'export function rate(n:number) { return n / 5 }\n'+
      'export function amount(n:number) { return n * discount(n) }\n',
    'legacy/account_rules.ts':'export function account_rules(n:number) { return n / 4 }\n',
    'CMakeLists.txt':'add_custom_target(account_rules SOURCES src/account_rules.ts)\n',
    'tests/account_rules.test.ts':"import {rate} from '../src/account_rules'\nit('rate', () => assert.equal(rate(10),2))\n",
    '.gitignore':'old.ts\n',
    'old.ts':'export function rate(n:number) { return n / 8 }\n'
  })
  for(const goal of ['src/account_rules.ts','check `./src/account_rules.ts`:1']) {
    const {results}=query(goal)
    assert.equal(results[0].path,'src/account_rules.ts')
    assert.ok(results.some(r=>r.via==='test' && r.text.includes('assert.equal')))
  }
  assert.match(query('src/account_rules.ts discount').results[0].text,/function amount/)
  assert.ok(!query('old.ts rate').results.some(r=>r.path==='old.ts'))
  assert.ok(query('src/account_rules.ts','--paths','legacy').results.every(r=>r.path.startsWith('legacy/')))
})

test('pack selects assertions ahead of test imports for filename queries',t=>{
  const cases=[
    ['queue.mjs',fixtures.repair.files,'assert.equal(next(status,1)'],
    ['quota.ts',{
      'quota.ts':'export function limitBurst(n:number) { return n > 7 }\n',
      'quota.test.ts':"import {it} from 'vitest'\nimport assert from 'node:assert'\nimport {limitBurst} from './quota'\n"+
        "it('rejects traffic', () => assert(limitBurst(8)))\n"
    },'assert(limitBurst(8))'],
    ['quota.py',{
      'quota.py':'def limit_burst(n):\n    return n > 7\n',
      'test_quota.py':'import unittest\nfrom unittest.mock import patch\nfrom .quota import limit_burst\n'+
        'def test_rejects():\n    assert limit_burst(8)\n'
    },'assert limit_burst(8)'],
    ['quota.go',{
      'quota.go':'package quota\nfunc LimitBurst(n int) bool { return n>7 }\n',
      'quota_test.go':'package quota\nimport "testing"\nfunc TestLimitBurst(t *testing.T) {\n'+
        '    if !LimitBurst(8) { t.Fatal("fails!") }\n}\n'
    },'!LimitBurst(8)'],
    ['quota.cpp',{
      'quota.cpp':'bool limitBurst(int n) { return n > 7; }\n',
      'quota.test.cpp':'#include <stdio.h>\n#include <catch2/catch_test_macros.hpp>\n#include "quota.h"\n'+
        'TEST_CASE("limit") {\n    REQUIRE(limitBurst(8));\n}\n'
    },'REQUIRE(limitBurst(8))']
  ]
  for (const [name,files,assertion] of cases) {
    const {query}=project(t,files)
    for (const flags of [[],['--limit','2']]) {
      const {results}=query(name,...flags)
      assert.equal(results[0].path,name)
      assert.equal(results[1].via,'test')
      assert.ok(results[1].text.includes(assertion),name)
    }
  }
})

test('a matching test connects tables and use sites in separate implementation modules',t=>{
  const {query}=project(t,{
    'src/events.js':"const events = new Set(['joined','left'])\nconst reportable = new Set([...events,'failed'])\n"+
      "export function visible(event) { return reportable.has(event) }\n",
    'src/views.js':"const views = {\n  joined: ['time'],\n  left: ['time','reason']\n}\n"+
      "export function fields(event) { return views[event] }\n",
    'tests/changes.test.js':"import { visible } from '../src/events'\nimport { fields } from '../src/views'\n"+
      "test('paused should expose the same fields as left', () => {\n  assert.deepEqual(fields('paused'),fields('left'))\n})\n"+
      "test('paused is visible', () => {\n  assert.ok(visible('paused'))\n})\n"
  })
  const {results}=query('allow paused with the same fields as left')
  const body=results.map(r=>r.text).join('\n')
  assert.match(body,/const views = \{[\s\S]*left: \['time','reason'\]\n}/)
  assert.match(body,/const events = new Set.*\nconst reportable = /)
  assert.match(body,/return reportable\.has\(event\)/)
  assert.match(body,/function fields\(event\)/)
  assert.match(body,/paused is visible/)
  for (const r of results)
    assert.ok(results.every(s=>s===r || s.path!==r.path || s.end<r.start || s.start>r.end))
})

test('a regression supplies the tested imports and their module-local helpers',t=>{
  const {query}=project(t,{
    'lib/fmt.js':"function tidy(x) { return x.trim() }\nexport function render(x) { return tidy(x) }\n",
    'lib/rules.js':"function valid(x) { return x.length > 3 }\nexport function accepts(x) { return valid(x) }\n",
    'tests/shipping.test.js':"import {render} from '../lib/fmt'\nimport {accepts} from '../lib/rules'\n"+
      "test('shipping needs normalization', () => {\n  expect(accepts(render('  12 '))).toBe(false)\n})\n"
  })
  const packet=query('fix shipping normalization')
  const text=packet.results.map(r=>r.text).join('\n')
  for(const name of ['tidy','render','valid','accepts'])assert.ok(text.includes('function '+name+'('),name)
  assert.ok(Buffer.byteLength(JSON.stringify(packet))<=16384)
})

test('pack respects ignores, symlinks and paths while preserving the MCP schema',async t=>{
  const {root,query}=project(t,{
    '.gitignore':'generated.js\n',
    'generated.js':'function parseQty(n) { return "ignored" }\n',
    'actual.js':'function parseQty(n) { return Number(n) }\n',
    'docs.md':'parseQty(cmd) // prose\n'
  })
  symlinkSync('generated.js',join(root,'symlink.js'))
  const packet=query('parseQty','--globs','*.js')
  assert.deepEqual(packet.results.map(r=>r.path),['actual.js'])
  assert.equal(query('utterlyAbsent').results.length,0)
  assert.throws(()=>query('parseQty','--paths','../other'))
  assert.throws(()=>query('parseQty','--paths','symlink.js'))
  const s=server(t,root)
  const reply=await s.call('tools/call',{name:'code_query',arguments:{op:'pack',query:'parseQty'}})
  assert.ok(reply.result.isError)
})

test('pack keeps ranking, byte accounting and path filters stable on a multi-file cold index',t=>{
  const files = {
    'src/limits.ts':'export function capRequests(qty) { return Math.min(qty, 4) }\n',
    'src/api.ts':"import { capRequests } from './limits'\nexport function serve(n) { return capRequests(n) }\n",
    'tests/api.test.ts':"import { serve } from '../src/api'\nit('caps traffic', () => assert.equal(serve(8),4))\n",
    'src/binary.dat':Buffer.from([0,255])
  }
  for(let i=0;i<24;i++) files['src/extra'+i+'.ts']='// unrelated source text\n'.repeat(550+i)
  const bytes=Object.values(files).reduce((n,v)=>n+Buffer.byteLength(v),0)
  const {root,query}=project(t,{...files,'.gitignore':'ignored.ts\n','ignored.ts':'function capRequests(){return 0}\n'},{VIF_NO_DAEMON:'1'})
  symlinkSync('limits.ts',join(root,'src/link.ts'))
  const packet=query('capRequests')
  assert.equal(packet.files,27)
  assert.equal(packet.indexed,27)
  assert.equal(packet.reused,0)
  assert.equal(packet.skipped,1)
  assert.deepEqual(packet.results.slice(0,3).map(r=>r.via),['definition','caller','test'])
  assert.deepEqual(query('capRequests','--paths','tests','src'),packet)
  const log=join(root,'.usage.jsonl')
  assert.deepEqual(query('capRequests','--log',log),packet)
  const row=JSON.parse(readFileSync(log,'utf8'))
  assert.equal(row.input_bytes,bytes)
  assert.equal(row.cache_hit,false)
  assert.throws(()=>query('capRequests','--paths','src/binary.dat','src'),/Expected a text file/)
})
