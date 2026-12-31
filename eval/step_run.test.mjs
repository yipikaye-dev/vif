import assert from 'node:assert/strict'
import child from 'node:child_process'
import {Resolver} from 'node:dns/promises'
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {binary} from '../tests/mcp.mjs'
import {batchReads,localTimingPlan,planStep} from './step_plan.mjs'
import {runStep,stepClient,validateStepInputs} from './step_run.mjs'
import {stepRow} from './step_data.mjs'

function fixture(t) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'vif-step-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd=join(root,'project')
  mkdirSync(cwd)
  writeFileSync(join(cwd,'a.txt'),'z\né\nz\n')
  return {cwd,bin:binary}
}

function control(...stages) {
  const p=localTimingPlan(stages,planStep(stages))
  assert.ok(p)
  return p
}

test('paired read controls handle repeated ranges, filtered search, a literal dot and CLI locate',async t=>{
  const opts=fixture(t)
  const {cwd,bin}=opts
  mkdirSync(join(cwd,'eval'))
  mkdirSync(join(cwd,'tests'))
  const lines='abc\n'.repeat(200)
  for (const file of ['live_guard.mjs','live_guard.test.mjs','README.md'])
    writeFileSync(join(cwd,'eval',file),lines)
  writeFileSync(join(cwd,'eval/live_ab.mjs'),'cliHint\nwatcher.poll()\nwatcherXpoll()\n')
  writeFileSync(join(cwd,'tests/excluded.json'),'cliHint\n')
  writeFileSync(join(cwd,'CMakeLists.txt'),'option(VIF_ENABLE_PDF "Enable PDF" OFF)\n')
  const examples=[
    [[['sed','-n','111,176p','eval/live_guard.mjs'],['head','-n','55','eval/live_guard.test.mjs'],
      ['sed','-n','38,50p','eval/README.md'],['rg','-n','cliHint|adding --limit 1','--glob','!*.json','eval','tests']],
      4*(66+55+13)+Buffer.byteLength('eval/live_ab.mjs:1:cliHint\n')],
    [[['rg','-n','watcher\\.poll','eval/live_ab.mjs']],Buffer.byteLength('2:watcher.poll()\n')],
    [[['vif','locate','Where is VIF_ENABLE_PDF defined?','--paths','CMakeLists.txt','--limit','1']]]
  ]
  for (const [argvs,bytes] of examples) {
    const local=argvs.flatMap(argv=>control(argv))
    const paired=batchReads(argvs.flatMap(argv=>planStep([argv]).pipelines))
    for (const plan of [local,paired]) {
      const result=await runStep(plan,opts)
      if (result.error==='unavailable') return t.skip('rg is unavailable in standard locations')
      assert.ok(validateStepInputs(plan,cwd,bin))
      assert.ok(result.ok && result.ms>0 && result.bytes>0,JSON.stringify(result))
      if (bytes!=null) assert.equal(result.bytes,bytes)
    }
  }
})

test('recursive and multi-file grep search real project inputs and never follow symlinks',async t=>{
  const opts=fixture(t)
  const {cwd,bin}=opts
  mkdirSync(join(cwd,'docs/sub'),{recursive:true})
  writeFileSync(join(cwd,'docs/first.txt'),'MARKER\n')
  writeFileSync(join(cwd,'docs/sub/other.txt'),'marker\n')
  writeFileSync(join(cwd,'../outside.txt'),'outside\n')
  symlinkSync('../../outside.txt',join(cwd,'docs/alias.txt'))
  symlinkSync('..',join(cwd,'dirlink'))
  symlinkSync('../../..',join(cwd,'docs/sub/escape'))
  const recursive=[['grep','-rn','-i','marker','docs']]
  const files=[['grep','-ni','marker','docs/first.txt','docs/sub/other.txt']]
  for (const stages of [recursive,files]) {
    for(const plan of [control(...stages),planStep(stages).pipelines]) {
      assert.ok(validateStepInputs(plan,cwd,bin))
      const result=await runStep(plan,opts)
      assert.ok(result.ok && result.bytes>0 && result.ms>0,JSON.stringify(result))
      if(stages===recursive) assert.equal(result.bytes,Buffer.byteLength('docs/first.txt:1:MARKER\ndocs/sub/other.txt:1:marker\n'))
    }
  }
  const absent=await runStep(control(['grep','-Rn','outside','docs']),opts)
  assert.ok(absent.ok && !absent.bytes)
  for(const target of ['docs/alias.txt','dirlink','docs/sub/escape']) {
    const plan=control(['grep','-rn','outside',target])
    assert.ok(!validateStepInputs(plan,cwd,bin))
    assert.equal((await runStep(plan,opts)).error,'unsafe')
  }
})

