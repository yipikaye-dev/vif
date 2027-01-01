import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {binary} from './mcp.mjs'

function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()),'vif-init-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd = join(home,'project')
  mkdirSync(cwd)
  const run = (args=[], expect=0, executable=binary)=>{
    const result=spawnSync(executable,['init',...args],{cwd,encoding:'utf8',timeout:5000,
      env:{HOME:home,PATH:'/usr/bin:/bin'}})
    assert.equal(result.status,expect,result.stderr || result.stdout || result.error?.message)
    if (!expect) assert.equal(result.stderr,'')
    return result.stdout || result.stderr
  }
  const runProject = (args=[], ...options)=>run(['--project', ...args], ...options)
  return {cwd,home,run,runProject,agent:join(cwd,'AGENTS.md'),config:join(cwd,'.codex','hooks.json')}
}
const read=path=>readFileSync(path,'utf8')
const begin='<!-- BEGIN vif -->',end='<!-- END vif -->'
function block(text) {
  assert.equal(text.split(begin).length,2)
  assert.equal(text.split(end).length,2)
  const instructions=text.split(begin)[1].split(end)[0].trim().split('\n')
  assert.equal(instructions.length,4)
  for(const cmd of ['pack','read','search','check','agg','web'])
    assert.ok(text.includes('vif '+cmd))
  assert.match(text,/batch/i)
}

for (const [args,markdown,hooks] of [
  [[],'.codex/AGENTS.md','.codex/hooks.json'],
  [['--codex'],'.codex/AGENTS.md','.codex/hooks.json'],
  [['--claude'],'.claude/CLAUDE.md','.claude/settings.json']
]) test(`init ${args[0]??'(no flags)'} defaults to global instructions without a hook`, t=>{
  const {home,cwd,run}=fixture(t)
  const file=join(home,markdown), config=join(home,hooks)
  run(args)
  block(read(file))
  assert.equal(existsSync(config),false)
  assert.deepEqual(readdirSync(cwd),[])
  assert.match(run([...args,'--global']),/Unchanged/)
  run([...args,'--uninstall'])
  assert.equal(existsSync(file),false)
})

test('init dry-run previews new files exactly without creating files or directories',t=>{
  const {home,cwd,run}=fixture(t)
  const agent=join(home,'.codex','AGENTS.md'), config=join(home,'.codex','hooks.json')
  // Under Linux x86-64 emulation, Rosetta creates $HOME/.cache/rosetta
  // before main, even for --help. Compare against the same runtime baseline.
  assert.match(run(['--help']),/Codex and Claude Code default to --global/)
  const original=readdirSync(home)
  const plans=run(['--with-hook','--dry-run'])
  assert.deepEqual(readdirSync(cwd),[])
  assert.deepEqual(readdirSync(home),original)
  run(['--with-hook'])
  assert.ok(plans.includes(read(agent)))
  assert.ok(plans.includes(read(config)))
  block(read(agent))
  assert.equal(statSync(config).mode&0o777,0o600)
  const command=JSON.parse(read(config)).hooks.PreToolUse[0].hooks[0]
  assert.equal(command.type,'command')
  assert.ok(command.command.endsWith(' route --format codex'))
  assert.ok(command.command.includes(realpathSync(binary)))
  const files=[agent,config]
  const before=files.map(f=>statSync(f).ino)
  assert.match(run(['--codex','--global','--with-hook']),/Unchanged/)
  run(['--uninstall','--dry-run','--with-hook'])
  assert.deepEqual(files.map(f=>statSync(f).ino),before)
  run(['--uninstall'])
  assert.equal(existsSync(agent),false)
  assert.equal(existsSync(config),true)
  run(['--uninstall','--with-hook'])
  run(['--uninstall','--with-hook'])
  assert.equal(existsSync(config),false)
})

