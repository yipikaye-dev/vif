import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmodSync,copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,
  realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {binary} from './mcp.mjs'

const engine=join(dirname(realpathSync(binary)),'vifd')
const strict={VIF_REQUIRE_COMPLETE:'1'}

function fixture(t) {
  const base=realpathSync(mkdtempSync('/tmp/vif-fast-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const root=join(base,'project'),alone=join(base,'vif')
  mkdirSync(join(root,'src'),{recursive:true})
  copyFileSync(binary,alone)
  chmodSync(alone,0o700)
  const put=(name,body)=>writeFileSync(join(root,name),body)
  // Deliberately do not inherit VIF_NO_DAEMON, VIF_LOG or VIF_DAEMON_TRACE.
  // A copied launcher has neither a sibling engine nor a pre-existing socket.
  const env={PATH:'/usr/bin:/bin',VIF_DAEMON_DIR:join(base,'.run'),VIF_DAEMON_IDLE:'1'}
  // Invalid text can fall back through a cold daemon and the standalone
  // engine. Each process initializes its own sanitizer runtime.
  const timeout=process.env.VIF_TEST_SANITIZED==='1'?25000:8000
  function compare(args,{fast=false,status=0,extra={},cwd=root}={}) {
    function run(exe,overrides={}) {
      const r=spawnSync(exe,args,{cwd,env:{...env,...extra,...overrides},timeout})
      assert.ifError(r.error)
      assert.equal(r.status,status,exe+' '+args.join(' ')+': '+r.stderr)
      return {out:r.stdout,err:r.stderr}
    }
    const ref=run(engine)
    assert.deepEqual(run(binary,{VIF_NO_DAEMON:'1'}),ref,args.join(' '))
    assert.deepEqual(run(binary),ref,args.join(' '))
    if (fast) {
      const dir=join(base,'.isolated')
      assert.deepEqual(run(alone,{VIF_DAEMON_DIR:dir}),ref,args.join(' '))
      assert(!existsSync(dir),'fast request attempted daemon discovery')
    }
    if (status===1) {
      assert.equal(ref.out.length,0,'a rejected batch leaked partial output')
      assert.match(ref.err.toString(),/^vif: /)
    } else assert.equal(ref.err.length,0)
    return ref.out.toString()
  }
  const fast=(args,extra,status)=>compare(args,{fast:true,extra,status})
  return {root,put,compare,fast}
}

test('launcher alone reads raw UTF-8, inclusive and open ranges, empty files and ordered batches',t=>{
  const {put,fast}=fixture(t)
  put('src/a file','one\r\ntwo 🌎\r\nlast')
  put('b','alpha\nbeta\n')
  put('empty','')
  assert.equal(fast(['read','src/a file']),'one\r\ntwo 🌎\r\nlast')
  assert.equal(fast(['read','src/a file:2-']),'two 🌎\r\nlast')
  assert.equal(fast(['read','b:42']),'')
  assert.equal(fast(['read','empty']),'')
  const batch=['read','src/a file:3','b:1-2']
  assert.equal(fast(batch),'==> src/a file:3-3 <==\nlast\n==> b:1-2 <==\nalpha\nbeta\n')
  assert.equal(fast([...batch,'--no-headers','--max-bytes','131072','--max-tokens','32768'],strict),
    'lastalpha\nbeta\n')
  assert.equal(fast(['read','b:2','empty','b:1','--no-headers']),'beta\nalpha\n')
})

test('launcher alone handles literals, multiple branches, ASCII folding and overlapping or disjoint context',t=>{
  const {put,fast,compare}=fixture(t)
  put('a','open\r\nA\r\nb\r\nmid\nend\nmore\nC\nstop')
  put('src/b','C\nA\n')
  assert.equal(fast(['search','-n','A|B|C','a']),'2:A\n7:C\n')
  assert.equal(fast(['search','A|B|C','a','-i','-C','1']),
    '1-open\n2:A\n3:b\n4-mid\n--\n6-more\n7:C\n8-stop\n')
  assert.equal(fast(['search','-C1','A','a','src/b']),
    'a-1-open\na:2:A\na-3-b\nsrc/b-1-C\nsrc/b:2:A\n')
  assert.equal(fast(['search','absent','a']),'')
  assert.equal(fast(['search','A|C','a','--limit','2'],strict),'2:A\n7:C\n')
  assert.equal(fast(['search','A|C','a','--limit','1'],strict,3),'2:A\n[truncated]\n')
  assert.equal(compare(['search','A','a','a']),'a:2:A\n')
  put('long',Array.from({length:40},(_,i)=>i===17 || i===28 ? 'needle' : String(i)).join('\n'))
  fast(['search','needle','long','--context','10'])
})

test('launcher alone treats fixed strings as one literal including pipes, backslashes and flags',t=>{
  const {put,fast,compare}=fixture(t)
  put('in','x\ny\nX|Y\nx|y\n--limit\n\\d+\n123\n[unterminated\n')
  assert.equal(fast(['search','-F','x|y','in']),'4:x|y\n')
  assert.equal(fast(['search','x|y','in','--fixed-strings','-i','--limit','1'],strict,3),
    '3:X|Y\n[truncated]\n')
  assert.equal(fast(['search','-F','--','--limit','in']),'5:--limit\n')
  assert.equal(fast(['search','-F','\\d+','in']),'6:\\d+\n')
  assert.equal(fast(['search','-F','[unterminated','in']),'8:[unterminated\n')
  assert.equal(compare(['search','\\d+','in']),'7:123\n')
  compare(['search','-F','--fixed-strings','x','in'],{status:1})
  const limit='|\\'.repeat(1024)
  put('long',limit+'\n')
  assert.equal(fast(['search','-F',limit,'long']),'1:'+limit+'\n')
  compare(['search','-F',limit+'a','long'],{status:1})
})

test('launcher alone decodes escaped punctuation without consuming regex syntax',t=>{
  const {put,fast,compare}=fixture(t)
  const needle='[-_][a-z]{1,24}',escaped='\\[-_\\]\\[a-z\\]\\{1,24\\}'
  put('in','-abc\n'+'unrelated\n'.repeat(80)+needle+'\n\\\nleft|right\nleft\n1.0\n1x0\n')
  const expected='82:'+needle+'\n'
  assert.equal(fast(['search','-F',needle,'in']),expected)
  assert.equal(fast(['search',escaped,'in']),expected)
  assert.equal(fast(['search','left\\|right|1\\.0|\\\\','in']),'83:\\\n84:left|right\n86:1.0\n')
  assert.equal(compare(['search','\\d\\.\\d','in']),'86:1.0\n')
  compare(['search','1\\.0\\','in'],{status:1})
})

test('Unicode case folding and full regular expressions keep engine semantics',t=>{
  const {put,compare}=fixture(t)
  put('names','ÉTÉ\nKelvin\nKelvin\nKELVIN')
  assert.equal(compare(['search','-i','été','names']),'1:ÉTÉ\n')
  assert.equal(compare(['search','-F','-i','été','names']),'1:ÉTÉ\n')
  assert.equal(compare(['search','kelvin','names','--ignore-case']),'2:Kelvin\n3:Kelvin\n4:KELVIN\n')
  assert.equal(compare(['search','^K.lvin$','names']),'3:Kelvin\n')
  assert.equal(JSON.parse(compare(['read','names:2','--json'])).results[0].text,'Kelvin\n')
})

test('launcher alone clips only complete UTF-8 characters and signals real truncation in strict mode',t=>{
  const {put,fast}=fixture(t)
  put('marker','[truncated]\n')
  assert.equal(fast(['read','marker'],strict),'[truncated]\n')
  for (const [args,body] of [
    [['read','in','--max-bytes','256'],'🌎'.repeat(64)],
    [['search','🌎','in','--max-tokens','64'],'a'+'🌎'.repeat(63)]
  ]) {
    put('in',body)
    assert.equal(Buffer.byteLength(fast(args,strict)),256)
    put('in',body+'🌎')
    const clipped=fast(args)
    assert(Buffer.byteLength(clipped)<=256)
    assert.doesNotMatch(clipped,/�/)
    assert.match(clipped,/\n\[truncated\]\n$/)
    assert.equal(fast(args,strict,3),clipped)
  }
})

test('telemetry is opt-in and logs one metadata row per invocation with exact byte counts',t=>{
  const {root,put,compare}=fixture(t)
  const text='internalMarker 1\ninternalMarker 2\n'
  put('notes.txt',text)
  const log=join(root,'events.jsonl')
  const read=compare(['read','notes.txt:1','--log',log])
  const search=compare(['search','internalMarker','notes.txt','--limit','1'],
    {fast:true,extra:{...strict,VIF_LOG:log},status:3})
  const raw=readFileSync(log,'utf8')
  assert.equal(statSync(log).mode&0o777,0o600)
  assert.doesNotMatch(raw,/internalMarker|notes\.txt/)
  const rows=raw.trim().split('\n').map(JSON.parse)
  assert.equal(rows.length,7)
  for (const [i,r] of rows.entries()) {
    assert.equal(r.tool,'code_query')
    assert.equal(r.op,i<3?'read':'search')
    assert.equal(r.ok,true)
    assert.equal(r.truncated,i>=3)
    assert.equal(r.input_bytes,Buffer.byteLength(text))
    assert.equal(r.output_bytes,Buffer.byteLength(i<3?read:search))
  }
})

test('invalid input or a late unsafe operand never emits the earlier read or search results',t=>{
  const {root,put,compare}=fixture(t)
  put('valid','hit\n')
  put('nul','hit\n'+'x'.repeat(128)+'\0')
  put('malformed',Buffer.of(0x61,0x0a,0xf0,0x9f,0x8c))
  put('../outside','hit outside\n')
  put('.hidden','hit\n')
  symlinkSync('valid',join(root,'alias'))
  symlinkSync('../..',join(root,'src','up'))
  linkSync(join(root,'../outside'),join(root,'hard'))
  for (const name of ['missing','nul','malformed','alias','hard','.hidden','../outside',
    'src/up/outside',join(root,'../outside')]) {
    compare(['read','valid',name,'--no-headers'],{status:1})
    compare(['search','hit','valid',name],{status:1})
  }
  for (const args of [['read','nul:1'],['read','valid:4294967297'],['read','valid:2-1'],
    ['search','hit','valid','--limit','0'],['search','hit','valid','-C11'],
    ['read','valid','--root','src'],['search','hit',join(root,'valid'),'--root','src']])
    compare(args,{status:1})
  assert.equal(compare(['read',join(root,'valid'),'--root',root]),'hit\n')
  compare(['read',join(root,'valid').slice(1)],{cwd:'/',status:1})
})

test('literal windows skip sparse rows without losing line numbers or end-of-buffer hits',t=>{
  const {put,fast}=fixture(t)
  const lines=[]
  for (let i=0;i<64;i++) {
    lines.push('unrelated\n'.repeat(23)+' '.repeat(i)+'prefix_drift')
    lines.push('p........t\n'.repeat(5)+' '.repeat(63-i)+'serve_proxy')
  }
  lines.push('☀'.repeat(128)+'output_shaper','x'.repeat(123)+'hit','z')
  put('log',lines.join('\r\n'))
  for (const p of ['prefix_drift','serve_proxy|prefix_drift|output_shaper',
    'prefix_drift|output_shaper|hit','prefix_drift|z','prefix_drift|hit|z|serve_proxy','missing'])
    fast(['search',p,'log','--limit','1000'])
})

test('streamed reads stop retaining lines at the requested end but validate every later block',t=>{
  const {root,put,fast,compare}=fixture(t)
  const block=64*1024, log=join(root,'reads.jsonl')
  const head='first\r\nsecond\n'
  for(const split of [1,2,3]){
    const body=head+'a'.repeat(block-head.length-split)+'🌎\nthird\n'+'ø'.repeat(block)+'\nlast'
    put('text',body)
    assert.equal(fast(['read','text:1-2'],{...strict,VIF_LOG:log}),head)
    assert.equal(fast(['read','text:4']),'third\n')
    assert.equal(fast(['read','text:6-']),'last')
    assert.equal(fast(['read','text:7-']),'')
    assert.equal(fast(['read','text:3-4','--max-bytes','131072','--max-tokens','32768']),
      'a'.repeat(block-head.length-split)+'🌎\nthird\n')
    const row=JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1))
    assert.equal(row.input_bytes,Buffer.byteLength(body))
    assert.equal(row.output_bytes,Buffer.byteLength(head))
    for(const tail of [Buffer.of(0),Buffer.of(0xe2,0x82),Buffer.of(0xfc,0xff)]){
      put('broken',Buffer.concat([Buffer.from(body),tail]))
      compare(['read','broken:1-2'],{status:1})
    }
  }
  const exact='b'.repeat(block-1)+'\n'
  put('text',exact+'z'.repeat(block)+'\nlast')
  const options=['--max-bytes','65536','--max-tokens','16384']
  assert.equal(fast(['read','text:1',...options],strict),exact)
  assert.match(fast(['read','text:1-2',...options],strict,3),/\n\[truncated\]\n$/)
  assert.equal(fast(['read','text:3',...options],strict),'last')
})

test('launcher rejects linked parents, special files and root even with a misleading PWD',t=>{
  const {root,put,compare}=fixture(t)
  put('src/a','line\n')
  symlinkSync('src',join(root,'mirror'))
  compare(['read','mirror/a:1'],{status:1})
  compare(['read',join(root,'src/a').slice(1)],{cwd:'/',extra:{PWD:root},status:1})
  const pipe=spawnSync('mkfifo',['pipe'],{cwd:root})
  assert.equal(pipe.status,0)
  compare(['read','pipe:1'],{status:1})
})