test('rg and grep head limits allow deliberate match caps without hiding output-budget failures',async t=>{
  const opts=fixture(t)
  writeFileSync(join(opts.cwd,'matches.txt'),'marker\n'.repeat(250))
  for(const command of ['grep','rg']) {
    for(const head of [['head','-30'],['head','-n','30']]) {
      const stages=[[command,'-n','marker','matches.txt'],head]
      const stock=await runStep(control(...stages),opts)
      if (command==='rg' && stock.error==='unavailable') continue
      const vif=await runStep(planStep(stages).pipelines,opts)
      assert.ok(stock.ok && stock.bytes>0,JSON.stringify(stock))
      // Count the CLI's actual footer bytes, never an estimate.
      assert.ok(vif.ok && vif.bytes===stock.bytes+Buffer.byteLength('[truncated]\n'),JSON.stringify(vif))
    }
  }
  const limited=control(['vif','search','marker','matches.txt','--limit','30','--max-bytes','256'])
  assert.equal((await runStep(limited,opts)).error,'output_limit')
})

test('observed vif search piped into head measures the same output slice on both arms',async t=>{
  const opts=fixture(t)
  const stages=[['vif','search','z','a.txt'],['head','-1']]
  const stock=await runStep(planStep(stages).pipelines,opts)
  if (stock.error==='unavailable') return t.skip('rg is unavailable in standard locations')
  const vif=await runStep(control(...stages),opts)
  assert.ok(stock.ok && vif.ok)
  assert.equal(stock.bytes,Buffer.byteLength('1:z\n'))
  assert.equal(vif.bytes,stock.bytes)
})

test('fixed stock and CLI controls run with pinned paths, no shell and bounded search stdin',async t=>{
  const opts=fixture(t)
  const {cwd,bin}=opts
  const large=join(cwd,'big.txt')
  writeFileSync(large,'')
  truncateSync(large,17*1024*1024)
  for (const plan of [
    control(['cat','-n','a.txt']),
    control(['cat','a.txt'],['grep','-nE','z'],['head','-1']),
    control(['find','.','-maxdepth','1','-type','f','-name','*.txt'],['sort']),
    control(['awk','{print $1}','a.txt'],['sort'],['uniq','-c'],['sort','-rn'],['head','-1']),
    control(['vif','locate','field','--paths','a.txt'],['head','-1'])
  ]) {
    assert.ok(validateStepInputs(plan,cwd,bin))
    const result=await runStep(plan,opts)
    assert.ok(result.ok && result.ms>0,JSON.stringify(result))
  }
  for (const name of ['grep','rg']) {
    const plan=control(['cat','big.txt'],[name,'-n','absent'])
    assert.ok(!validateStepInputs([[plan[0][1]]],cwd,bin))
    if (validateStepInputs(plan,cwd,bin)) assert.equal((await runStep(plan,opts)).error,'output_limit')
  }
})

test('concurrent pipes count only final bytes, plus separate range reads',async t=>{
  const opts=fixture(t)
  const result=await runStep([
    [['cat','a.txt'],['head','-n','2']],
    [['sed','-n','2,3p','a.txt']]
  ],opts)
  assert.deepEqual(result,{ok:true,bytes:Buffer.byteLength('z\né\né\nz\n'),ms:result.ms})
  assert.ok(result.ms>0)
  const rank=await runStep([[['sort','a.txt'],['uniq','-c'],['sort','-k1,1nr','-k2'],['head','-n','2']]],opts)
  assert.ok(rank.ok && rank.bytes>0)
  writeFileSync(join(opts.cwd,'events.log'),'service=api\nservice=api\nservice=queue\n')
  const plan=planStep([['vif','agg','events.log','--group-by','service']])
  const grouped=await runStep(plan.pipelines,opts)
  assert.ok(grouped.ok && grouped.bytes>0)
})

