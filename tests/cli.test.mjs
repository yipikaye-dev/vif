import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {promisify} from 'node:util'
import {binary, cliTimeout, server} from './mcp.mjs'

const run = promisify(execFile)
test('launcher and engine retain the plain version and agree on revision',async()=>{
  const id=await output(['--build-id'])
  const plain=await output(['--version'])
  assert.match(id,/^(?:[a-f0-9]{12}|unknown)\n$/)
  for(const program of [binary,join(dirname(binary),'vifd')]){
    const stdout=async(...args)=>(await run(program,args)).stdout
    assert.equal(await stdout('--version'),plain)
    assert.equal(await stdout('--build-id'),id)
    assert.equal(await stdout('--version','--build-id'),`${plain.trim()} (${id.trim()})\n`)
  }
})
async function output(argv, port, env={}) {
  const {stdout, stderr} = await run(binary, argv, {
    timeout: cliTimeout(10000), env: {...process.env, VIF_LOG:undefined, VIF_REQUIRE_COMPLETE:undefined,
      VIF_FIXTURE_PORT:port && String(port), ...env}
  })
  assert.equal(stderr, '')
  return stdout
}

// CLI calls may share postings. Compare the evidence and total files,
// independent of whether another worker refreshed the index between calls.
const compare=({indexed,reused,...rest})=>({...rest,total:indexed+reused})

async function query([command,...args], port) {
  if (['read','search','locate','agg','web'].includes(command)) args.unshift('--json')
  return JSON.parse(await output([command,...args],port))
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'vif CLI '))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  return {
    root, put: (file, data) => writeFileSync(join(root,file), data),
    raw: args => query(['code_query','--root',root,JSON.stringify(args)])
  }
}

test('relative read keeps the root boundary and validates a batch before writing any bytes',async t=>{
  const {root,put}=workspace(t)
  put('plain','a\nb\n')
  put('empty','')
  put('bad','data\0')
  symlinkSync('plain',join(root,'alias'))
  const env={...process.env,VIF_LOG:'',VIF_REQUIRE_COMPLETE:'1'}
  const read=(...args)=>run(binary,['read',...args],{cwd:root,env})
  assert.equal((await read('plain')).stdout,'a\nb\n')
  assert.equal((await read('--no-headers','plain','empty','plain:2','empty','./plain')).stdout,'a\nb\nb\na\nb\n')
  assert.equal(JSON.parse((await read('plain','--json')).stdout).results[0].end,2)
  for (const name of ['bad','alias','../plain','.hidden'])
    await assert.rejects(read('--no-headers','plain',name),e=>e.code===1 && !e.stdout)
  await assert.rejects(run(binary,['read','file'],{cwd:'/',env}),/filesystem root/)
  put('plain','🦀'.repeat(64))
  assert.equal((await read('plain','--max-bytes','256')).stdout,'🦀'.repeat(64))
  put('plain','🦀'.repeat(65))
  await assert.rejects(read('plain','--max-bytes','256'),e=>e.code===3 &&
    Buffer.byteLength(e.stdout)<=256 && e.stdout.endsWith('[truncated]\n') && !e.stdout.includes('�'))
})

test('read keeps raw bytes, inclusive ranges, concatenation order and optional JSON', async t=>{
  const {root,put,raw}=workspace(t)
  const body='first\r\n\t"é"\\\r\nlast'
  put('one file',body)
  put('empty','')
  const read=(...specs)=>output(['read','--root',root,...specs])
  assert.equal(await read('one file'),body)
  assert.equal(await read('empty'),'')
  assert.equal(await read('one file:4'),'')
  assert.equal(await read('one file:2'),'\t"é"\\\r\n')
  assert.equal(await read('one file:2-'),'\t"é"\\\r\nlast')
  assert.equal(await read('one file:1-2'),'first\r\n\t"é"\\\r\n')
  const specs=['one file:3','one file:1-2']
  assert.equal(await read(...specs),'==> one file:3-3 <==\nlast\n==> one file:1-2 <==\nfirst\r\n\t"é"\\\r\n')
  assert.equal(await read(...specs,'--no-headers'),'lastfirst\r\n\t"é"\\\r\n')
  assert.deepEqual(await query(['read',...specs,'--root',root]),await raw({op:'read',ranges:[
    {path:'one file',start:3,end:3},{path:'one file',start:1,end:2}
  ]}))
})

