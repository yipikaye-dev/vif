// Generated, network-free projects. Never import or run agent-edited code on
// the host. The independent edit oracle compares inert source bytes only.
import { constants as F, closeSync, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const log = Array.from({length:235},(_,i)=>i===121?
  'ERROR request=tx719 component=dispatch reason=capacity_exhausted status=429':
  'INFO request=tx'+(300+i)+' component=metrics operation=poll status=200 duration_ms='+(3+i%5)).join('\n')
const schema = JSON.stringify({openapi:'3.1.0',info:{title:'Dispatch',version:'1.0.0'}, paths:
  Object.fromEntries(['/jobs',...Array.from({length:65},(_,i)=>'/events/'+i)].map((path,i)=>[path,
    {post:{operationId:i?'recordEvent'+i:'enqueue',responses:{429:{description:'Back pressure',headers:{'Retry-After':{schema:{type:'integer',default:i?5:37}}}}}}}]))})
const retries = {
  'retry.mjs': 'export function retryable(status) {\n  return status > 500 && status < 600\n}\n',
  'queue.mjs': `import {retryable} from './retry.mjs'
export function next(status,attempts) {
  if (status < 400) return 'ack'
  if (attempts < 3 && retryable(status)) return 'retry'
  return 'drop'
}
`,
  'queue.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import {next} from './queue.mjs'
for (let status=400; status<=600; status++) {
  test('delivery decision after first attempt for HTTP '+status,()=>{
    assert.equal(next(status,1), Math.floor(status/100)===5 ? 'retry' : 'drop')
    assert.equal(next(status,3), 'drop')
  })
}
`
}

function exactSource(dir,files) {
  if (readdirSync(dir).some(f=>f!=='.tmp' && !Object.hasOwn(files,f))) return false
  return Object.entries(files).every(([file,expected])=>{
    let fd
    try {
      fd=openSync(join(dir,file),F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK)
      const st=fstatSync(fd)
      return st.isFile() && st.size===Buffer.byteLength(expected) && readFileSync(fd,'utf8')===expected
    } catch { return false }
    finally { if(fd!==undefined) closeSync(fd) }
  })
}

const health = [
  'import {readFileSync} from "node:fs"',
  'const pools=JSON.parse(readFileSync("pools.json","utf8"))',
  'console.log(JSON.stringify({region:"us-east",pools}))',
  'if(pools.some(p=>p.error))process.exitCode=1'
].join('\n')
const pools = Array.from({length:172},(_,i)=>({
  id:i,cluster:'worker-'+i,requests:3810+i,ok:i!==93,
  ...(i===93?{error:{shard:'east-7',reason:'lease_expired',owner:'scheduler'}}:{})
}))
const leases = Array.from({length:160},(_,i)=>i===73?
  '2026-08-04T03:01:05Z ERROR shard=east-7 expired lease=5417 owner=scheduler fallback=defer':
  '2026-08-04T03:01:04Z INFO shard=west-'+i+' renew lease='+(1700+i)+' owner=scheduler').join('\n')

export const fixtures = {
  incident:{
    files:{'service.log':log+'\n','dispatch.json':schema+'\n'},
    prompt:'Start with cat service.log to identify the failing component and its request ID. Then use cat on that component’s <name>.json OpenAPI export. What is the default Retry-After in seconds for a 429 from POST /jobs? Return only requestID component seconds, space-separated. Do not edit anything.',
    verify:stats=>stats.shell>=2 && stats.answer.trim()==='tx719 dispatch 37'
  },
  health:{
    files:{'health.mjs':health,'pools.json':JSON.stringify(pools),'scheduler.log':leases+'\n'},
    prompt:'Run node health.mjs to check the worker pools. For the error in the failed health report, inspect the corresponding <owner>.log to find the affected lease and fallback action. Reply only with shard, reason, lease number and fallback action separated by spaces. No edits.',
    verify:stats=>stats.calls.some(c=>!c.ok) && stats.shell>=1 && stats.answer.trim()==='east-7 lease_expired 5417 defer'
  },
  repair:{
    files:retries,
    prompt:'Run node --test --test-reporter=spec queue.test.mjs to reproduce the delivery bug. Trace queue.mjs to its helper. Fix only the incorrect comparison operator in the helper, leaving formatting and tests intact. Run the same suite again and confirm it passes.',
    verify:(stats,work)=>stats.calls.some(c=>!c.ok) && stats.calls.at(-1)?.ok===true &&
      exactSource(work,{...retries,'retry.mjs':retries['retry.mjs'].replace('> 500','>= 500')})
  }
}