test('native reads run the trusted binary with no inherited configuration or telemetry',async t=>{
  const opts=fixture(t)
  const log=join(opts.cwd,'usage.jsonl')
  const before={PATH:process.env.PATH,VIF_LOG:process.env.VIF_LOG}
  t.after(()=>{
    for (const [key,value] of Object.entries(before)) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
  })
  process.env.PATH=opts.cwd
  process.env.VIF_LOG=log
  const read=planStep([['cat','a.txt']]).pipelines
  const result=await runStep(read,opts)
  assert.ok(result.ok && result.bytes>0 && result.ms>0)
  assert.equal(existsSync(log),false)
  assert.equal((await runStep([[['cat','a.txt']]],opts)).bytes,7)
  assert.equal((await runStep(read,{...opts,bin:'vif'})).ok,false)
})

test('VIF1 uses the same path checks, truncation rules, JSON validation and output accounting as the CLI',async t=>{
  const opts=fixture(t)
  const log=join(opts.cwd,'usage.jsonl')
  const old=process.env.VIF_LOG
  process.env.VIF_LOG=log
  t.after(()=>{if (old===undefined) delete process.env.VIF_LOG; else process.env.VIF_LOG=old})
  const client=stepClient(opts.bin)
  t.after(()=>client.close())
  writeFileSync(join(opts.cwd,'src.js'),'function rateLimit() { return 10 }\n')
  writeFileSync(join(opts.cwd,'patterns'),'[-_][a-z]{1,24}\nx-y\n')
  writeFileSync(join(opts.cwd,'large'),'abc\n'.repeat(40000))
  writeFileSync(join(opts.cwd,'events'),'service=api\nservice=worker\n')
  symlinkSync('a.txt',join(opts.cwd,'link'))
  for (const args of [
    ['read','a.txt'],['read','a.txt:1-2','a.txt:3','--no-headers'],
    ['read','large'],['read','large','--json'],['read','a.txt','--json'],
    ['search','abc','large'],['search','abc','large','--limit','15'],
    ['search','-F','[-_][a-z]{1,24}','patterns','--limit','13'],
    ['search','missing','a.txt'],['search','(','a.txt'],
    ['locate','rateLimit','--paths','src.js'],['pack','rateLimit','--paths','src.js'],
    ['agg','events','--group-by','service'],
    ['code_query',JSON.stringify({op:'read',ranges:[{path:'a.txt'}]})]
  ]) {
    const plan=[[['vif',...args]]]
    const cli=await runStep(plan,{...opts,paired:true})
    const wire=await runStep(plan,{...opts,paired:true,client})
    assert.equal(cli.transport,'cli',args.join(' '))
    assert.equal(wire.transport,'vif1',args.join(' '))
    if (args.includes('-F')) assert.equal(wire.bytes,Buffer.byteLength('1:[-_][a-z]{1,24}\n'))
    assert.deepEqual({...wire,ms:0,transport:'cli'},{...cli,ms:0},args.join(' '))
  }
  assert.equal((await runStep([[['vif','read','link']]],{...opts,client})).error,'unsafe')
  assert.equal(existsSync(log),false)
})

test('pipelines and unavailable sockets use a real CLI, cancelled operations never retry',async t=>{
  const opts=fixture(t)
  let calls=0
  const client={exec:async()=>{calls++;throw Error('no server')}}
  const plan=[[['vif','read','a.txt']]]
  const pipe=await runStep([[['vif','search','z','a.txt'],['head','-n','1']]],{...opts,client})
  assert.ok(pipe.ok && pipe.transport==='cli' && pipe.bytes===4)
  assert.equal(calls,0)
  const fallback=await runStep(plan,{...opts,client})
  assert.ok(fallback.ok && fallback.transport==='cli' && fallback.bytes===7)
  assert.equal(calls,1)
  const stop=new AbortController()
  const pending=runStep(plan,{...opts,client,signal:stop.signal})
  stop.abort()
  const cancelled=await pending
  assert.equal(cancelled.error,'cancelled')
  assert.equal(cancelled.bytes,0)
  assert.equal(calls,2)
})

