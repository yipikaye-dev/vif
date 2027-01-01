import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from '../tests/mcp.mjs'
import {batchReads,localTimingPlan,planStep,stepInputs,stepNotes,webURL} from './step_plan.mjs'
import {safeCommand} from './step_data.mjs'

const query = q=>['vif','code_query',JSON.stringify(q)]
const page = q=>['vif','web_query',JSON.stringify(q)]
const top = [['sort'],['uniq','-c'],['sort','-rn'],['head','-n','3']]
function plan(...stages) {
  const result=planStep(stages)
  assert.ok(result,JSON.stringify(stages))
  assert.ok(!result.note || stepNotes.includes(result.note))
  assert.ok(safeCommand(stages.flat().join(' ')))
  for (const pipeline of result.pipelines) {
    assert.ok(safeCommand(pipeline.flat().join(' ')))
    for (const stage of pipeline) {
      const inputs=stepInputs(stage)
      assert.ok(inputs)
      if (inputs.paths.length && stage[0]!=='vif') assert.deepEqual(stage.slice(-inputs.paths.length),inputs.paths)
    }
  }
  return result
}
function translated(...stages) {
  const {observed,pipelines}=plan(...stages)
  assert.equal(observed,'base')
  assert.equal(pipelines.length,1)
  assert.equal(pipelines[0].length,1)
  assert.equal(pipelines[0][0][0],'vif')
  return pipelines[0][0]
}
function native(...stages) {
  return JSON.parse(translated(...stages)[2])
}

function control(stages,options) {
  return localTimingPlan(stages,planStep(stages),options)
}

test('local report steps require exact read-only operands and a fixed stock program',()=>{
  const id='0123456789abcdef', file='blobs/'+id+'.txt'
  assert.deepEqual(plan(['vif','blob',file]).pipelines,[[['cat',file]]])
  assert.deepEqual(plan(['vif','blob',file,'--head','2']).pipelines,[[['head','-n','2',file]]])
  assert.deepEqual(plan(['vif','blob',file+':2-3']).pipelines,[[['sed','-n','2,3p',file]]])
  const [[awk]]=plan(['vif','stats','usage.jsonl','--json']).pipelines
  assert.equal(awk[0],'awk')
  awk[3]='{system("whoami")}'
  assert.equal(stepInputs(awk),null)
  for (const args of [['blob',id],['blob','--list'],['blob','--gc'],['blob','../'+file],
    ['blob',file+':4-2'],['blob',file,'--lines','3-'],['blob',file,'--head','0'],
    ['stats','usage.jsonl'],['stats','--json'],['stats','--json','/tmp/usage.jsonl'],
    ['stats','--json','../usage.jsonl'],['stats','--json','.codex/usage.jsonl'],
    ['stats','usage.jsonl','--json','--watch'],['stats','--json','a.jsonl','b.jsonl']]) {
    const argv=['vif',...args]
    assert.equal(planStep([argv]),null,argv.join(' '))
    assert.equal(stepInputs(argv),null,argv.join(' '))
  }
})

test('stock timing preserves search flags, file listing, sort, stdin and head boundaries',()=>{
  assert.deepEqual(control([['rg','-n','cliHint|adding --limit 1','--glob','!*.json','eval','tests']]),
    [[['rg','--no-config','--no-follow','-n','-g','!*.json','--','cliHint|adding --limit 1','eval','tests']]])
  assert.deepEqual(control([['rg','-n','watcher\\.poll','eval/live_ab.mjs']]),
    [[['rg','--no-config','--no-follow','-n','--','watcher\\.poll','eval/live_ab.mjs']]])
  assert.deepEqual(control([['rg','--files','-g*.js'],['sort'],['head','-2']]),
    [[['rg','--no-config','--no-follow','--files','-g','*.js','--'],['sort'],['head','-n','2']]])
  assert.deepEqual(control([['cat','a'],['rg','-Fi','-m2','a.b'],['head','-3']]),
    [[['cat','a'],['rg','--no-config','--no-follow','--no-heading','-F','-i','-m','2','--','a.b'],['head','-n','3']]])
  assert.deepEqual(control([['cat','a'],['grep','-nE','foo|bar']]),
    [[['cat','a'],['grep','-n','-E','-e','foo|bar']]])
  assert.deepEqual(control([['cat','-n','a']]),[[['cat','-n','a']]])
  assert.deepEqual(control([['find','src','-name','*.js','-type','f','-maxdepth','2']]),
    [[['find','-P','src','-maxdepth','2','-type','f','-name','*.js','-print']]])
  const rank=control([['awk','{print $2}','events.log'],...top])
  assert.deepEqual(rank[0][0],['awk','-v','N=2','{print $N}','events.log'])
  assert.deepEqual(rank[0].slice(1),top)
  for (const argv of [['find','-P','src','-exec','helper'],['find','-L','.','-print'],['cat','-n','-v','a'],
    ['grep','-r','-e','x','.'],['grep','-f','file','-e','x','a'],['awk','-v','N=1','{system($N)}','file'],
    ['rg','--no-config','--no-follow','--no-heading','--pre','helper','--','x','.']]) {
    assert.equal(stepInputs(argv),null)
  }
  assert.deepEqual(control([['grep','-r','needle','src']]),[[['grep','-r','-D','skip','-e','needle','src']]])
  assert.equal(control([['sed','-n','1,2p','a','b']]),null)
  assert.equal(control([['head','-n','2','a','b']]),null)
})