test('wide ASCII runs still reject NUL and lone continuation bytes at every alignment',async t=>{
  const {root,put}=workspace(t)
  const mcp=server(t,root)
  const args={op:'read',ranges:[{path:'sample'}]}
  for (let i=8;i<72;i++) {
    for (const invalid of [0,0x80]) {
      const data=Buffer.alloc(80,0x61)
      data[i]=invalid
      put('sample',data)
      const {result}=await mcp.call('tools/call',{name:'code_query',arguments:args})
      assert.equal(result.isError,true)
      assert.match(result.content[0].text,/UTF-8/)
    }
    const valid='a'.repeat(i)+'🌎'+'x'.repeat(60)
    put('sample',valid)
    assert.equal((await mcp.query('code_query',args)).results[0].text,valid)
  }
})

test('large prefix reads retain exact output while validating and charging the full file',async t=>{
  const {root,put}=workspace(t)
  const block=128*1024, log=join(root,'metrics.jsonl')
  const head='first\nsecond\n'
  // Split UTF-8 across both the retained prefix and a discarded block.
  const body=head+'x'.repeat(block-head.length-2)+'🌎'+'y'.repeat(block-7)+'🌎'+'z'.repeat(block)+'\nlast'
  put('large',body)
  const read=(...args)=>output(['read','--root',root,...args])
  assert.equal(await read('large:1-2','--log',log),head)
  assert.equal(JSON.parse(readFileSync(log,'utf8')).input_bytes,Buffer.byteLength(body))
  assert.deepEqual(JSON.parse(await read('large:1-2','--json')).results,
    [{path:'large',start:1,end:2,text:head}])
  assert.equal(await read('large:1','large:4','--no-headers'),'first\nlast')
  for (const tail of [Buffer.of(0),Buffer.of(0xf0,0x9f,0x8c)]) {
    put('large',Buffer.concat([Buffer.from(body),tail]))
    await assert.rejects(read('large:1'),e=>!e.stdout && /UTF-8/.test(e.stderr))
  }
  put('large','x'.repeat(3*block))
  const clipped=await read('large:1','--max-bytes',String(block))
  assert.ok(Buffer.byteLength(clipped)<=block)
  assert.match(clipped,/\n\[truncated\]\n$/)
})

test('search merges overlapping context without duplicating lines or hiding adjacent hits',async t=>{
  const {root,put,raw}=workspace(t)
  put('a.ts','top\r\n\r\nhit 1\r\nHIT 2\r\nmiddle\r\nhit 3\r\nbottom')
  const args=['search','^hit \\d','a.ts','--root',root]
  const expected='1-top\n2-\n3:hit 1\n4:HIT 2\n5-middle\n6:hit 3\n7-bottom\n'
  for (const flags of [['-i','-C','2'],['--ignore-case','-C2'],['-i','--context','2']])
    assert.equal(await output([...args,...flags]),expected)
  assert.equal(await output(args),'3:hit 1\n6:hit 3\n')
  assert.equal(await output(['search','absent','a.ts','--root',root]),'')
  assert.deepEqual(await query([...args,'-i','-C2']),await raw({op:'search',pattern:'^hit \\d',
    paths:['a.ts'],ignore_case:true,context_lines:2}))
})

test('search shows filenames across paths, filters globs and only truncates for a real extra hit',async t=>{
  const {root,put}=workspace(t)
  put('a.ts','a\nhit\n')
  put('b.ts','hit again\n')
  put('c.log','hit ignored\n')
  put('.gitignore','c.log\n')
  const search=(...args)=>output(['search','hit','--root',root,...args])
  const result='a.ts:2:hit\nb.ts:1:hit again\n'
  assert.equal(await search('a.ts','b.ts','--limit','2'),result)
  assert.equal(await search('.'),result)
  assert.equal(await search('--globs','*.ts','!b.ts'),'a.ts:2:hit\n')
  assert.equal(await search('a.ts','--limit','1'),'2:hit\n')
  assert.equal(await search('a.ts','b.ts','--limit','1'),'a.ts:2:hit\n[truncated]\n')
  assert.equal(await search('a.ts','b.ts','-C1'),'a.ts-1-a\na.ts:2:hit\nb.ts:1:hit again\n')
})

