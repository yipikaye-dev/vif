import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

const mac=process.platform==='darwin'
const read=p=>readFileSync(p,'utf8')
function fixture(t) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'vif service & %h-'))
  t.after(()=>rmSync(home,{force:true,recursive:true}))
  // Neither real manager is on PATH. These stubs use only shell builtins.
  for (const manager of ['launchctl','systemctl']) writeFileSync(join(home,manager),`#!/bin/sh
printf '%s\\n' "$*" >>"$HOME/calls"
case "$1 $2" in
  "print "*|"--user is-active") echo "hidden environment"
    if test -f "$HOME/draining"; then /bin/rm -f "$HOME/draining"; exit 0; fi
    test -f "$HOME/active";;
  "bootout "*) /bin/rm -f "$HOME/active"; : > "$HOME/draining";;
  "bootstrap "*|"--user enable"|"--user restart"|"--user start") : > "$HOME/active";;
  "--user disable"|"--user stop") /bin/rm -f "$HOME/active";;
  "--user daemon-reload") exit 0;;
  *) exit 2;;
esac
`,{mode:0o700})
  const opts={cwd:home,env:{PATH:home,HOME:home},encoding:'utf8',timeout:cliTimeout(10000)}
  const run=(args,code=0)=>{
    const result=spawnSync(binary,['service',...args],opts)
    assert.equal(result.status,code,args.join(' ')+' '+(result.stderr||result.stdout||result.error))
    return result.stdout+result.stderr
  }
  const path=join(home,mac?'Library/LaunchAgents/local.vif.proxy.plist':'.config/systemd/user/vif-proxy.service')
  return {home,path,opts,run,calls:join(home,'calls')}
}

const options=['--mask-secrets','--no-blobs','--stabilize-tools','--compact-tools',
  '--output-shaper','terse','--output-holdout','0.1','--blob-ttl-hours','18']

test('service dry-run renders launchd and systemd without writes or manager invocations',t=>{
  const {home,run,calls}=fixture(t)
  assert.match(run(['--help']),/install.*start.*restart.*status.*uninstall/)
  const before=readdirSync(home)
  const preview=platform=>run(['install','--dry-run','--platform',platform,'--port','8800','--label','test.proxy',
    '--upstream','https://example.test/a&b/%20',...options])
  const plist=preview('macos')
  assert.ok(plist.startsWith(join(home,'Library/LaunchAgents/test.proxy.plist')+'\n'))
  assert.match(plist,/<key>ProgramArguments<\/key>\s*<array>\s*<string>\/.*\/vifd<\/string>/)
  assert.match(plist,/<string>https:\/\/example.test\/a&amp;b\/%20<\/string>/)
  assert.match(plist,/<key>RunAtLoad<\/key><true\/>/)
  assert.match(plist,/<key>KeepAlive<\/key><true\/>/)
  assert.match(plist,/<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>VIF_MANAGED_PROXY<\/key><string>1<\/string>/)
  const unit=preview('linux')
  assert.match(unit,/^Environment=VIF_MANAGED_PROXY=1$/m)
  assert.match(unit,/^Restart=always\nRestartSec=25ms$/m)
  assert.ok(unit.startsWith(join(home,'.config/systemd/user/test.proxy.service')+'\n'))
  assert.match(unit,/ExecStart=:"\/.*\/vifd" "proxy" "--listen" "127.0.0.1:8800"/)
  assert.ok(unit.includes('"https://example.test/a&b/%%20"'))
  for (const text of [unit,plist]) {
    for (const value of [...options,'127.0.0.1:8800']) assert.ok(text.includes(value))
    assert.ok(!text.includes('local.vif.proxy'))
  }
  for (const action of ['start','stop','restart','uninstall','status']) run([action,'--dry-run'])
  assert.deepEqual(readdirSync(home),before)
  assert.ok(!existsSync(calls))
})