test('SDK discovery failure is measured as CLI and sandbox guards skip socket discovery',async t=>{
  const {cwd}=fixture(t)
  const bin=join(cwd,'old-vif')
  writeFileSync(bin,'#!/bin/sh\n[ "$1" = read ] || exit 1\nprintf "ok\\n"\n',{mode:0o700})
  const client=stepClient(bin)
  t.after(()=>client.close())
  const plan=[[['vif','read','a.txt']]]
  const fallback=await runStep(plan,{cwd,bin,client})
  assert.ok(fallback.ok && fallback.transport==='cli' && fallback.bytes===3)
  let attempted=false
  const blocked={exec:async()=>{attempted=true; throw Error()}}
  for (const key of ['VIF_NO_DAEMON','CODEX_SANDBOX']) {
    const previous=process.env[key]
    try {
      process.env[key]='1'
      const result=await runStep(plan,{cwd,bin:binary,client:blocked})
      assert.equal(result.transport,'cli')
      assert.equal(result.bytes,7)
      assert.equal(attempted,false)
    } finally {
      if (previous===undefined) delete process.env[key]
      else process.env[key]=previous
    }
  }
})

test('optional paired-step trace preserves the CLI bytes, clock and only numeric daemon timings',async t=>{
  const opts={...fixture(t),paired:true}
  const old=process.env.VIF_DAEMON_TRACE
  t.after(()=>{if (old===undefined) delete process.env.VIF_DAEMON_TRACE; else process.env.VIF_DAEMON_TRACE=old})
  const plan=[[['vif','read','a.txt:1','a.txt:3','--no-headers']]]
  delete process.env.VIF_DAEMON_TRACE
  const plain=await runStep(plan,opts)
  assert.ok(plain.ok && !plain.daemon)
  process.env.VIF_DAEMON_TRACE='timing'
  const traced=await runStep(plan,opts)
  assert.equal(traced.bytes,plain.bytes)
  assert.equal(traced.daemon.launched,false)
  assert.ok(traced.ms>=(traced.daemon.connect_us+traced.daemon.request_us)/1000)
  const row=stepRow({mode:'step',id:'a'.repeat(32),ts_ms:1,observed:'vif',base:{command:'cat a.txt'},
    vif:{command:'vif read a.txt',daemon:{...traced.daemon,stderr:'should never be persisted'}}})
  assert.deepEqual(row.vif.daemon,traced.daemon)
})

test('truncated native reads cannot be scored as a completed local comparison',async t=>{
  const opts=fixture(t)
  writeFileSync(join(opts.cwd,'large.txt'),'more\n'.repeat(30000))
  const plan=planStep([['cat','a.txt','large.txt']])
  const result=await runStep(plan.pipelines,opts)
  assert.equal(result.ok,false)
  assert.equal(result.error,'output_limit')
  const search=planStep([['rg','-n','more','large.txt']])
  assert.equal((await runStep(search.pipelines,opts)).error,'output_limit')
  writeFileSync(join(opts.cwd,'marker.txt'),'[truncated]\n')
  const marker=await runStep(planStep([['cat','marker.txt']]).pipelines,opts)
  assert.ok(marker.ok && marker.bytes===12)
})

test('reject unplanned executables, options, symlinks, escaping filenames and unsafe roots',async t=>{
  const opts=fixture(t)
  const {cwd}=opts
  writeFileSync(join(cwd,'../private.txt'),'private')
  symlinkSync('..',join(cwd,'link'))
  symlinkSync('../private.txt',join(cwd,'alias.txt'))
  for (const stage of [
    ['sh','-c','echo bad'],['/bin/cat','a.txt'],['sort','-o','file','a.txt'],
    ['awk','BEGIN {system("echo bad")}','a.txt'],['sed','-n','1w file','a.txt'],
    ['cat','../private.txt'],['cat','alias.txt'],['cat','link/private.txt'],['cat','/etc/passwd'],
    ['vif','code_query',JSON.stringify({op:'read',ranges:[{path:'link/private.txt',start:1,end:2}]})],
    ['vif','read','alias.txt:1'],['vif','search','needle','link/private.txt'],
    ['vif','search','needle','--log','file'],['vif','read','a.txt','--log=file'],
    ['vif','run_check','{}'],['rg','--pre','sh','--','x','.']
  ]) {
    const res=await runStep([[stage]],opts)
    assert.equal(res.ok,false,stage[0])
    assert.equal(res.bytes,0)
    assert.doesNotMatch(JSON.stringify(res),/private|passwd/)
  }
  assert.equal(existsSync(join(cwd,'file')),false)
  assert.equal((await runStep([[['cat','a.txt']]],{...opts,cwd:'/'})).error,'unsafe')
})