test('plain byte budgets preserve UTF-8, distinguish literal markers and signal incomplete reads to the monitor',async t=>{
  const {root,put}=workspace(t)
  const strict=args=>output([...args,'--root',root],undefined,{VIF_REQUIRE_COMPLETE:'1'})
  put('marker','[truncated]\n')
  assert.equal(await strict(['read','marker']),'[truncated]\n')
  for (const [argv,body,expected] of [
    [['read','in','--max-bytes','256'],'🌎'.repeat(64),'🌎'.repeat(64)],
    [['search','🌎','in','--max-tokens','64'],'a'+'🌎'.repeat(63),'1:a'+'🌎'.repeat(63)+'\n']
  ]) {
    put('in',body)
    assert.equal(Buffer.byteLength(expected),256)
    assert.equal(await strict(argv),expected)
    put('in',body+'x')
    const cut=await output([...argv,'--root',root])
    assert.ok(Buffer.byteLength(cut)<=256)
    assert.doesNotMatch(cut,/�/)
    assert.match(cut,/\n\[truncated\]\n$/)
    await assert.rejects(strict(argv),e=>e.code===3 && e.stdout===cut && !e.stderr)
  }
  put('in','item\nitem\n')
  await assert.rejects(strict(['search','item','in','--limit','1']),e=>e.code===3)
  await assert.rejects(strict(['read','missing']),e=>e.code===1)
})

test('compact query metrics charge exact output bytes and omit patterns, contents and paths',async t=>{
  const {root,put}=workspace(t)
  const body='uniqueMarker é\nuniqueMarker x\n', log=join(root,'metrics.jsonl')
  put('private.txt',body)
  const read=await output(['read','private.txt:1','--root',root,'--log',log])
  const search=await output(['search','uniqueMarker','private.txt','--limit','1','--root',root],undefined,{VIF_LOG:log})
  const text=readFileSync(log,'utf8')
  const rows=text.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(r=>[r.tool,r.op,r.ok,r.truncated,r.input_bytes,r.output_bytes]),[
    ['code_query','read',true,false,Buffer.byteLength(body),Buffer.byteLength(read)],
    ['code_query','search',true,true,Buffer.byteLength(body),Buffer.byteLength(search)]
  ])
  assert.doesNotMatch(text,/uniqueMarker|private\.txt/)
})

test('invalid specs, regex, limits and conflicting flags fail without partial text',async t=>{
  const {root,put}=workspace(t)
  put('a','ok\n')
  for (const args of [['read'],['read','a:0'],['read','a:2-1'],['read','a:1-2-3'],['read','a:'],
    ['read','a','a:x'],['read','a','--json','--no-headers'],['read','a','--no-headers=1'],
    ['search'],['search','[','a'],['search','ok','a','-C11'],['search','ok','a','-C','x'],
    ['search','ok','a','-i','--ignore-case'],['search','ok','a','--limit','0'],['search','ok','a','--globs']])
    await assert.rejects(output([...args,'--root',root]),e=>e.code===1 && !e.stdout && /^vif: /.test(e.stderr))
})

test('CLI absolute operands have the same output as relative operands under the chosen project', async t => {
  const {root,put,raw}=workspace(t)
  mkdirSync(join(root,'src'))
  put('src/a file.ts', 'export function ready() {\n  return "/api/ready"\n}\n')
  put('events.log','id=1 status=500\nid=2 status=200\n')
  const file='src/a file.ts', absolute=join(root,file)
  for (const [args,spec] of [
    [['read'],file+':2-2'], [['search','/api/ready'],file],
    [['locate','ready','--paths'],file], [['agg','--where','status>=500','--mode','count'],'events.log']
  ]) {
    const local=await output([...args,spec,'--root',root])
    assert.ok(local.length>0)
    assert.equal(await output([...args,join(root,spec),'--root',root]),local)
  }
  const {stdout}=await run(binary,['read',absolute+':2-2'],{cwd:root,env:{...process.env,VIF_LOG:undefined}})
  assert.equal(stdout,'  return "/api/ready"\n')
  const mixed={op:'batch',queries:[
    {op:'read',ranges:[{path:absolute,start:2,end:2},{path:file,start:3}]},
    {op:'search',paths:[join(realpathSync(root),'src')],pattern:'/api/ready'},
    {op:'read',ranges:[{path:'/outside'}]},
    {op:'files',paths:[root+'/./src//']}
  ]}
  const batch=await raw(mixed)
  assert.deepEqual(batch.results[0].results.map(r=>r.path),[file,file])
  assert.equal(batch.results[1].results[0].path,file)
  assert.ok(batch.results[2].error)
  assert.equal(batch.results[3].results[0].path,file)
  assert.ok(!JSON.stringify(batch).includes(root))
  const mcp=server(t,root)
  const {result}=await mcp.call('tools/call',{name:'code_query',arguments:mixed.queries[0]})
  assert.equal(result.isError,true)
})