test('init round trips user text, permissions and newline conventions', t=>{
  const {agent,runProject}=fixture(t)
  for(const original of ['# Private rules\n\n', 'Single line', 'line\r\nmore', 'line\r\nmore\r\n']) {
    writeFileSync(agent,original,{mode:0o640})
    runProject()
    const patched=read(agent)
    assert.ok(patched.startsWith(original))
    block(patched)
    assert.equal(statSync(agent).mode&0o777,0o640)
    assert.match(runProject(),/Unchanged/)
    runProject(['--uninstall'])
    assert.equal(read(agent),original)
  }
})

test('updating an old block preserves rules on both sides. Invalid markers fail closed',t=>{
  const {cwd,runProject,agent}=fixture(t)
  const old='# pre\n'+begin+'\nlegacy\n'+end+'\n# post\n'
  writeFileSync(agent,old)
  runProject()
  block(read(agent))
  assert.ok(!read(agent).includes('legacy'))
  runProject(['--uninstall'])
  assert.equal(read(agent),'# pre\n# post\n')
  for(const text of [begin,end,old+old,end+'\n'+begin,'text '+begin+'\n'+end]) {
    writeFileSync(agent,text)
    assert.match(runProject(['--with-hook'],1),/markers/)
    assert.equal(read(agent),text)
  }
  assert.deepEqual(readdirSync(cwd),['AGENTS.md'])
})

test('Cursor project installs an always-on .mdc rule and preserves an existing rule',t=>{
  const {cwd,run}=fixture(t)
  const file=join(cwd,'.cursor/rules/vif.mdc')
  assert.match(run(['--cursor','--global'],1),/Cursor supports project instructions only/)
  const preview=run(['--cursor','--dry-run'])
  assert.deepEqual(readdirSync(cwd),[])
  run(['--cursor'])
  assert.ok(preview.includes(read(file)))
  assert.match(read(file),/^---\nalwaysApply: true\n---/)
  block(read(file))
  run(['--cursor','--uninstall'])
  assert.equal(existsSync(file),false)
  const existing='---\nalwaysApply: false\n---\nSee team policy\n'
  writeFileSync(file,existing)
  run(['--cursor'])
  assert.ok(read(file).startsWith(existing))
  run(['--cursor','--uninstall'])
  assert.equal(read(file),existing)
})

for (const [agent,scope,markdown,hooks] of [
  ['--claude','--project','CLAUDE.md','.claude/settings.local.json'],
  ['--claude','--global','.claude/CLAUDE.md','.claude/settings.json'],
  ['--codex','--global','.codex/AGENTS.md','.codex/hooks.json'],
  ['--codex','--project','AGENTS.md','.codex/hooks.json']
]) test('init merges and removes only its own hook '+agent+' '+scope,t=>{
  const {cwd,home,run}=fixture(t)
  const root=scope==='--global'?home:cwd
  const file=join(root,markdown), config=join(root,hooks)
  const prior={env:{KEEP:'user-setting'},hooks:{
    PreToolUse:[{matcher:'^Bash$',hooks:[{type:'command',command:'other'}]}],
    Stop:[{hooks:[{type:'command',command:'finish'}]}]
  }}
  mkdirSync(join(root,hooks.split('/')[0]))
  writeFileSync(config,JSON.stringify(prior))
  const args=[agent,scope,'--with-hook']
  const plan=run([...args,'--dry-run'])
  assert.ok(!plan.includes('user-setting'))
  run(args)
  block(read(file))
  const after=JSON.parse(read(config))
  assert.equal(after.hooks.PreToolUse.length,2)
  assert.deepEqual(after.hooks.PreToolUse[0],prior.hooks.PreToolUse[0])
  assert.equal(after.hooks.PreToolUse[1].matcher,'^Bash$')
  assert.ok(after.hooks.PreToolUse[1].hooks[0].command.endsWith(' route --format '+agent.slice(2)))
  assert.match(run(args),/Unchanged/)
  run([...args,'--uninstall'])
  assert.equal(existsSync(file),false)
  assert.deepEqual(JSON.parse(read(config)),prior)
  if (scope==='--global') assert.deepEqual(readdirSync(cwd),[])
})