test('multi-file and recursive grep keep search, case and head options with non-following controls',()=>{
  const base=['grep','-r','-D','skip','-n','-i']
  for (const tail of [['head','-30'],['head','-n','30']]) {
    for(const argv of [['grep','-rn','-i','needle','src','tests'],
        ['grep','-Rin','needle','src','tests'],['grep','--recursive','-ni','needle','src','tests']]) {
      assert.deepEqual(control([argv,tail]),[[[...base,'-e','needle','src','tests'],['head','-n','30']]])
      assert.deepEqual(translated(argv,tail),['vif','search','needle','src','tests','-i','--limit','30'])
    }
    assert.deepEqual(translated(['rg','-n','link|popstate','eval/ui.test.mjs'],tail),
      ['vif','search','link|popstate','eval/ui.test.mjs','--limit','30'])
  }
  assert.deepEqual(control([['grep','-nEH','x|y','first','other']]),[[['grep','-n','-E','-H','-e','x|y','first','other']]])
  assert.deepEqual(control([['grep','-rn','--include=*.js','-i','needle']]),
    [[[...base,'--include=*.js','-e','needle','.']]])
  assert.deepEqual(translated(['grep','-rn','--include=*.js','-i','needle']),
    ['vif','search','needle','.','-i','--globs','*.js'])
  for(const argv of [['grep','-R','-D','skip','-e','x','.'],['grep','-r','-D','read','-e','x','.'],
    ['grep','-r','-D','skip','-e','x'],['grep','-r','-D','skip','-S','-e','x','.'],
    ['grep','-r','-D','skip','-e','x','../outside'],['grep','-n','-e','x','a','-f','out']])
    assert.equal(stepInputs(argv),null)
  assert.equal(planStep([['cat','a'],['grep','-rn','x']]),null)
  assert.equal(planStep([['grep','-n','x']]),null)
})

test('basic grep and Vif search agree on literal BRE punctuation, anchors and classes',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'vif-basic-grep-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const env={LC_ALL:'C',VIF_LOG:'',HOME:cwd}
  const file='calls.txt'
  writeFileSync(join(cwd,file),'server(t)\nserverXt\nfoo+.js\nfoo(.js\nfoo|.js\na(b){2}+?|c\na^b$c\n*abc\n')
  const run=([name,...args])=>execFileSync(name==='vif'?binary:'/usr/bin/grep',args,{cwd,env,encoding:'utf8'})
  for (const [pattern,converted] of [
    ['server(t','server\\(t'],
    ['a(b){2}+?|c','a\\(b\\)\\{2\\}\\+\\?\\|c'],
    ['^foo[()+?|].*\\.js$','^foo[()+?|].*\\.js$'],
    ['[[:alpha:]]+','[[:alpha:]]\\+'],
    ['a^b$c','a\\^b\\$c'],['*abc','\\*abc'],
  ]) {
    const original=['grep','-n',pattern,file]
    const target=translated(original)
    assert.deepEqual(target,['vif','search',converted,file])
    assert.deepEqual(control([original]),[[['grep','-n','-e',pattern,file]]])
    assert.equal(run(target),run(original),pattern)
  }
  assert.deepEqual(translated(['grep','-nE','foo(bar)|baz',file]),['vif','search','foo(bar)|baz',file])
  assert.deepEqual(translated(['grep','-nF','foo.*(bar)',file]),['vif','search','-F','foo.*(bar)',file])
  for (const pattern of ['a\\(b\\)','a\\+','[broken','a\\','foo\\1'])
    assert.equal(planStep([['grep','-n',pattern,file]]),null)
})