test('only the configured root may have an aliased parent, with no links or traversal within it', async t => {
  const {root,put}=workspace(t)
  for (const name of ['real','real/app','real/app2','real/app/sub']) mkdirSync(join(root,name))
  put('real/app/a','allowed\n')
  put('real/app/.hidden','hidden\n')
  put('real/app2/a','outside\n')
  symlinkSync('real',join(root,'alias'))
  symlinkSync('a',join(root,'real/app/link'))
  symlinkSync('../app2',join(root,'real/app/escape'))
  const project=join(root,'alias/app')
  const raw=path=>query(['code_query','--root',project,JSON.stringify({op:'read',ranges:[{path}]})])
  assert.equal((await raw(project+'/a')).results[0].path,'a')
  assert.equal((await raw(realpathSync(project)+'/a')).results[0].path,'a')
  for (const path of [project,project+'2/a',project+'/../app2/a',project+'/sub/../a',
    project+'/link',project+'/escape/a',project+'/.hidden',project+'/a\0suffix'])
    await assert.rejects(raw(path),err=>err.code===1 && !err.stdout)
  for (const argv of [['read',project+'/escape/a'],['search','outside',project+'2'],
    ['locate','allowed','--paths',project+'/link'],['agg',project+'/../app2/a']])
    await assert.rejects(output([...argv,'--root',project]),err=>err.code===1 && !err.stdout)
})

test('locate accepts multiple paths and keeps native root checks and output limits', async t => {
  const {root, put, raw} = workspace(t)
  put('a file.ts', 'export function doRetry() { return "' + 'x'.repeat(2000) + '" }\n')
  put('b.ts', 'function other() {}\n')
  put('a.test.ts', 'test("doRetry", () => doRetry())\n')
  const paths = ['a file.ts','b.ts','a.test.ts']
  const flags = ['--root',root,'--paths',...paths,'--depth','2','--limit=4','--globs','*.ts','--no-tests']
  const res = await query(['locate','Where is doRetry?',...flags,'--max-bytes','500','--max-tokens','64'])
  assert.deepEqual(compare(res), compare(await raw({op:'locate', query:'Where is doRetry?', paths, globs:['*.ts'],
    depth:2, limit:4, include_tests:false, max_bytes:500, max_tokens:64})))
  assert.equal(res.files,2)
  assert.equal(res.results[0].path,'a file.ts')
  assert.ok(res.truncated && Buffer.byteLength(JSON.stringify(res)) <= 256)
  symlinkSync('b.ts',join(root,'link.ts'))
  await assert.rejects(query(['locate','retry','--root',root,'--paths','link.ts']), /Links and special files/)
  await assert.rejects(query(['locate','retry','--root',root,'--paths','../outside']), /Parent, hidden/)
})

test('plain locate preserves code, keeps line references, and reports bounded omissions', async t => {
  const {root,put,raw} = workspace(t)
  const body = 'export function goNow() { return "go" }\n'
  put('one.ts',body)
  const args=['locate','goNow','--root',root]
  const text=await output(args)
  assert.equal(text,'one.ts:1\n'+body)
  assert.deepEqual(compare(JSON.parse(await output([...args,'--json']))),compare(await raw({op:'locate',query:'goNow'})))
  assert.match(await output(['locate','notFoundHere','--root',root]), /no matches/i)
  put('two.ts','function goNow() { return "'+'é'.repeat(1500)+'" }\n')
  const short=await output([...args,'--max-tokens','64'])
  assert.ok(Buffer.byteLength(short.trimEnd())<=256)
  assert.doesNotMatch(short,/�/)
  assert.match(short,/truncated|omitted/)
  await assert.rejects(output([...args,'--json=false']),/takes no value/)
  await assert.rejects(output([...args,'--json','--json']),/Duplicate/)
})

