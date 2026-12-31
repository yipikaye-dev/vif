// VIF_BIN=build-release/vif node eval/zero_fork.mjs [--samples 60]
import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {VifClient} from '../sdk/node/vif-client.mjs'

const {values} = parseArgs({options:{samples:{type:'string'}}})
const samples = Number(values.samples ?? 60), warmups = 4
assert(Number.isSafeInteger(samples) && samples>0)
assert(process.env.CODEX_SANDBOX==null && process.env.VIF_NO_DAEMON!=='1','requires daemon access')
delete process.env.VIF_LOG
delete process.env.VIF_ZSH_RECONNECT
const root = fileURLToPath(new URL('..',import.meta.url))
const bin = resolve(process.env.VIF_BIN || join(root,'build-release/vif'))
const zsh = '/bin/zsh', rg = execFileSync('which',['rg'],{encoding:'utf8'}).trim()
const quote = arg => "'"+arg.replaceAll("'","'\\''")+"'"
const cmd = argv => argv.map(quote).join(' ')
const init = 'eval "$(vif shell-init zsh)"'
const temp = mkdtempSync(join(tmpdir(),'vif-bench-'))
const guard = join(temp,'vif'), script = join(temp,'init.zsh')
const env = {HOME:homedir(),PATH:dirname(bin)+':'+process.env.PATH,LC_ALL:'C'}
if(process.env.VIF_DAEMON_DIR) env.VIF_DAEMON_DIR = process.env.VIF_DAEMON_DIR

function fixtures() {
  const name = 'contract.ts'
  writeFileSync(join(temp,name),'export const foo = "example";\n'.repeat(128))
  const seed = readFileSync(join(temp,name))
  const read = (label,cwd,path,start=15,end=50) => ({label,cwd,stock:['/usr/bin/sed','-n',start+','+end+'p',path],
    vif:['read',path+':'+start+'-'+end]})
  const reads = [read('15-50',temp,name),read('50-105',temp,name,50,105)]
  const sizes = [250,1024].map(kib=>{
    const path = kib+'.ts'
    writeFileSync(join(temp,path),Buffer.alloc(kib*1024,seed.every(b=>b<128) ? seed : 'some text\n'))
    return read(kib+' KiB',temp,path)
  })
  const search = (label,pattern,path='native/proxy.cpp') => ({label,cwd:root,
    stock:[rg,'--no-config','--no-follow','-n','--',pattern,path],vif:['search',pattern,path]})
  const pattern = 'serve_proxy|prefix_drift|output_shaper'
  const head = {label:'head 30',cwd:root,stock:['/usr/bin/head','-n','30','CMakeLists.txt'],vif:['read','CMakeLists.txt:1-30']}
  return {bytes:seed.length,shell:[...reads,head,search('literal','serve_proxy'),search('alternation',pattern)],
    sdk:[...reads,...sizes,search('directory',pattern,'native')]}
}

// Reverse each successive pair of rounds and rotate the first arm across pairs.
function order(arms,i) {
  const offset = arms.length===2 ? 0 : (i>>1)%arms.length
  const rotated = arms.slice(offset).concat(arms.slice(0,offset))
  return i%2 ? rotated.reverse() : rotated
}
function summarize(times) {
  const result = {}
  for(const [name,values] of Object.entries(times)) {
    assert.equal(values.length,samples)
    assert(values.every(t=>t>0))
    values.sort((a,b)=>a-b)
    const median = (values[(samples-1)>>1]+values[samples>>1])/2
    result[name] = {median_us:+median.toFixed(1),p95_us:+values[Math.ceil(samples*.95)-1].toFixed(1)}
  }
  return result
}
function hot({label,cwd,stock,vif}) {
  const reference = execFileSync(stock[0],stock.slice(1),{cwd,env})
  assert(reference.length)
  const commands = {stock:cmd(stock),cli:cmd([bin,...vif]),persistent:'vif '+cmd(vif),
    reconnect:"VIF_ZSH_RECONNECT=1 _VIF_FD='' _VIF_PID='' vif "+cmd(vif)}
  const times = {stock:[],cli:[],persistent:[],reconnect:[]}
  const sequence = Array.from({length:samples+warmups},(_,i)=>order(Object.keys(commands),i)).flat()
  // Keep the original descriptor in scope while temporarily shadowing it for
  // reconnect. No command substitutions, pipes, or external timers in the loop.
  const code = `set -e
zmodload zsh/datetime
${init}
PATH=${quote(temp)}:/usr/bin:/bin
typeset -F 6 start
for arm in ${sequence.join(' ')}; do
  case $arm in
${Object.entries(commands).map(([arm,action])=>`    ${arm}) start=$EPOCHREALTIME; ${action} ;;`).join('\n')}
  esac
  printf '%.3f\\n' $(( (EPOCHREALTIME-start)*1000000 )) >&2
  if [[ $arm = persistent ]]; then [[ -n $_VIF_FD ]] || exit 70; fi
done`
  const {status,stdout,stderr,error} = spawnSync(zsh,['-fc',code],{
    cwd,env,stdio:['ignore','pipe','pipe'],maxBuffer:16<<20,timeout:60000})
  if(error) throw error
  assert.equal(status,0,stderr.toString().slice(-400))
  const us = stderr.toString().trim().split('\n').map(Number)
  assert.equal(us.length,sequence.length)
  assert.equal(stdout.length,reference.length*sequence.length)
  sequence.forEach((arm,i)=>{
    assert(stdout.subarray(i*reference.length,(i+1)*reference.length).equals(reference),label+' '+arm)
    if(i>=4*warmups) times[arm].push(us[i])
  })
  return {label,bytes:reference.length,...summarize(times)}
}