test('local search patterns remain literal even when they look like assignments or emails',()=>{
  for (const pattern of ['password=foo','token=123','developer@example.org','api_key']) {
    assert.deepEqual(planStep([['rg','-n',pattern,'src']]).pipelines,[[['vif','search',pattern,'src']]])
    assert.deepEqual(planStep([query({op:'search',pattern})]).pipelines[0][0].slice(-3),['--',pattern,'.'])
  }
})

test('local vif controls use canonical argv, including validated batch paths and head',()=>{
  const locate=['vif','locate','Where is VIF_ENABLE_PDF defined?','--paths','CMakeLists.txt','--limit','1']
  assert.deepEqual(control([locate]),[[locate]])
  assert.deepEqual(control([locate,['head','-3']]),[[locate,['head','-n','3']]])
  const batch=query({op:'batch',queries:[{op:'read',ranges:[{path:'a'}]},{op:'files',paths:['test']}]})
  assert.deepEqual(control([batch]),[[batch]])
  assert.deepEqual(stepInputs(batch).paths,['a','test'])
  assert.equal(stepInputs(query({op:'batch',queries:[{op:'read',paths:['../outside']}]})),null)
  assert.equal(stepInputs(query({op:'batch',queries:[{op:'run_check'}]})),null)
})

test('only explicit allowWeb can generate a single verified GET control',()=>{
  const url='https://example.org/docs'
  const allow={allowWeb:true}
  const cli=['vif','web',url,'--query','retry','--first-match']
  const request=page({requests:[{url,selector:'main'}]})
  for (const argv of [['curl','-fsS',url],cli,request]) {
    assert.equal(control([argv]),null)
    assert.equal(control([argv],{allowWeb:1}),null)
    const [[stage]]=control([argv],allow)
    assert.deepEqual(stepInputs(stage).urls,[url])
  }
  assert.deepEqual(control([cli],allow),[[cli]])
  assert.deepEqual(control([request],allow),[[request]])
  for (const stages of [[['curl','-L',url]],[['curl',url],['head','-2']],[['vif','web',url,'--follow','3']],
    [['vif','web',url,'--cache-dir','cache']],[['vif','web','http://localhost/']],
    [page({urls:[url,url]})],[page({urls:[url],headers:{}})],[page({urls:[url],follow_links:{max_pages:1}})]])
    assert.equal(control(stages,allow),null)
})

test('file and range reads translate both ways, preserving endpoints and batch order',()=>{
  assert.deepEqual(translated(['head','-n','5','CMakeLists.txt']),['vif','read','CMakeLists.txt:1-5'])
  assert.deepEqual(translated(['cat','file one','two']),['vif','read','file one','two',
    '--no-headers','--max-bytes','131072','--max-tokens','32768'])
  assert.deepEqual(translated(['sed','-n','8,20p','eval/live_watch.mjs']),['vif','read','eval/live_watch.mjs:8-20'])
  assert.deepEqual(translated(['sed','-n','10p','src/a']),['vif','read','src/a:10'])
  assert.deepEqual(translated(['sed','-n','10,$p','src/a']),['vif','read','src/a:10-'])
  assert.deepEqual(translated(['cat','a'],['head','-12']),['vif','read','a:1-12'])
  const read=['vif','read','a:1-4','b','c:10','d:2-','--no-headers','--max-tokens','300']
  assert.deepEqual(control([read]),[[read]])
  assert.deepEqual(plan(read).pipelines,[[['head','-n','4','a']],[['cat','b']],
    [['sed','-n','10,10p','c']],[['sed','-n','2,$p','d']]])
  const json=['vif','read','a','b','--json']
  assert.deepEqual(control([json]),[[json]])
  assert.deepEqual(control([['vif','read','--','a:2']]),[[['vif','read','a:2']]])
  assert.equal(planStep([['vif','read','a','--json','--no-headers']]),null)
  const q={op:'read',ranges:[{path:'eval/live_watch.mjs',start:8,end:20}]}
  assert.deepEqual(plan(query({op:'batch',queries:[q,{op:'read',paths:['a','b']}]})).pipelines,
    [[['sed','-n','8,20p','eval/live_watch.mjs']],[['cat','a','b']]])
})