test('plain aggregation keeps counts, ties and zero-match guidance and strips terminal controls',async t=>{
  const {root,put}=workspace(t)
  put('events.log','k=abc\nk=abc\nk=def\nk=ghi\n')
  const flags=['agg','events.log','--group-by','k','--root',root]
  const text=await output([...flags,'--top','2'])
  assert.match(text,/^2  abc\n1  def\n/)
  assert.match(text,/4 matches.*3 distinct.*tie/)
  assert.equal(await output([...flags,'--mode','count']),'4\n')
  assert.match(await output([...flags,'--where','k=miss']), /0 matches[\s\S]*logfmt[\s\S]*k=abc/)
  assert.match(await output([...flags,'--mode','dedupe']),/^abc\ndef\nghi\n/)
  const log=join(root,'usage.jsonl')
  const measured=await output([...flags,'--log',log])
  assert.equal(JSON.parse(readFileSync(log)).output_bytes,Buffer.byteLength(measured)-1)
  put('events.log','k=abc\x1b[2J\n')
  assert.doesNotMatch(await output(flags),/\x1b/)
})

test('agg accepts mixed flags, comparison spacing and quoted commas',async t=>{
  const {root,put}=workspace(t)
  put('events.jsonl','{"env":"prod","region":"us","event":"failed","key":"a,b","status":503}\n')
  const args=['agg','events.jsonl','--root',root,'--mode','count']
  for (const where of [
    ['--where','env=prod','--where','region=us','--where','event=failed,status>=500'],
    ['--where=env=prod, region=us,event=failed','--where','status=500..599'],
    ['--where','env = prod, region = us, status >= 500, key = "a,b"'],
    ['--where','env=prod,','region=us,','status=[500, 599]']
  ]) assert.equal(await output([...args,...where]),'1\n')
  await assert.rejects(output([...args,'--where','env=prod','--where','env=dev']),/Duplicate/)
  await assert.rejects(output([...args,'--where','status >= bad']),/numeric/)
})

test('agg flag errors show how to filter, deduplicate and rank without a help call',async t=>{
  const {root,put}=workspace(t)
  put('events.log','status=200 id=a app=skip\nstatus=503 id=a app=api\nstatus=502 id=a app=mail\nstatus=500 id=b app=api\n')
  const args=['agg','events.log','--root',root]
  for (const bad of [['--filter','status=503'],['--unique-by'],['--unique'],['--dedupe='],['--fields']]) {
    await assert.rejects(output([...args,...bad]),err=>{
      assert.equal(err.code,1)
      assert.equal(err.stdout,'')
      assert.match(err.stderr,/--where .*--group-by .*--unique-by .*--top /)
      assert.ok(Buffer.byteLength(err.stderr) < 256)
      return true
    })
  }
  for (const name of ['--unique-by','--unique','--dedupe']) {
    const flags=[...args,'--where','status=500..599']
    assert.match(await output([...flags,name,'id','--group-by','app','--top','1']),/^2  api\n2 matches, 1 distinct/)
    assert.equal(await output([...flags,name+'=id','--mode','count']),'2\n')
    await assert.rejects(output([...flags,name,'id','--unique-by','app']),/Duplicate option --unique-by/)
    await assert.rejects(output([...flags,name,'--top','1']),/Missing value/)
    await assert.rejects(output([...flags,name,'a'.repeat(257)]),/256 bytes/)
  }
})