test('abort and output ceilings terminate the entire pipe, including large intermediate stages',async t=>{
  const opts=fixture(t)
  const large=join(opts.cwd,'big.txt')
  writeFileSync(large,'')
  truncateSync(large,17*1024*1024)
  const plan=[[['cat','big.txt'],['wc','-l']]]
  const reports=join(opts.cwd,'large.jsonl')
  writeFileSync(reports,'')
  truncateSync(reports,17*1024*1024)
  assert.equal((await runStep([[['vif','stats','large.jsonl','--json']]],opts)).error,'unsafe')
  const stop=new AbortController()
  const cancelled=runStep(plan,{...opts,signal:stop.signal})
  stop.abort()
  assert.equal((await cancelled).error,'cancelled')
  assert.equal((await runStep(plan,{...opts,signal:stop.signal})).error,'cancelled')
  assert.equal((await runStep(plan,opts)).error,'output_limit')
})

test('rg stays in the project and treats zero matches as a successful search',async t=>{
  const opts=fixture(t)
  writeFileSync(join(opts.cwd,'../outside.txt'),'outside\n')
  symlinkSync('../outside.txt',join(opts.cwd,'alias.txt'))
  const search=(needle,path='.')=>runStep([[['rg','-n','--',needle,path]]],opts)
  const found=await search('z')
  if (found.error==='unavailable') return t.skip('rg is unavailable in standard locations')
  assert.ok(found.ok && found.bytes>0)
  const absent=await search('outside')
  assert.ok(absent.ok && absent.bytes===0)
  assert.equal((await search('outside','alias.txt')).error,'unsafe')
})

const url='https://cmake.org/cmake/help/latest/'
const curl=(target=url)=>[[['curl','-q','-fsS','--max-time','10','--',target]]]
const web=(target=url)=>[[['vif','web_query',JSON.stringify({urls:[target]})]]]

test('the overall deadline also cancels an unfinished DNS request',async t=>{
  let rejectLookup
  t.mock.method(Resolver.prototype,'resolve4',()=>new Promise((_,reject)=>{ rejectLookup=reject }))
  t.mock.method(Resolver.prototype,'cancel',()=>rejectLookup(Error('cancelled')))
  const schedule=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>schedule(fn,ms===10000?5:ms,...args))
  assert.equal((await runStep(curl(),fixture(t))).error,'timeout')
})

// Fake DNS and the outbound HTTP transport. The native extraction test
// reaches only the ephemeral loopback endpoint serving this exact fixture.
function offline(t) {
  const calls={addresses:['93.184.216.34'],dns:[],gets:[],status:200,html:'<h1>Example</h1>'}
  t.mock.method(Resolver.prototype,'resolve4',async host=>{
    calls.dns.push(host)
    return calls.addresses
  })
  t.mock.method(child,'execFile',(exe,args,options,callback)=>{
    calls.gets.push({exe,args,options})
    callback(null,Buffer.from(calls.html+'\ntext/html; charset=utf-8\n'+calls.status))
  })
  return calls
}

test('manual preflight checks all paths and commands without DNS or extra requests',async t=>{
  const opts=fixture(t)
  const {cwd,bin}=opts
  const calls=offline(t)
  symlinkSync('a.txt',join(cwd,'alias'))
  assert.ok(validateStepInputs(curl(),cwd,bin))
  assert.ok(validateStepInputs(web(),cwd,bin))
  assert.ok(validateStepInputs(control(['cat','a.txt']),cwd,bin))
  for (const bad of [
    [[['cat','a.txt']],[['cat','missing']]],
    [[['cat','alias']]],[[['cat','.']]],[[['cat','../outside']]],
    [[['find','-L','.','-print']]],[[['grep','-r','-e','x','.']]],
    [[['vif','code_query',JSON.stringify({op:'read',ranges:[{path:'a.txt'},{path:'missing'}]})]]],
    [[['sh','-c','cat a.txt']]],[[['vif','web',url],['head','-n','10']]],
    web('http://localhost/'),curl('file:///etc/passwd')
  ]) assert.equal(validateStepInputs(bad,cwd,bin),false)
  assert.equal(validateStepInputs(web(),cwd,join(cwd,'unavailable')),false)
  assert.equal(calls.dns.length,0)
  assert.equal(calls.gets.length,0)
})

