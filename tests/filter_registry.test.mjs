import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'

const raw = 'tick 1\ntick 2\nwarning: disk\nresult\n'
const reduced = 'warning: disk\nresult\n'
function spec(name='sample', match=['task','list'], extra='') {
  return 'name='+JSON.stringify(name)+'\nmatch='+JSON.stringify(match)+"\nstrip=['^tick']\n"+extra
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vif-config-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const user=join(root,'.config','vif','filters'), project=join(root,'.vif','filters')
  for (const dir of [user,project]) mkdirSync(dir,{recursive:true,mode:0o700})
  const file=(dir,slug,body=spec(slug))=>{
    const path=join(dir,slug+'.toml')
    writeFileSync(path,body,{mode:0o600})
    return path
  }
  for (const cmd of ['task','gh','helm','flyctl']) writeFileSync(join(root,cmd),
    '#!/bin/sh\n/bin/cat\nexit "$MOCK_STATUS"\n',{mode:0o700})
  const call=(args,input='',env={},status=0)=>{
    const r=spawnSync(binary,args,{cwd:root,timeout:cliTimeout(7000),encoding:'utf8',input,env:{
      ...process.env,PATH:root+':'+process.env.PATH,HOME:root,VIF_ROUTE_BYPASS:'',VIF_LOG:'',
      VIF_PROJECT_FILTERS:'',MOCK_STATUS:'0',...env}})
    assert.ifError(r.error)
    assert.equal(r.status,status,r.stderr+r.stdout)
    return r
  }
  const list=env=>JSON.parse(call(['filter','--list','--json'],'',env).stdout)
  return {root,user,project,file,call,list}
}

test('native names are reserved, private user filters match the longest exact argv prefix',t=>{
  const {root,user,file,call,list}=fixture(t)
  file(user,'sample')
  file(user,'narrow',spec('details',['task','list','two words']).replace('^tick','^result'))
  file(user,'shadow',spec('git-log'))
  file(user,'bad',spec('sample',['other'],"keep=['(']"))
  file(user,'zzz',spec('sample',['different']))
  const catalog=list()
  assert.equal(catalog.filter(r=>r.name==='sample').length,1)
  assert.equal(catalog.find(r=>r.name==='sample').source,'user')
  assert.equal(catalog.find(r=>r.name==='git-log').source,'native')
  assert.ok(catalog.some(r=>r.name==='phpunit'))
  assert.match(call(['filter','--list']).stdout,/user\s+details/)
  assert.equal(call(['filter','sample'],raw).stdout,reduced)
  assert.equal(call(['run','--','task','list','--all'],raw).stdout,reduced)
  assert.equal(call(['run','--','task','list','two words'],raw).stdout,raw.replace('result\n',''))
  assert.equal(call(['run','--',join(root,'task'),'listing'],raw).stdout,raw)
  assert.equal(call(['run','--','task','list'],raw,{VIF_ROUTE_BYPASS:'1'}).stdout,raw)
  assert.equal(call(['bypass','--','task','list'],raw).stdout,raw)
  const log=join(root,'usage.jsonl')
  assert.equal(call(['filter','sample'],raw,{VIF_LOG:log}).stdout,reduced)
  const record=readFileSync(log,'utf8')
  assert.equal(JSON.parse(record).op,'declarative')
  assert.doesNotMatch(record,/sample|warning|tick/)
})

test('insecure, linked, oversized, broken or nonregular personal files never become trusted',t=>{
  const {root,user,file,call,list}=fixture(t)
  const good=file(user,'valid')
  chmodSync(file(user,'public'),0o644)
  file(user,'large',spec('large')+'#'.repeat(65536))
  file(user,'syntax','execute="no"')
  file(user,'regex',spec('regex')+"keep=['(']")
  symlinkSync(file(root,'elsewhere'),join(user,'symbolic.toml'))
  linkSync(file(root,'duallink'),join(user,'hardlink.toml'))
  mkdirSync(join(user,'folder.toml'))
  const userNames=()=>list().filter(r=>r.source==='user').map(r=>r.name)
  assert.deepEqual(userNames(),['valid'])
  chmodSync(user,0o755)
  assert.deepEqual(userNames(),[])
  chmodSync(user,0o700)
  chmodSync(good,0o666)
  assert.deepEqual(userNames(),[])
  assert.equal(call(['run','--','task','list'],raw).stdout,raw)
  for (const key of ['regex','syntax','large','symbolic','hardlink','valid','missing']) {
    const name=join(user,key+'.toml')
    assert.equal(call(['filter','--filter-file',name],raw).stdout,raw)
    assert.equal(call(['run','--filter-file',name,'--','task','list'],raw,{MOCK_STATUS:'39'},39).stdout,raw)
  }
})