test('batch consecutive read ranges in order without crossing a search boundary',()=>{
  const reads=Array.from({length:10},(_,i)=>plan(['cat','file'+i]).pipelines[0])
  const search=plan(['rg','-n','term','.']).pipelines[0]
  const batched=batchReads([...reads,search,reads[2],reads[2]])
  assert.equal(batched.length,3)
  assert.deepEqual(batched[0][0].slice(0,2),['vif','read'])
  assert.ok(batched[0][0].includes('--no-headers'))
  assert.deepEqual(stepInputs(batched[0][0]).paths,reads.map((_,i)=>'file'+i))
  assert.deepEqual(batched[1],search)
  assert.deepEqual(stepInputs(batched[2][0]).paths,['file2','file2'])
  assert.equal(stepInputs(query({op:'read',ranges:Array(129).fill({path:'a'})})),null)
})

test('a trailing head on a Vif search or graph lookup bounds the stock pipeline too',()=>{
  for (const [cmd,tail,n] of [
    [['vif','search','a|b','src'],['head','-95'],95],
    [['vif','search','x','a','--limit','20'],['head','-n','3'],3],
    [['vif','search','x','a','--limit','3'],['head','-20'],3],
    [['vif','pack','HTTP connection'],['head','-17'],17],
    [['vif','locate','HTTP connection'],['head'],10]
  ]) {
    const [pipeline]=plan(cmd,tail).pipelines
    assert.equal(pipeline.length,2)
    assert.equal(pipeline[0][0],'rg')
    assert.deepEqual(pipeline[1],['head','-n',String(n)])
  }
  assert.equal(plan(['vif','search','x','a']).pipelines[0].length,1)
  assert.equal(planStep([['vif','search','x','a'],['head','-1','other']]),null)
})

test('regex, fixed strings, file discovery and lexical lookup use safe argv and disclose approximations',()=>{
  assert.deepEqual(translated(['rg','-n','server|usage','eval/ui.mjs']),['vif','search','server|usage','eval/ui.mjs'])
  assert.deepEqual(translated(['grep','-n','watch','eval/live_watch.mjs']),['vif','search','watch','eval/live_watch.mjs'])
  const q=translated(['rg','-ni','--glob=*.mjs','-C','2','event','.'],['head','-5'])
  assert.deepEqual(q,['vif','search','event','.','-i','-C','2','--globs','*.mjs','--limit','5'])
  assert.deepEqual(control([q]),[[q]])
  assert.deepEqual(plan(['vif','search','foo','b','--ignore-case','--context','2','--json']).pipelines,
    [[['rg','--no-config','--no-follow','-n','-i','-C','2','--','foo','b']]])
  assert.deepEqual(control([['vif','search','foo','--json']]),[[['vif','search','foo','--json']]])
  assert.deepEqual(control([['vif','search','-C2','foo']]),[[['vif','search','foo','-C','2']]])
  assert.deepEqual(control([['vif','search','--context=0','foo']]),[[['vif','search','foo','-C','0']]])
  assert.equal(planStep([['vif','search','foo','-C11']]),null)
  assert.deepEqual(translated(['rg','-e','-needle','a']),['vif','search','--','-needle','a'])
  assert.deepEqual(translated(['cat','a'],['grep','-F','a.b']),['vif','search','-F','a.b','a'])
  const pat='[-_][a-z]{1,24}'
  const fixed=['vif','search','-F',pat,'.','--globs','!*.json','--limit','13']
  assert.deepEqual(translated(['rg','-n','-F',pat,'.','--glob','!*.json'],['head','-13']),fixed)
  assert.deepEqual(control([fixed]),[[fixed]])
  assert.deepEqual(plan(['vif','search','--fixed-strings',pat,'src']).pipelines,
    [[['rg','--no-config','--no-follow','-n','-F','--',pat,'src']]])
  assert.deepEqual(translated(['rg','-Fw','a.b','a']),['vif','search','\\b(?:a\\.b)\\b','a'])
  assert.deepEqual(native(['rg','--files','-g','*.cpp','src']).globs,['*.cpp'])
  const find=plan(['find','src','-maxdepth','1','-type','f','-name','*.js'])
  assert.match(find.note,/depth/)
  assert.deepEqual(JSON.parse(find.pipelines[0][0][2]),{op:'files',paths:['src'],globs:['*.js']})
  const locate=plan(['vif','locate','Where is VIF_ENABLE_PDF defined?','--paths','CMakeLists.txt','--limit','1'])
  assert.equal(locate.observed,'vif')
  assert.match(locate.note,/Approximate.*keyword/)
  assert.deepEqual(locate.pipelines[0][0].slice(-3),['--','VIF_ENABLE_PDF','CMakeLists.txt'])
  assert.deepEqual(locate.pipelines[0][1],['head','-n','1'])
  const pattern='--pre=ignored'
  assert.deepEqual(plan(query({op:'search',pattern})).pipelines[0][0].slice(-3),['--',pattern,'.'])
})

