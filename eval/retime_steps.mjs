// Ask the running loopback monitor to migrate explicitly selected local
// clock gaps. Never load a shell, submit prompts, or open a second log writer.
import {realpathSync} from 'node:fs'
import {basename} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

export async function retimeSteps({port=4173,cwd,ids},print=console.log) {
  if(!Number.isInteger(port)||port<1||port>65535||!cwd||!ids.length||
      ids.length>200||ids.some(id=>!/^[a-f0-9]{32}$/.test(id)))throw Error('usage')
  const root=realpathSync(cwd), origin='http://127.0.0.1:'+port
  const request=(path,opts)=>fetch(origin+path,{...opts,redirect:'error',signal:AbortSignal.timeout(5000)})
  const page=await request('/')
  const token=(await page.text()).match(/<meta name="vif-token" content="([a-f0-9]{48})">/)?.[1]
  if(!page.ok||!token)throw Error('monitor')
  const headers={origin,'content-type':'application/json','x-vif-token':token}
  let skipped=0
  for(const id of new Set(ids)) {
    const read=async()=>{
      const r=await request('/api/state?tab=steps&id='+id)
      if(!r.ok)throw Error('monitor')
      return (await r.json()).steps.rows.find(row=>row.id===id)
    }
    const row=await read()
    const skip=why=>{skipped++;print(id+'  skipped · '+why)}
    if(!row || row.status!=='unmatched' || row.web || row.mode!=='step' || !row.rerun ||
       row.cwd_name!==basename(root)) {
      skip('no eligible local clock gap in this folder')
      continue
    }
    const response=await request('/api/rerun',{method:'POST',headers,
      body:JSON.stringify({type:'step',id,cwd:root,unmatched:true})})
    if(!response.ok) {
      skip(response.status===400?'check original folder, files and read support':'monitor unavailable')
      continue
    }
    const {rerun_ms}=await response.json()
    let updated
    const deadline=Date.now()+30000
    do {
      await sleep(100)
      updated=await read()
      if(updated?.rerun_ms===rerun_ms && !['pending','replaying'].includes(updated.status))break
    }while(Date.now()<deadline)
    if(updated?.rerun_ms!==rerun_ms||!updated?.local||updated.status!=='done'){
      skip('no completed local pair')
      continue
    }
    const {base,vif}=updated
    print(id+'  Standard Codex '+base.ms.toFixed(3)+' ms  Vif '+vif.ms.toFixed(3)+' ms  '+
      (base.ms/vif.ms).toFixed(2)+'×  '+base.bytes+' → '+vif.bytes+' B')
  }
  return skipped
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    const {values,positionals}=parseArgs({allowPositionals:true,options:{
      cwd:{type:'string'},port:{type:'string',default:'4173'}}})
    const skipped=await retimeSteps({port:Number(values.port),cwd:values.cwd,ids:positionals})
    if(skipped)process.exitCode=1
  } catch(error) {
    console.error(error.message==='usage'||error.code?.startsWith('ERR_PARSE_ARGS')?
      'Usage: node eval/retime_steps.mjs --cwd PROJECT [--port 4173] STEP_ID ...':
      'Check the project folder and the local monitor running with --watch --ui.')
    process.exitCode=2
  }
}