test('the executable path is resolved through a symlink, safely quoted and updated after relocation',t=>{
  const {home,cwd,runProject,config}=fixture(t)
  const weird=join(home,"it's a $vif ; false"),alias=join(home,'alias')
  copyFileSync(binary,weird)
  copyFileSync(join(dirname(binary),'vifd'),join(home,'vifd'))
  symlinkSync(weird,alias)
  runProject(['--with-hook'],0,alias)
  const command=JSON.parse(read(config)).hooks.PreToolUse[0].hooks[0].command
  const result=spawnSync('/bin/sh',['-c',command],{cwd,env:{HOME:home,PATH:'/bin:/usr/bin',VIF_NO_DAEMON:'1'},
    input:JSON.stringify({tool_name:'Bash',cwd,hook_event_name:'PreToolUse',
      tool_input:{command:'cat AGENTS.md AGENTS.md'}}),encoding:'utf8',timeout:5000})
  assert.equal(result.status,0,result.stderr)
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command,/^vif read /)
  runProject(['--with-hook'])
  const groups=JSON.parse(read(config)).hooks.PreToolUse
  assert.equal(groups.length,1)
  assert.ok(groups[0].hooks[0].command.includes(realpathSync(binary)))
})

test('invalid hook JSON never partially installs instructions or discards other settings',t=>{
  const {cwd,runProject,config,agent}=fixture(t)
  mkdirSync(join(cwd,'.codex'))
  for(const original of ['{','[]','{"hooks":{"PreToolUse":{}}}','{"hooks":{},"hooks":{}}',
    '{"hooks":{"PreToolUse":[null]}}']) {
    writeFileSync(config,original)
    runProject(['--with-hook'],1)
    assert.equal(read(config),original)
    assert.equal(existsSync(agent),false)
  }
})

test('symlinks, hard links, unsupported combinations and unknown flags never write files',t=>{
  const {cwd,home,run,runProject,agent}=fixture(t)
  for(const args of [['--cursor','--with-hook'],['--global','--project'],
      ['--codex','--claude'],['--codx']]) run(args,1)
  assert.deepEqual(readdirSync(cwd),[])
  const outside=join(home,'outside')
  writeFileSync(outside,'keep\n')
  for (const link of [symlinkSync,linkSync]) {
    link(outside,agent)
    runProject([],1)
    assert.equal(read(outside),'keep\n')
    rmSync(agent)
  }
  symlinkSync(home,join(cwd,'.codex'))
  runProject(['--with-hook'],1)
  assert.equal(existsSync(join(home,'hooks.json')),false)
  assert.equal(existsSync(agent),false)
})

test('uninstall keeps other Bash commands even when they share the same matcher or status text',t=>{
  const {config,runProject}=fixture(t)
  runProject(['--with-hook'])
  const prior=JSON.parse(read(config))
  const extra={type:'command',command:'check-scope',statusMessage:prior.hooks.PreToolUse[0].hooks[0].statusMessage}
  prior.hooks.PreToolUse[0].hooks.unshift(extra)
  writeFileSync(config,JSON.stringify(prior))
  runProject(['--with-hook'])
  assert.deepEqual(JSON.parse(read(config)),prior)
  runProject(['--uninstall','--with-hook'])
  assert.deepEqual(JSON.parse(read(config)).hooks.PreToolUse,[{matcher:'^Bash$',hooks:[extra]}])
})

test('an identical manually configured hook stays in place through install and uninstall',t=>{
  const {config,runProject}=fixture(t)
  runProject(['--with-hook'])
  const manual=JSON.parse(read(config))
  delete manual.hooks.PreToolUse[0].hooks[0].statusMessage
  writeFileSync(config,JSON.stringify(manual))
  runProject(['--with-hook'])
  assert.equal(read(config),JSON.stringify(manual))
  runProject(['--with-hook','--uninstall'])
  assert.equal(read(config),JSON.stringify(manual))
})
