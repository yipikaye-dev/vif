// Private CLI bridge, launched *by the sandboxed shell* in a disposable
// workspace. Never attach an execution-capable MCP server to the host.
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

function runCheck() {
  const {spawnSync}=require('node:child_process')
  const argv=process.argv.slice(2)
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'run_check',arguments:{argv,timeout_ms:30000,max_bytes:16384}
  }}
  try {
    const child=spawnSync(require('node:path').join(__dirname,'vif'),
      ['mcp','--allow-exec','--check-argv',JSON.stringify(argv)],{
        input:JSON.stringify(request)+'\n',encoding:'utf8',timeout:35000,maxBuffer:131072,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,
          TMP:process.env.TMP,TEMP:process.env.TEMP,VIF_WEB_CACHE:'0',VIF_FIXTURE_PORT:'0'}
      })
    const response=JSON.parse(child.stdout)
    if (child.status!==0 || response.id!==1 || response.result?.isError) throw Error()
    const text=response.result.content[0].text
    const result=JSON.parse(text)
    process.stdout.write(text+'\n')
    process.exitCode=result.timed_out?124:result.exit_code===0?0:1
  } catch {
    console.error('Check unavailable. Use a supported local build or test command.')
    process.exitCode=2
  }
}

export function installCheck(bin) {
  writeFileSync(join(bin,'vif-run-check'),'#!/usr/bin/env node\n('+runCheck.toString()+')()\n',
    {flag:'wx',mode:0o700})
}
