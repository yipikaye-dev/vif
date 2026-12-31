// Offline MCP measurements, independent of model trials. Optional token counts
// use js-tiktoken from NODE_PATH and never change the native binary.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createRequire} from 'node:module'
import {cpus, platform, tmpdir} from 'node:os'
import {join} from 'node:path'
import {server, binary} from '../tests/mcp.mjs'
import {fixtureServer, setup, tasks} from './fixtures.mjs'

const tokenize = process.argv.includes('--tokens') ?
  createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base') : null
function measure(text) {
  return {bytes:Buffer.byteLength(text), tokens:tokenize?.encode(text,[],[]).length}
}
const rounds = 25
const ms = start => +(performance.now() - start).toFixed(3)
function stats(timings) {
  const sorted = timings.slice().sort((a,b)=>a-b)
  return {median_ms:sorted[Math.floor(sorted.length/2)],p95_ms:sorted[Math.ceil(sorted.length*0.95)-1],ms:timings}
}
const results = {
  os:platform(), cpu:cpus()[0].model, rounds,
  binary_sha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
  tokenizer:tokenize ? 'o200k_base' : null
}
const host=await fixtureServer()
const cases=tasks(host.base,'agent')
async function run(name, test) {
  const task=cases[name]
  const root=mkdtempSync(join(tmpdir(),'vif-retrieval-'))
  let close
  try {
    setup(root,task)
    host.select(task)
    const s=server({after:fn=>{close=fn}},root,task.fixturePort)
    await s.call('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'bench',version:'1'}})
    s.send({jsonrpc:'2.0',method:'notifications/initialized'})
    await s.call('ping')
    await test(s,task,root)
  } finally {
    try { await close?.() } finally { rmSync(root,{recursive:true,force:true}) }
  }
}

try {
  for(const name of ['code','repo']) await run(name,async(s,task,root)=>{
    const args={op:'locate',query:task.question,paths:['src','tests']}
    const request=async()=>{
      const start=performance.now()
      const packet=await s.query('code_query',args)
      const elapsed=ms(start)
      const text=packet.results.map(row=>row.text).join('\n')
      for(const value of Object.values(task.expected)) assert(text.includes(String(value)))
      return {elapsed,packet}
    }
    const {elapsed,packet}=await request()
    assert.equal(packet.indexed,packet.files)
    const reused=[],changed=[]
    for(let i=0;i<rounds;i++){
      const warm=await request()
      assert.equal(warm.packet.reused,packet.files)
      reused.push(warm.elapsed)
      appendFileSync(join(root,'src/routes.ts'),'\n')
      const edit=await request()
      assert.equal(edit.packet.indexed,1)
      assert.equal(edit.packet.reused,packet.files-1)
      changed.push(edit.elapsed)
    }
    results[name]={files:packet.files,first_ms:elapsed,warm:stats(reused),one_edit:stats(changed),
      response:measure(JSON.stringify(packet))}
  })
  // Replay plausible requests on the same data. Matching a recorded byte
  // length is compatible with a query, but cannot identify its arguments.
  await run('incidents',async(s,task)=>{
    const tools=(await s.call('tools/list')).result.tools
    const schema=tools.find(t=>t.name==='code_query').inputSchema.properties
    const requests={
      count:{mode:'count'}, countMiss:{mode:'count',group_by:'missing'},
      rankMiss:{group_by:'missing'}, top5:{top_k:5}, top10:{top_k:10},
      top10Schema:{top_k:10,include_schema:true}, allGroups:{top_k:100}
    }
    if(schema.unique_by) requests.unique={top_k:5,unique_by:'trace'}
    const base={op:'aggregate',paths:['logs'],where:{env:'prod',region:'us',event:'failed'},group_by:'group'}
    results.incidents={}
    for(const [name,options] of Object.entries(requests)){
      const r=await s.query('code_query',{...base,...options})
      if(options.group_by==='missing'){
        assert.equal(r.matches,0)
        assert.equal(r.samples.length,2)
      } else if(!options.mode){
        assert.deepEqual(r.results.slice(0,5).map(x=>[x.value,x.count]),task.expected.top)
      }
      results.incidents[name]={...measure(JSON.stringify(r)),matches:r.matches,rows:r.results.length,
        schema:Array.isArray(r.samples),tied_at_cutoff:r.tied_at_cutoff}
    }
  })
  await run('manual',async(s,task)=>{
    const query='production EU settlement replay policy'
    const urls=[host.base+'/manual.html']
    const timings={default:[],ranked:[]}, packets={}
    for(let n=-2;n<rounds;n++){
      for(const kind of (n%2 ? ['default','ranked']:['ranked','default'])){
        const args=kind==='default'?{urls}:{urls,query}
        const start=performance.now()
        const packet=await s.query('web_query',args)
        const elapsed=ms(start)
        if(n>=0)timings[kind].push(elapsed)
        packets[kind]=packet
        const [page]=packet.results
        assert(!page.error && page.status===200)
        assert(page.omitted_headings?.length)
        if(kind==='ranked')
          for(const value of Object.values(task.expected)) assert(page.data.includes(String(value)))
      }
    }
    results.manual={query,html:measure(task.files['manual.html'])}
    for(const kind of Object.keys(timings))
      results.manual[kind]={...stats(timings[kind]), response:measure(JSON.stringify(packets[kind]))}
  })
  console.log(JSON.stringify(results,null,2))
} finally { host.close() }