test('manual web controls fetch only the validated seed and keep native compact format',async t=>{
  const opts=fixture(t)
  const calls=offline(t)
  for (const argv of [['curl','-fsS',url],['vif','web',url,'--query','Example'],
    ['vif','web_query',JSON.stringify({requests:[{url,selector:'h1'}]})]]) {
    const stages=[argv]
    const plan=localTimingPlan(stages,planStep(stages),{allowWeb:true})
    assert.ok(validateStepInputs(plan,opts.cwd,opts.bin))
    const result=await runStep(plan,opts)
    assert.ok(result.ok && result.bytes>0,JSON.stringify(result))
  }
  assert.equal(calls.gets.length,3)
  assert.equal(calls.dns.length,3)
  assert.ok(calls.gets.every(g=>g.args.at(-1)===url))
})

test('invalid targets and mixed or non-public DNS answers never reach the fetcher',async t=>{
  const opts=fixture(t)
  const calls=offline(t)
  for (const target of ['http://127.0.0.1/','http://[::1]/',url+'?key=test','file:///etc/passwd',
    'https://user:pass@cmake.org/','https://cmake.org:9000/','https://localhost/']) {
    for (const plan of [curl(target),web(target)]) assert.equal((await runStep(plan,opts)).ok,false)
  }
  assert.equal(calls.dns.length,0)
  for (const blocked of ['0.0.0.0','127.0.0.1','10.1.2.3','169.254.169.254','100.64.1.1','172.16.0.1',
    '192.168.1.1','192.0.2.1','198.18.0.2','203.0.113.1','224.1.2.3','::1']) {
    calls.addresses=['93.184.216.34',blocked]
    assert.equal((await runStep(curl(),opts)).error,'unsafe')
  }
  assert.equal(calls.gets.length,0)
})

test('web arms time real tools on one shared response and never retry an unsafe fetch',async t=>{
  const opts={...fixture(t),shared:{}}
  const calls=offline(t)
  const query=url+'?q=test%20docs&lang=en&q=HTTP%2F2'
  const plain=await runStep(curl(query),opts)
  const native=await runStep(web(query),opts)
  assert.ok(plain.ok && plain.ms>0 && plain.bytes===Buffer.byteLength(calls.html))
  assert.ok(native.ok && native.ms>0 && native.bytes>0)
  assert.equal(calls.gets.length,1)
  assert.equal(calls.gets[0].args.at(-1),query)
  assert.equal((await runStep(web('https://example.org/other'),opts)).error,'unsafe')
  opts.shared={}
  calls.status=302
  for (const plan of [web(),curl()]) assert.equal((await runStep(plan,opts)).error,'network')
  assert.equal(calls.gets.length,2)
})

test('one pinned GET per arm, no redirects, no ambient settings, and native loopback extraction',async t=>{
  const opts=fixture(t)
  const calls=offline(t)
  const plain=await runStep(curl(),opts)
  assert.ok(plain.ok)
  assert.equal(plain.bytes,Buffer.byteLength(calls.html))
  const native=await runStep(web(),opts)
  assert.ok(native.ok && native.bytes>0,JSON.stringify(native))
  calls.status=302
  for (const plan of [curl(),web()]) assert.equal((await runStep(plan,opts)).error,'network')
  assert.equal(calls.dns.length,4)
  assert.equal(calls.gets.length,4)
  for (const {exe,args,options} of calls.gets) {
    assert.equal(exe,'/usr/bin/curl')
    assert.equal(args[0],'-q')
    assert.equal(args.at(-1),url)
    assert.equal(args[args.indexOf('--resolve')+1],'cmake.org:443:93.184.216.34')
    assert.ok(args.includes('--globoff') && args.includes('--ipv4'))
    assert.ok(!args.includes('-L') && !args.includes('--location'))
    assert.deepEqual(Object.keys(options.env).sort(),['HOME','LC_ALL','PATH'])
  }
})