function spawnCommand([exe,...args],cwd) {
  return new Promise((ok,fail)=>{
    const child = spawn(exe,args,{cwd,env,stdio:['ignore','pipe','pipe'],timeout:15000})
    const out = [], err = []
    child.stdout.on('data',chunk=>out.push(chunk))
    child.stderr.on('data',chunk=>err.push(chunk))
    child.on('error',fail).on('close',status=>ok({status,stdout:Buffer.concat(out),stderr:Buffer.concat(err)}))
  })
}
async function compare({label,cwd,stock},arms) {
  const reference = execFileSync(stock[0],stock.slice(1),{cwd,env})
  assert(reference.length)
  const times = Object.fromEntries(Object.keys(arms).map(k=>[k,[]]))
  const normalize = b => label==='directory' ? Buffer.from(b.toString().split('\n').sort().join('\n')) : b
  for(let i=0;i<samples+warmups;i++) for(const arm of order(Object.keys(arms),i)) {
    const start = performance.now()
    const {status,stdout,stderr} = await arms[arm]()
    const elapsed = (performance.now()-start)*1000
    assert.equal(status,0,stderr.toString())
    assert.equal(stderr.length,0)
    if(arm==='empty' || arm==='modules') assert.equal(stdout.length,0)
    else assert(normalize(stdout).equals(normalize(reference)),label+' '+arm)
    if(i>=warmups) times[arm].push(elapsed)
  }
  return {label,bytes:reference.length,...summarize(times)}
}
async function oneShot(row) {
  const run = code => ()=>spawnCommand([zsh,'-fc',code],row.cwd)
  const query = 'vif '+cmd(row.vif)
  return compare(row,{empty:run(':'),modules:run('zmodload zsh/system zsh/net/socket'),
    stock:run(cmd(row.stock)),cli:run('command '+query),
    eval:run(init+'; '+query+' && [[ -n $_VIF_FD ]]'),
    source:run('source '+quote(script)+'; '+query+' && [[ -n $_VIF_FD ]]')})
}

try {
  // Keep discovery outside the hot measurements. A silent CLI fallback is a
  // benchmark failure, not a successful SDK or persistent-shell measurement.
  writeFileSync(guard,'#!/bin/sh\n[ "$1" = daemon ] || exit 76\nexec '+quote(bin)+' "$@"\n',{mode:0o700})
  execFileSync(bin,['daemon','start'],{env})
  writeFileSync(script,execFileSync(bin,['shell-init','zsh'],{env}))
  const {bytes,shell,sdk} = fixtures()
  const persistent = shell.map(hot)
  const fresh = [await oneShot(shell[0]),await oneShot(shell[1])]
  const client = new VifClient({bin:guard}), node = []
  try {
    for(const row of sdk) node.push(await compare(row,{stock:()=>spawnCommand(row.stock,row.cwd),
      sdk:()=>client.exec(row.vif,{cwd:row.cwd})}))
  } finally { await client.close() }
  const python = JSON.parse(execFileSync('python3',['-B',join(root,'eval/zero_fork.py')],{
    env,input:JSON.stringify({samples,warmups,guard,sdk})}))
  for(const row of python.results) { Object.assign(row,summarize(row.times)); delete row.times }
  console.log(JSON.stringify({arch:process.arch,version:process.version,samples,warmups,
    fixture:'synthetic',bytes,persistent,fresh,node,python},null,2))
} finally { rmSync(temp,{recursive:true,force:true}) }