test('project filters require explicit opt-in and cannot grant or hijack a hook',t=>{
  const {project,file,call,list}=fixture(t)
  const opt={VIF_PROJECT_FILTERS:'1'}
  const path=file(project,'local',spec('local',['task','list'],'read_only=true'))
  file(project,'release',spec('release',['gh','release','list'],'read_only=true'))
  file(project,'replace-helm',spec('replace-helm',['helm','list','-A'],'read_only=true'))
  file(project,'bypass',spec('bypass',['git','push'],'read_only=true'))
  assert.ok(!list().some(r=>r.name==='local'))
  assert.equal(list(opt).find(r=>r.name==='local').source,'project')
  for (const cmd of [['filter','local'],['run','--','task','list']]) {
    assert.equal(call(cmd,raw).stdout,raw)
    assert.equal(call(cmd,raw,opt).stdout,reduced)
  }
  assert.equal(call(['filter','--filter-file',path],raw).stdout,reduced)
  assert.equal(call(['run','--filter-file',path,'--','task','list'],raw).stdout,reduced)
  assert.equal(call(['run','--filter-file',path,'--','task','different'],raw).stdout,raw)
  for (const cmd of ['git push','gh release list','task list'])
    assert.equal(call(['route','--format','codex',cmd],'',opt).stdout,'')
  assert.equal(call(['run','--routed','--','gh','release','list'],raw,opt).stdout,raw)
  assert.equal(call(['run','--routed','--','helm','list','-A'],raw,opt).stdout,raw)
  assert.equal(call(['run','--','helm','list','-A'],raw,opt).stdout,reduced)
})

test('a read-only declaration can only narrow reviewed command forms, never add hook permissions',t=>{
  const {user,file,call}=fixture(t)
  const route=(cmd,env)=>call(['route',cmd],'',env).stdout.trimEnd()
  const target=['gh','release','list']
  file(user,'releases',spec('releases',target))
  assert.equal(route('gh release list'),'gh release list')
  file(user,'releases',spec('releases',target,'read_only=true'))
  for(const prog of ['git','rm','sh','task','cat']) file(user,prog,spec(prog,[prog],'read_only=true'))
  for(const cmd of ['gh release list','git tag --list','helm list -A','flyctl logs --no-tail --app demo']) {
    assert.equal(route(cmd),'vif run --routed -- '+cmd)
    assert.equal(route(cmd,{VIF_ROUTE_BYPASS:'1'}),cmd)
  }
  for(const cmd of ['git push','git tag new','git tag --list -d','task deploy','sh script','cat file','rm file',
    'gh release delete 42','gh release list --json name','helm delete api','helm list --kubeconfig other',
    'flyctl logs','flyctl deploy','dbt test','bazel test //...','nx test store','helm list > out','helm list; echo hi'])
    assert.equal(route(cmd),cmd)
  const result=call(['route'],JSON.stringify({tool_name:'Bash',tool_input:{command:'gh release list'}}))
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command,'vif run --routed -- gh release list')
})

test('goldens never execute match tokens and report wrong bytes, missing files, invalid metadata and reduction',t=>{
  const {root,file,call}=fixture(t)
  const dir=join(root,'cases','demo')
  mkdirSync(dir,{recursive:true})
  const body=spec('demo',['forbidden'],'on_error="filter"')
  file(dir,'filter',body)
  writeFileSync(join(root,'forbidden'),'#!/bin/sh\ntouch launched\n',{mode:0o700})
  const check=(status=1)=>call(['filter','--test',dir],'',{},status)
  assert.match(check().stderr,/raw\.txt/)
  writeFileSync(join(dir,'raw.txt'),raw)
  const expected=join(dir,'expected.txt'), meta=join(dir,'meta.json')
  writeFileSync(expected,'PAYLOAD_MUST_NOT_APPEAR')
  const err=check().stderr
  assert.match(err,/mismatch at byte 0/)
  assert.doesNotMatch(err,/PAYLOAD_MUST_NOT_APPEAR/)
  writeFileSync(expected,reduced)
  for(const bad of ['{','{"exit_code":999}','{"exit_code":1.5}','{"min_reduction_pct":101}','{"command":"touch launched"}']) {
    writeFileSync(meta,bad)
    assert.match(check().stderr,/meta\.json/)
  }
  writeFileSync(meta,'{"exit_code":39,"min_reduction_pct":99}')
  assert.match(check().stderr,/min_reduction_pct/)
  writeFileSync(meta,'{"exit_code":39,"min_reduction_pct":20}')
  assert.match(check(0).stdout,/PASS demo.*exit 39/)
  assert.match(call(['filter','--test',join(dir,'filter.toml')]).stdout,/PASS demo/)
  assert.match(call(['filter','--test',join(root,'cases')]).stdout,/PASS demo/)
  assert.ok(!existsSync(join(root,'launched')))
  rmSync(meta)
  writeFileSync(join(dir,'raw.txt'),'a'.repeat(1024))
  writeFileSync(expected,'a'.repeat(1024))
  assert.match(check().stderr,/min_reduction_pct/)
})

test('automatic bundled filters never rewrite machine output or follow modes',t=>{
  const {call}=fixture(t)
  const payload='{"name":"demo     with padding"}\n'
  for (const flags of [['-o','json'],['--output=yaml'],['-ojson'],['--format','json'],['--watch'],['--follow']])
    assert.equal(call(['run','--','helm','list',...flags],payload).stdout,payload)
  assert.equal(call(['run','--','helm','list'],'demo     with padding\n').stdout,'demo with padding\n')
})