test('rank only recognizes strict awk projections, histograms and count pipelines',()=>{
  const q=native(['cat','events.log'],...top)
  assert.deepEqual(q,{op:'aggregate',mode:'rank',paths:['events.log'],top_k:3})
  assert.equal(native(['sort','events.log'],['uniq','-c']).top_k,10000)
  const field=native(['awk','{print $2}','events.log'],...top)
  const hist=native(['awk','{counts[$2]++} END {for (k in counts) print counts[k], k}','events.log'],...top.slice(2))
  assert.deepEqual(hist,field)
  assert.equal(field.group,1)
  assert.equal(field.pattern,'^\\s*(?:\\S+\\s+){1}(\\S+)')
  const base=plan(query(q))
  assert.deepEqual(base.pipelines[0],[['sort','events.log'],['uniq','-c'],['sort','-k1,1nr','-k2'],['head','-n','3']])
})

test('structured aggregation uses fixed awk code with data-only operands, across JSON and flags',()=>{
  const args={op:'aggregate',paths:['workers.log'],where:{env:'prod',status:[500,599]},
    group_by:'service',unique_by:'request_id',top_k:3}
  const cli=plan(['vif','agg','workers.log','--where','env=prod,status=500..599',
    '--group-by','service','--unique-by','request_id','--top','3'])
  const mcp=plan(query(args))
  assert.deepEqual(cli,mcp)
  for (const flag of ['--unique','--dedupe']) {
    const stages=[['vif','agg','workers.log',flag,'request_id','--group-by','service']]
    const p=plan(...stages)
    assert.deepEqual(p,plan(['vif','agg','workers.log','--unique-by','request_id','--group-by','service']))
    assert.deepEqual(localTimingPlan(stages,p),
      [[['vif','agg','workers.log','--group-by','service','--unique-by','request_id']]])
    assert.equal(planStep([[...stages[0],'--unique-by','another']]),null)
  }
  const awk=cli.pipelines[0][0]
  assert.equal(awk[0],'awk')
  assert.match(cli.note,/logfmt/)
  assert.equal(awk[7],plan(['vif','agg','events.log','--group-by','region']).pipelines[0][0][7])
  const changed=awk.slice()
  changed[7]+=' END{print 1}'
  assert.equal(stepInputs(changed),null)
  const altered=awk.slice()
  altered[2]='G=;cmd'
  assert.equal(stepInputs(altered),null)
})