test('agg applies typed predicates and first-match ID deduplication across files', async t => {
  const {root, put, raw} = workspace(t)
  put('a.log','env=prod status=502 id=a ok=false service=api\nenv=dev status=503 id=b ok=false service=api\n')
  put('b.jsonl',[
    {env:'prod',status:503,id:'a',ok:false,service:'duplicate'},
    {env:'prod',status:504,id:'c',ok:false,service:'api'},
    {env:'prod',status:200,id:'d',ok:false,service:'skip'},
    {env:'prod',status:500,id:'e',ok:false,service:'mail'},
    {env:'prod',status:505,id:'f',ok:'false',service:'skip'}
  ].map(x=>JSON.stringify(x)).join('\n'))
  const paths = ['a.log','b.jsonl']
  const flags = ['agg','--root',root,...paths,'--group-by','service','--unique-by','id','--top','1']
  const expected = await raw({op:'aggregate',paths,where:{env:'prod',status:[500,599],ok:false},
    group_by:'service',unique_by:'id',top_k:1})
  assert.deepEqual(expected.results,[{value:'api',count:2}])
  for (const status of ['status=500..599','status=[500,599]','status>=500','status=>=500']) {
    assert.deepEqual(await query([...flags,'--where','env=prod,'+status+',ok=false']), expected)
  }
  const typed = ['agg','b.jsonl','--root',root,'--mode','count','--where','status=505']
  assert.equal((await query([...typed,'--where','ok=false'])).matches,0)
  assert.equal((await query([...typed,'--where','ok="false"'])).matches,1)
})

test('web projects multiple URLs, follows same-origin links and shares the raw output budget', async t => {
  const srv = createServer((req, res) => {
    if (req.url === '/data') {
      res.writeHead(200, {'Content-Type':'application/json'})
      res.end('{"items":[{"name":"Ada"}]}')
    } else {
      res.writeHead(200, {'Content-Type':'text/html'})
      res.end('<main>Retry '+req.url+'</main><aside>junk</aside><a href="/more">Continue</a>')
    }
  })
  srv.listen(0,'127.0.0.1')
  await once(srv,'listening')
  t.after(() => srv.close())
  const port = srv.address().port, base = 'http://127.0.0.1:'+port
  const urls = [base+'/index',base+'/guide']
  const log = join(workspace(t).root,'usage.jsonl')
  const res = await query(['web',...urls,'--query','Retry','--selector','main','--follow','1','--max-bytes','1800','--log',log],port)
  assert.deepEqual(res, await query(['web_query',JSON.stringify({
    urls, query:'Retry',selector:'main',follow_links:{max_pages:1},max_bytes:1800
  })],port))
  assert.equal(res.results.length,3)
  assert.match(res.results[2].data,/Retry \/more/)
  const event = JSON.parse(readFileSync(log,'utf8'))
  assert.equal(event.tool,'web_query')
  assert.equal(event.op,'fetch')
  assert.ok(event.ok && event.input_bytes>0)
  assert.equal(event.output_bytes,Buffer.byteLength(JSON.stringify(res)))
  assert.doesNotMatch(JSON.stringify(event),/http|Retry|index|guide/)
  const data = await query(['web',base+'/data','--path','$.items[0].name'],port)
  assert.match(JSON.stringify(data.results[0].data),/Ada/)
  const text = await output(['web',base+'/index','--follow','--query','Retry'],port)
  assert.ok(text.includes(base+'/index') && text.includes('miss') && text.includes('Retry /more'))
  assert.doesNotMatch(text,/\\n|"results"/)
  const before = await output(['web','--follow',base+'/index','--query','Retry'],port)
  assert.equal(before,text)
  assert.match(await output(['web','--follow=8',base+'/data'],port),/Ada/)
  assert.match(await output(['web','http://localhost.invalid/'],port),/outside configured fixture/)
  const short=await output(['web',...urls,'--follow','--max-bytes','256'],port)
  assert.ok(Buffer.byteLength(short.trimEnd())<=256)
  assert.match(short,/truncated/)
})

test('shortcuts reject bad input without falling back to a broader query or waiting on stdin', async () => {
  for (const args of [['locate'],['agg'],['web'],['locate','go','--depth','-1'],['locate','x','--paths'],
    ['locate','x','--max-tokens','63'],['locate','x','--depth','2abc'],['agg','f','--where','env=prod,env=dev'],
    ['agg','f','--where','oops'],['agg','f','--where','code>=x'],['agg','f','--where','code=[1,2'],
    ['web','no-url','--follow','17'],['web','no-url','--bogus'],['web','no-url','--selector','--follow','1']]) {
    await assert.rejects(query(args), error=>error.code===1 && error.stderr.startsWith('vif: ') && !error.stdout)
  }
})
