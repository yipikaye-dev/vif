import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {server} from './mcp.mjs'

function fixture(t, files) {
  const root=mkdtempSync(join(tmpdir(),'vif-search-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const [name,text] of Object.entries(files))writeFileSync(join(root,name),text)
  const client=server(t,root)
  return (pattern,options={})=>client.query('code_query',{op:'search',pattern,...options})
}

test('a mandatory literal may come from either branch and never anchors the entire file',async t=>{
  const filler='irrelevant row\n'.repeat(400)
  const search=fixture(t,{
    'a.txt':filler+'first_event\nafter\n',
    'b.txt':filler+'worker·latency = 42\r\nafter\r\n',
    'c.txt':filler+'worker latency = 99\n',
    'd.txt':filler+'WORKER·LATENCY = 12'
  })
  const pattern='^first_event$|worker.latency.*(42|12)$'
  const rows=await search(pattern,{context_lines:1})
  assert.deepEqual(rows.results.map(({path,line})=>[path,line]),[['a.txt',401],['b.txt',401]])
  assert.deepEqual(rows,await search('(?=)'+pattern,{context_lines:1}))
  assert.equal((await search(pattern,{ignore_case:true})).results.length,3)
})

test('optional atoms, nested branches, unsupported options and verbs preserve PCRE2 results',async t=>{
  const search=fixture(t,{
    'left.txt':'alpha_end\nalpha.x_end\nalpha12_end\nbeta\nΩmega\nfoo\nFOO\nfoo|bar\n',
    'right.txt':'ok\nok!\nokay\nAX\nb-end\nword\n👋\nétoile'
  })
  for(const pattern of [
    'alpha(?:\\.(x|y)|[0-9]+)?_end|beta', 'a(l(p|q)|z)*ha_end|ok!?$',
    '^ok!?$|^fo+o$', 'okay{0,2}|\\bword\\b', 'ok(?:ay)?|beta[x-z]*',
    'foo\\|bar|a?X', 'ok\\!?|Ωmega', 'ok|b?(-end)?', 'alpha|(?i:foo)',
    'alpha|(?i)OMEGA|étoile', '(?x) a l p h a', 'a(*ACCEPT)missing',
    'foo|(?<=b)-end', '\\Qfoo|bar\\E|ok', '\\x{41}X|a[[:alpha:]]+', 'alpha|'
  ]) {
    // An empty lookahead disables the literal shortcuts on the reference.
    assert.deepEqual(await search(pattern),await search('(?=)'+pattern),pattern)
  }
})

test('sparse alternatives seek in line order and verify grouped or quantified literals with PCRE2',async t=>{
  const gap='ordinary setting\r\n'.repeat(160)
  const search=fixture(t,{'settings.txt':[
    'PCRE2_DIR=lib',gap,'ZSTD_LIB=CURL_DIR',gap,'CURL_LIBRARY=lib',gap,'PCRE2_',
    'RegistrySiteMapStore.open','RegistrySiteMapStoreXopen','RegistrySiteMapStore👋open',
    'RegistrySiteMapStore..open','ProjectRegistry:open',gap,'RegistrySiteMapStore',
    'tools.length = 12','site_map_extract',gap,'toolsXlength = 6','tools.length = 7',
    'prefixABCDEFtail','prefixDEFABCtail','prefixtail','startAABend','startend',gap,'ZSTD_TAIL'
  ].join('\n')})
  const direct='CURL_|ZSTD_|PCRE2_'
  assert.deepEqual((await search(direct)).results.map(r=>r.text),
    ['PCRE2_DIR=lib','ZSTD_LIB=CURL_DIR','CURL_LIBRARY=lib','PCRE2_','ZSTD_TAIL'])
  assert.equal((await search('RegistrySiteMapStore.open')).results.length,3)
  for(const pattern of [
    direct,'RegistrySiteMapStore.open','(?:RegistrySiteMapStore|ProjectRegistry).open$',
    '^(?:CURL_|ZSTD_|PCRE2_).*','(CURL_|PCRE2_).*DIR|ZSTD_TAIL',
    'site_map_extract|tools.length.*(6|12)','prefix(?:ABC|DEF)+tail',
    '^prefix(?:ABC|DEF){2,3}tail$','^prefix(?:(?:ABC|DEF)+)?tail$',
    'start(?:AA|AB)?B?end','startA{2,3}Bend','start(?:AB|AAB){0,2}end',
    'start(?:AB|AAB|)end','start(?:AA|AB|AAB|B|C|D|E|F|G)end',
    'Registry(?:SiteMap)?Store.*open','(?:^ZSTD_|CURL_).+|^PCRE2_$'
  ]) {
    for(const options of [{context_lines:1},{limit:1}])
      assert.deepEqual(await search(pattern,options),await search('(?=)'+pattern,options),pattern)
  }
})

test('literal seeks check every SIMD lane, repeated endpoint bytes and the final unterminated line',async t=>{
  const expected=[]
  const lines=[]
  for(let i=0;i<64;i++) {
    lines.push('w....r '.repeat(32))
    const line='w....r '.repeat(16)+' '.repeat(i)+'worker'
    lines.push(line)
    expected.push([lines.length,line])
  }
  const search=fixture(t,{'lanes.txt':lines.join('\n')})
  for(const pattern of ['worker','no_such_word|worker','worker$','worker(?:A|B)?$']) {
    const result=await search(pattern)
    assert.deepEqual(result.results.map(({line,text})=>[line,text]),expected,pattern)
    assert.equal(result.truncated,false)
  }
})

test('shared literal scans preserve overlap, every starting offset, CRLF and short tails',async t=>{
  const keys=['serve_proxy','prefix_drift','output_shaper','output']
  const lines=[]
  for(let i=0;i<64;i++){
    lines.push('p....x o....t s...._ '.repeat(6))
    lines.push(' '.repeat(i)+keys[i%4]+' '+keys[(i+1)%4])
  }
  lines.push('☀prefix_drift','headroom','tiktoken','litellm','serve_proxy','output')
  const search=fixture(t,{'symbols':lines.join('\r\n')})
  for(const pattern of [
    'serve_proxy',keys.slice(0,2).join('|'),keys.slice(0,3).join('|'),keys.join('|'),
    '(?:serve_proxy|prefix_drift|output_shaper)','(?:serve|prefix)_(proxy|drift)',
    'headroom|tiktoken|litellm','output_shaper|output','x|prefix_drift|output',
    'prefix_drift|prefix_drift|output','^output$|serve_proxy','serve_proxy\r|output'
  ]) {
    for(const opts of [{},{limit:7,context_lines:2}])
      assert.deepEqual(await search(pattern,opts),await search('(?=)'+pattern,opts),pattern)
  }
})

test('resident regex programs preserve case options and independent matches through LRU turnover',async t=>{
  const files=Object.fromEntries(Array.from({length:27},(_,n)=>[
    'part-'+n+'.txt','State'+n+'=50\nstate'+n+'=51\n'
  ]))
  const search=fixture(t,files)
  const pattern='^State\\d+=(?:50|51)$'
  const verify=async()=>{
    for(const ignore_case of [false,true,false,true]){
      const rows=await search(pattern,{ignore_case})
      assert.equal(rows.results.length,ignore_case?54:27)
      assert.deepEqual(rows,await search('(?=)'+pattern,{ignore_case}))
    }
  }
  await verify()
  for(let n=0;n<70;n++){
    const rows=await search('^State\\d+='+n+'$',{paths:['part-0.txt']})
    assert.equal(rows.results.length,n===50?1:0)
  }
  await verify()
})
