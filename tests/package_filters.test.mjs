import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

function invoke(args,input,env={},status=0) {
  const result=spawnSync(binary,args,{input,timeout:cliTimeout(10000),maxBuffer:8*1024*1024,
    env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',...env}})
  assert.ifError(result.error)
  assert.equal(result.status,status,result.stderr.toString())
  assert.ok(result.stdout.length<=Buffer.byteLength(input),args.join(' '))
  return result
}
const filter=(kind,input)=>invoke(['filter',kind],input).stdout.toString()
const packages=fn=>Array.from({length:80},(_,i)=>fn(i)).join('\n')+'\n'
const installLogs=[
  ['npm-install','npm http fetch GET 200 https://example.test/pkg\n','npm warn ERESOLVE overriding peer dependency','added 80 packages'],
  ['pnpm-install','Progress: resolved 80, reused 50, downloaded 30\n','WARN Issues with peer dependencies','Packages: +80 -3'],
  ['yarn-install','verbose 0.223 Fetching package\n➤ YN0013: package fetched\n','➤ YN0086: peer dependencies incorrectly met','Done in 3s.'],
  ['bun-install','Resolving dependencies\n','warn: incorrect peer dependency','80 packages installed'],
  ['pip-install','Collecting sample\nUsing cached sample.whl\n','WARNING: dependency conflict','Successfully installed api-1'],
  ['uv-sync','Preparing demo\nDownloaded demo\n','warning: incompatible dependency','Installed 80 packages'],
  ['uv-pip-install','Downloading sample\n','warning: failed to hardlink files','Uninstalled 3 packages']
]
const fixtures=installLogs.map(([kind,progress,warning,summary])=>
  [kind,progress.repeat(80)+warning+'\n'+summary+'\n',[warning,summary]])
fixtures.push(
  ['npm-audit','# npm audit report\ndemo <2.1.0\nSeverity: high\nAdvisory - https://example.test/alert\n'+
    'fix available via npm audit fix\n'+packages(i=>'node_modules/parent'+i+'/node_modules/demo')+'1 high severity vulnerability\n',
    ['demo <2.1.0','Severity: high','https://example.test/alert','fix available via npm audit fix','1 high severity vulnerability']],
  ['pnpm-audit','┌─────────┬─────────────────┐\n'+'├─────────┼─────────────────┤\n'.repeat(40)+
    '│ Package          │ demo            │\n│ Patched versions │ >=2.1.0         │\n2 vulnerabilities found\nSeverity: 2 high\n',
    ['Package │ demo','Patched versions │ >=2.1.0','Severity: 2 high']],
  ['npm-outdated','Package           Current    Wanted    Latest    Location                         Depended by\n'+
    packages(i=>'pkg'+i+'               1.0.0      1.2.0     2.0.0     node_modules/pkg'+i+'                   demo'),
    ['pkg79 1.0.0 1.2.0 2.0.0 node_modules/pkg79 demo']]
)

test('package filters keep warnings, counts, dependency versions and remedies',()=>{
  for(const [kind,raw,signals] of fixtures) {
    const out=filter(kind,raw)
    assert.ok(Buffer.byteLength(out)<Buffer.byteLength(raw),kind)
    for(const signal of signals) assert.ok(out.includes(signal),kind+' missing '+signal)
    for(const input of ['small output\n',raw+'\0','unrecognized text\t   with spaces\n'.repeat(80),
                         JSON.stringify({logs:raw},null,2)]) assert.equal(filter(kind,input),input)
  }
})

test('package inventories count satisfied pip packages and retain upgrades and removals',()=>{
  const pip=packages(i=>'Requirement already satisfied: sample-'+i+' in ./lib')+
    'Successfully installed '+packages(i=>'sample-'+i+'-1.0.0').trim().split('\n').join(' ')+'\n'
  assert.equal(filter('pip-install',pip),'Successfully installed 80 packages\n[already satisfied: 80]\n')
  const uv='Installed 80 packages in 0.54s\n'+packages(i=>' + example-'+i+'==2.1.0')+
    ' - removed==0.1.0\n ~ changed==3.4.5\n'
  const out=filter('uv-sync',uv)
  for(const evidence of ['Installed 80','example-0','72 more packages added','removed==0.1.0','changed==3.4.5'])
    assert.ok(out.includes(evidence),evidence)
  const error='npm http fetch GET 200 example.test/package\n'.repeat(100)+'npm verbose Error: disk full\nnpm verbose error: broken peer dependency\n'
  assert.match(filter('npm-install',error),/npm verbose Error: disk full\nnpm verbose error: broken peer dependency/)
})

test('mock package run forwards argv and exit code, preserving install failures',t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-packages-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for(const name of ['npm','pnpm','yarn','bun','uv','pip'])
    writeFileSync(join(dir,name),'#!/bin/sh\nprintf "%s\\n" "$@" >&2\n/bin/cat\nexit "$MOCK_EXIT"\n',{mode:0o700})
  for(const [kind,raw] of fixtures) {
    const argv=kind.split('-')
    for(const code of [0,23]) {
      const input=code ? raw+'ERROR: Could not resolve peer conflict\n' : raw
      const {stdout,stderr}=invoke(['run','--',...argv],input,{PATH:dir,MOCK_EXIT:String(code)},code)
      assert.equal(stderr.toString(),argv.slice(1).join('\n')+'\n')
      assert.equal(stdout.toString(),filter(kind,input),kind)
      if (code) assert.match(stdout.toString(),/ERROR: Could not resolve peer conflict/)
    }
  }
})
