import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {linkSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary,server} from './mcp.mjs'

function tree(t) {
  const root=mkdtempSync(join(tmpdir(),'vif-scan-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const put=(path,text)=>writeFileSync(join(root,path),text)
  const cli=(...args)=>execFileSync(binary,['search','--root',root,...args],{
    encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,VIF_LOG:undefined}})
  return {root,put,cli}
}

test('explicit CLI files bypass ignores, while directories, globs and code_query retain them',async t=>{
  const {root,put,cli}=tree(t)
  mkdirSync(join(root,'src'))
  put('.gitignore','src/ignored\n')
  put('src/.gitignore','fixture\n')
  put('src/ignored','marker 1\n')
  put('src/fixture','marker 2\n')
  put('src/normal','marker 3\n')
  assert.equal(cli('marker','src/ignored'),'1:marker 1\n')
  assert.equal(cli('marker','src/fixture','src/ignored','src/fixture'),
    'src/fixture:1:marker 2\nsrc/ignored:1:marker 1\n')
  assert.equal(JSON.parse(cli('marker','src/fixture','--json')).results[0].text,'marker 2')
  assert.equal(cli('marker','src'),'src/normal:1:marker 3\n')
  assert.equal(cli('marker','src/ignored','--globs','*'),'')
  const m=server(t,root)
  const q={op:'search',paths:['src/fixture','src/ignored'],pattern:'marker'}
  assert.equal((await m.query('code_query',q)).files,0)
  assert.equal((await m.query('code_query',{...q,respect_gitignore:false})).files,2)
  symlinkSync(join(root,'src'),join(root,'alias'))
  symlinkSync('normal',join(root,'src/link'))
  linkSync(join(root,'src/ignored'),join(root,'hard'))
  put('src/binary','marker\u0000')
  for(const path of ['../outside','alias/normal','src/link','hard','src/ignored','src/binary','.gitignore'])
    assert.throws(()=>cli('marker',path))
})

test('ordered parallel matches span multiple batches without double counts, skipped inflation or context bleed',async t=>{
  const {root,put,cli}=tree(t)
  const expected=[]
  const pattern='^start_event$|worker.latency.*(42|12)$'
  for(let i=0;i<10;i++) {
    mkdirSync(join(root,'sub'+i))
    put('sub'+i+'/.gitignore','*.tmp\n')
    put('sub'+i+'/ignored.tmp','start_event\n')
    for(let j=0;j<26;j++) {
      const path='sub'+i+'/'+String(j).padStart(2,'0')+'.txt'
      const hit=j%8===0
      const body=hit?(j?'worker·latency 42':'start_event'):'worker latency 80'
      put(path,'α '+i+'\n'+body+'\nβ '+j+'\n')
      if(hit)expected.push({path,line:2,text:body,before:['α '+i],after:['β '+j]})
    }
  }
  put('zz-binary','not text\0')
  const m=server(t,root)
  const q={op:'search',pattern,context_lines:1,paths:['.','sub0']}
  for(let i=0;i<4;i++){
    const rows=await m.query('code_query',q)
    assert.equal(rows.files,260)
    assert.equal(rows.skipped,1)
    assert.equal(rows.truncated,false)
    assert.deepEqual(rows.results,expected)
  }
  const limited=await m.query('code_query',{...q,limit:1})
  assert.equal(limited.files,9)
  assert.equal(limited.skipped,undefined)
  assert.equal(limited.truncated,true)
  assert.deepEqual(limited.results,expected.slice(0,1))
  assert.equal(cli(pattern,'--limit','2','.'),'sub0/00.txt:2:start_event\nsub0/08.txt:2:worker·latency 42\n[truncated]\n')
  const direct=expected.map(r=>r.path).reverse()
  assert.equal(cli(pattern,...direct),expected.slice().reverse().map(r=>r.path+':2:'+r.text+'\n').join(''))
})

test('case folding, disjoint context, overlapping hits and an unterminated UTF-8 line',t=>{
  const {put,cli}=tree(t)
  put('input','begin\nÉvénement 42\nadjacent\none\ntwo\nthree\néVÉNEMENT 12\nÉvénement 12\nend 🐾')
  assert.equal(cli('-i','-C1','événement (12|42)$','input'),
    '1-begin\n2:Événement 42\n3-adjacent\n--\n6-three\n7:éVÉNEMENT 12\n8:Événement 12\n9-end 🐾\n')
})

test('fixed-string directory scans treat the whole argument literally and preserve UTF-8 and context',async t=>{
  const {root,put,cli}=tree(t)
  const needle='[-_][a-z]{1,24}'
  const quoted=String.raw`\[-_\]\[a-z\]\{1,24\}`
  put('first.ts','before\nprefix '+needle+' suffix\nafter\n_a\n')
  put('omit.json',needle+'\n')
  put('second.ts','A|B\nA\nB\ncafé.\n--weird*\nback\\slash\n')
  const tail=['.','--globs','!*.json','-C','1','--limit','13']
  assert.equal(cli('-F',needle,...tail),'first.ts-1-before\nfirst.ts:2:prefix '+needle+' suffix\nfirst.ts-3-after\n')
  assert.equal(cli(quoted,...tail),cli('--fixed-strings',needle,...tail))
  assert.equal(cli('-F','A|B','.'),'second.ts:1:A|B\n')
  assert.equal(cli('-F','-i','CAFÉ.','.'),'second.ts:4:café.\n')
  assert.equal(cli('-F','--','--weird*','.'),'second.ts:5:--weird*\n')
  assert.equal(cli('-F','back\\slash','.'),'second.ts:6:back\\slash\n')
  assert.throws(()=>cli('--fixed-strings=false','a','.'))
  assert.throws(()=>cli('-F','--fixed-strings','a','.'))
  const query={op:'search',pattern:needle,paths:['.'],globs:['!*.json'],context_lines:1,limit:13,fixed_strings:true}
  assert.deepEqual(await server(t,root).query('code_query',query),JSON.parse(cli('-F',needle,...tail,'--json')))
})

test('parallel cutoff preserves the first N results and bills only files that were scanned',t=>{
  const {root,put,cli}=tree(t)
  const needle='[hit]'
  const body=('before\n'+needle+'\nafter\n').repeat(16)
  for(let n=0;n<160;n++) put(String(n).padStart(3,'0')+'.txt',body)
  const args=['-F',needle,'.','--globs','*.txt','--json','--max-bytes','131072','--max-tokens','32768']
  const reference=JSON.parse(cli(...args,'--limit','1000'))
  const log=join(root,'usage.log')
  for (const limit of [1,13,16,17,100,127,300]) {
    const result=JSON.parse(cli(...args,'--limit',String(limit),'--log',log))
    assert.equal(result.truncated,true)
    assert.equal(result.files,Math.floor(limit/16)+1)
    assert.deepEqual(result.results,reference.results.slice(0,limit))
  }
  const events=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(events.length,7)
  // Every file has 16 matches. Even if all six workers claim a file before
  // the first finishes, none needs to open the rest of the 160-file batch.
  for(const entry of events.slice(0,2)) {
    assert.ok(entry.input_bytes>=body.length && entry.input_bytes<=6*body.length,entry.input_bytes)
  }
  // Exactly N hits must be distinguished from a clipped N+1th match.
  const exact=JSON.parse(cli('-F',needle,'000.txt','001.txt','--limit','32','--json'))
  assert.equal(exact.results.length,32)
  assert.equal(exact.truncated,false)
})

test('fast glob forms preserve negation, nested directory and escaped wildcard semantics',t=>{
  const {root,put,cli}=tree(t)
  mkdirSync(join(root,'sub'))
  put('.gitignore','/root.txt\n*.tmp\n!ok.tmp\nname\\*.txt\n')
  for(const file of ['root.txt','sub/root.txt','foo.tmp','ok.tmp','name*.txt','name1.txt']) put(file,'x\n')
  assert.equal(cli('-F','x','.'),'name1.txt:1:x\nok.tmp:1:x\nsub/root.txt:1:x\n')
  assert.equal(cli('-F','x','.','--globs','*.txt','!name1.txt'),'sub/root.txt:1:x\n')
})