test('offline smoke measures real native and stock fixed templates on the same files',t=>{
  if(!existsSync(binary)) return t.skip('Native binary has not been built')
  const cwd=mkdtempSync(join(tmpdir(),'vif-plan-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const env={LC_ALL:'C',VIF_LOG:'',VIF_WEB_CACHE:'0',PATH:'/usr/bin:/bin',HOME:cwd}
  const run=([name,...args],input='')=>execFileSync(name==='vif'?binary:'/usr/bin/'+name,args,
    {cwd,env,encoding:'utf8',input,timeout:name==='vif'?cliTimeout(5000):5000})
  writeFileSync(join(cwd,'workers.log'),[
    'env=prod status=501 service=api id=1','env=prod status=502 service=api id=1',
    'env=prod status=502 service=web id=2','env=test status=500 service=test id=3',
    'env=prod status=200 service=ok id=4','{"env":"prod","status":502,"service":"api","id":5}'
  ].join('\n')+'\n')
  const input=query({op:'aggregate',paths:['workers.log'],where:{env:'prod',status:[500,599]},
    group_by:'service',unique_by:'id',top_k:3})
  const expected=JSON.parse(run(input)).results
  assert.deepEqual(expected,[{count:2,value:'api'},{count:1,value:'web'}])
  const out=plan(input).pipelines[0].reduce((s,a)=>run(a,s),'')
  assert.deepEqual(out.trim().split('\n').map(line=>{
    const [count,value]=line.trim().split(/\s+/)
    return {count:Number(count),value}
  }),expected)
  const match=plan(['awk','{print $1}','workers.log'],...top).pipelines[0][0]
  assert.equal(JSON.parse(run(match)).results[0].count,4)
  const all=plan(['sort','workers.log'],['uniq','-c']).pipelines[0][0]
  assert.equal(JSON.parse(run(all)).matches,6)
})

test('only literal public GET seeds are used and redirects, tokens and guessed links are excluded',()=>{
  const url='https://example.org/docs'
  assert.deepEqual(native(['curl','-fsS',url]),{urls:[url]})
  const web=plan(['vif','web',url,'--query','configuration','--follow','4'])
  assert.deepEqual(web.pipelines,[[['curl','-q','-fsS','--max-time','10','--',url]]])
  assert.match(web.note,/original URLs/)
  assert.deepEqual(plan(page({requests:[{url,selector:'h1'}],follow_links:{max_pages:4}})).pipelines,web.pipelines)
  assert.equal(stepInputs(page({urls:[url],follow_links:{max_pages:2}})),null)
  for (const suffix of ['?id=1','?q=C%2B%2B+HTTP%2F2&page=2','?a=foo%20bar&a=2&lang=en','?q=why?','?q=100%25']) {
    const target=url+suffix
    assert.ok(webURL(target),target)
    assert.deepEqual(native(['curl','-s',target]),{urls:[target]})
    assert.equal(plan(['vif','web',target]).pipelines[0][0].at(-1),target)
  }
  for (const candidate of [url+'#auth','http://user:pass@example.org',
      ...['?token=x','?x=1&api%5Fkey=x','?x=%3Fpassword%3Dabc','?%2574oken=x','?X-Amz-Signature=x',
        '?access_token=x','?sid=x','?auth=x','?password=x','?sig=x','?q=Bearer%20abc','?q='+'ghp'+'_test',
        '?q=%FF','?q=a%0ab','?q=x#bad','?query=%'].map(q=>url+q),
      'http://127.1','http://192.168.0.1','http://localhost','http://[::1]','http://service.internal',
      'http://intranet','file:///etc/hosts','https://example.org:8040/',url+'/../.env']) {
    assert.equal(webURL(candidate),false,candidate)
    assert.equal(planStep([page({urls:[url,candidate]})]),null)
  }
  for(const option of ['-L','-O','-K','--upload-file','--data','--header','--location','-X','-u'])
    assert.equal(planStep([['curl',option,url]]),null)
})

test('reject traversal, unknown commands, unsupported stages and arbitrary scripts or options',()=>{
  for (const candidate of ['../parent','./../above','logs/../keys','/etc/hosts','~/.env','-f',
      '.env','nested/.git/config','a;touch f','a=b','x\ny','$(pwd)','dir\\name']) {
    assert.equal(planStep([['cat',candidate]]),null,candidate)
    assert.equal(planStep([query({op:'read',ranges:[{path:candidate}]})]),null)
    assert.equal(planStep([['vif','read',candidate+':1-2']]),null)
    assert.equal(planStep([['vif','search','match',candidate]]),null)
  }
  for (const spec of ['a:0','a:3-2','a:1:3','a:1-2-','a:','a:2147483648','a:1-0','a:2p'])
    assert.equal(stepInputs(['vif','read',spec]),null,spec)
  for (const op of ['read','search'])
    for (const flag of ['--root','--log','--cache-dir','--allow-exec']) {
      assert.equal(stepInputs(['vif',op,'a',flag,'file']),null)
      assert.equal(planStep([['vif',op,'a',flag,'file']]),null)
    }
  assert.equal(planStep([['rg','-e','--log=a','file']]),null)
  for(const stages of [
    [],null,[[]],[['echo','not a read']], [['cat','a'],['tee','out']], [['head','-n','0','a']],
    [['sed','-n','1p;w output','a']], [['rg','--pre','helper','test','.']], [['find','.','-delete']],
    [['awk','{system("not-a-read")}','events'],...top], [['sort','-o','out'],['uniq','-c']],
    [['sort','a'],['uniq','-c','out']], [['cat','a'],['sort'],['uniq -c']],
    [['vif','agg','--where','run=x;cmd','a']], [['vif','web','https://example.org','--cache-dir','d']],
    [['vif','locate','query','--log','d']], [['vif','run_check','script']],
    [query({op:'read',ranges:[{path:'a',start:3,end:1}]})], [query({op:'read',paths:['x'],args:'malformed'})],
    [query({op:'aggregate',paths:['a'],where:{env:{x:1}}})], [page({urls:['https://example.org'],headers:{}})],
    [query({op:'batch',queries:[{op:'files'},{op:'run_check'}]})], [query({op:'search',pattern:'bad\npattern'})]
  ]) assert.equal(planStep(stages),null,JSON.stringify(stages))
})