test('service install, status, stop, start, restart and uninstall target a private, managed definition',async t=>{
  const {home,path,run,opts,calls}=fixture(t)
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/_vif/health')
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({ok:true,service:'vif-proxy',active_streams:2,requests:14,mask_secrets:true,
      stabilize_tools:true,compact_tools:false,internal:'not-for-display'}))
  })
  server.listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await once(server,'listening')
  const port=String(server.address().port)
  const args=['install','--port',port,...options]
  const preview=run([...args,'--dry-run'])
  run(args)
  assert.equal(statSync(path).mode&0o777,0o600)
  assert.equal(preview,path+'\n'+read(path))
  if (mac) assert.equal(spawnSync('/usr/bin/plutil',['-lint',path]).status,0)
  const ino=statSync(path).ino
  run(args)
  assert.equal(statSync(path).ino,ino)
  assert.match(run(['install','--port','4409'],1),/differs/)
  const {stdout}=await promisify(execFile)(binary,['service','status'],opts)
  assert.ok(stdout.includes('127.0.0.1:'+port+' healthy'))
  assert.match(stdout,/"active_streams":2/)
  assert.match(stdout,/"stabilize_tools":true/)
  assert.match(stdout,/"compact_tools":false/)
  assert.doesNotMatch(stdout,/hidden environment|not-for-display/)
  run(['stop'])
  assert.match(run(['status'],1),/stopped/)
  run(['start'])
  run(['restart'])
  assert.ok(!existsSync(join(home,'draining')))
  const before=read(calls)
  assert.ok(before.includes(mac?'bootstrap gui/':'--user enable --now'))
  assert.ok(before.includes(mac?'bootout gui/':'--user stop'))
  assert.equal(run(['uninstall','--dry-run']),preview)
  assert.equal(read(calls),before)
  assert.ok(existsSync(path))
  run(['uninstall'])
  assert.ok(!existsSync(path))
  assert.ok(!existsSync(join(home,'active')))
  run(['uninstall'])
})

test('service rejects injection, unsafe labels, invalid values, unsafe upstream URLs and self-loops',t=>{
  const {run,calls}=fixture(t)
  for (const pair of [['--port','0'],['--port','65536'],['--port','0.0.0.0:9999'],['--port','8787\n'],
    ['--label','../path'],['--label','-exec'],['--label','x\nExecStart=other'],['--label','nested..name'],
    ['--output-shaper','bad'],['--output-holdout','NaN'],['--output-holdout','1.1'],['--blob-ttl-hours','-1'],
    ['--upstream','http://localhost.evil:8080'],['--upstream','http://127.0.0.1:8787'],
    ['--upstream','http://0.0.0.0:8888'],['--upstream','https://e.test/\nExecStart=other'],
    ['--upstream','https://user:secret@provider.test'],['--upstream','https://e.test/?key=1']])
    run(['install','--dry-run',...pair],1)
  run(['install','--dry-run','--upstream','http://127.0.0.1:8877'])
  run(['install','--platform','linux'],1)
  assert.ok(!existsSync(calls))
})

test('service never modifies unmanaged definitions or follows symlinks',t=>{
  const {home,path,calls,run}=fixture(t)
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  writeFileSync(path,'other service',{mode:0o600})
  for (const action of ['install','stop','start','restart','uninstall','status']) run([action],1)
  assert.equal(read(path),'other service')
  rmSync(path)
  const other=join(home,'other')
  writeFileSync(other,'untouched',{mode:0o600})
  symlinkSync(other,path)
  run(['install'],1)
  run(['uninstall'],1)
  assert.equal(read(other),'untouched')
  rmSync(dirname(path),{recursive:true})
  symlinkSync(home,dirname(path))
  run(['install'],1)
  assert.ok(!existsSync(calls))
})


test('custom service labels cannot claim an existing third-party definition',t=>{
  const {path,calls,run}=fixture(t)
  const label='org.example.vif-proxy'
  const definition=join(dirname(path),label+(mac?'.plist':'.service'))
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  writeFileSync(definition,'managed elsewhere',{mode:0o600})
  for(const action of ['install','stop','start','restart','uninstall','status']) {
    assert.match(run([action,'--label',label],1),/unmanaged service definition/)
  }
  assert.equal(read(definition),'managed elsewhere')
  assert.ok(!existsSync(calls))
})

test('service refuses a label already active outside its managed directory',t=>{
  const {run,path,home}=fixture(t)
  writeFileSync(join(home,'active'),'')
  assert.match(run(['install'],1),/using this label/)
  assert.ok(!existsSync(path))
})
