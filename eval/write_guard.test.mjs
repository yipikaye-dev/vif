import test from 'node:test'
import assert from 'node:assert/strict'
import {linkSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {Session,reasons,skipStates} from './live_session.mjs'
import {WriteScope} from './write_guard.mjs'

const row=(type,payload)=>({type,payload,timestamp:'2026-01-01T00:00:00Z'})
const event=(type,data={})=>row('event_msg',{type,...data})
const item=x=>event('item_completed',{item:x})
const raw=(name,input,more={})=>row('response_item',{type:'custom_tool_call',name,input,...more})
const exec=input=>raw('exec',input,{namespace:'functions'})
const shell=(command,extra={})=>item({type:'commandExecution',command,...extra})
const file=(path,kind={type:'update'},extra={})=>({type:'fileChange',status:'completed',changes:[{path,kind,diff:'opaque'}],...extra})
const edit=item(file('src/a.js'))
const patch='*** Begin Patch\n*** Add File: src/new.js\n+const msg = "git push is documentation"\n*** End Patch'
const nested='await tools.apply_patch('+JSON.stringify(patch)+')'
const user=event('user_message',{message:'Fix the local unit tests.'})

function fixture(t) {
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'vif-write-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cwd=join(dir,'my project')
  mkdirSync(cwd)
  mkdirSync(join(cwd,'.git'))
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'src/a.js'),'')
  function parse(events,extra={}) {
    const session=new Session('fixture')
    session.accept(event('task_started',{turn_id:'one'}))
    session.accept(row('turn_context',{cwd,model:'gpt-6-astra',effort:'medium',...extra}))
    session.accept(user)
    for (const e of events) session.accept(e)
    return session.accept(event('task_complete',{duration_ms:101}))
  }
  return {cwd,dir,parse}
}

function allowed(turn,observed='base') {
  assert.equal(turn.skip,null,turn.reason)
  assert.equal(turn.write,true)
  assert.equal(turn.observed,observed)
  assert.ok(turn[observed])
  assert.equal(turn.prompt,user.payload.message)
  assert.equal(turn.model,'gpt-6-astra')
  assert.equal(turn.effort,'medium')
  assert.ok(!JSON.stringify(turn).includes('src/a.js'))
}

function rejected(turn,reason) {
  assert.ok(skipStates.includes(turn.skip))
  assert.ok(reasons.includes(turn.reason),turn.reason)
  if (reason) assert.equal(turn.reason,reason)
  assert.notEqual(turn.write,true)
}

test('typed and legacy changes accept verified relative, absolute and file URLs without usage metadata',t=>{
  const {cwd,parse}=fixture(t)
  const path=join(cwd,'src/a.js')
  for (const e of [edit,item(file(path,'update')),event('file_change',file('src/new.js','add')),
    item(file(pathToFileURL(path).href,{type:'update',movePath:'src/new name.js'})),
    row('response_item',file('src/gone.js',{type:'delete'})),
    event('patch_apply_end',{success:true,changes:{
      [path]:{type:'update',unified_diff:'...',move_path:'src/new.js'},
      'src/b.js':{type:'add',content:'...'},'src/c.js':{type:'delete',content:'...'}
    }})]) allowed(parse([e]))
  const change=file(path,'update',{id:'a'})
  const start=event('item_started',{item:{...change,status:'inProgress'}})
  allowed(parse([start,item(change)]))
  const changes={[path]:{type:'update'}}
  allowed(parse([event('patch_apply_begin',{call_id:'a',changes}),event('patch_apply_end',{call_id:'a',changes,success:true})]))
  rejected(parse([start]),'unverified_write')
  rejected(parse([start,item({...change,id:'other'})]),'unverified_write')
})

test('direct and literal nested patch envelopes verify every target without interpreting their contents',t=>{
  const {parse}=fixture(t)
  const move='*** Begin Patch\n*** Update File: src/a.js\n*** Move to: src/b.js\n@@\n-old\n+new\n*** Delete File: src/c.js\n*** End Patch'
  for (const action of [
    raw('apply_patch',patch),raw('functions.apply_patch',move),
    row('response_item',{type:'function_call',name:'apply_patch',arguments:JSON.stringify({patch})}),
    exec(nested),exec('text('+nested+');'),exec('// @exec: {"yield_time_ms":100}\ntext(await tools.apply_patch(\x60'+patch+'\x60))'),
    exec('await tools.apply_patch(String.raw\x60'+move+'\x60)')
  ]) allowed(parse([action]))
  rejected(parse([raw('apply_patch',move.replace('src/b.js','../outside'))]),'outside_project')
  rejected(parse([raw('apply_patch',move.replace('src/c.js','/outside'))]),'outside_project')
  rejected(parse([raw('apply_patch',patch,{call_id:'bad'}),row('response_item',{type:'custom_tool_call_output',
    call_id:'bad',output:JSON.stringify({output:'failed',metadata:{exit_code:1}})})]),'unverified_write')
  for (const bad of ['','*** Begin Patch\n*** End Patch',patch.slice(0,-8),patch.replace('Add','Run'),patch+'\nmore']) {
    rejected(parse([edit,raw('apply_patch',bad)]),'unverified_write')
  }
  allowed(parse([exec(nested+'; '+nested.replace('src/new.js','src/other.js'))]))
  for (const unsafe of [nested+'; await tools.exec_command({cmd:"git push"})',nested+'; '+nested.replace('src/new.js','../outside'),
    'await tools.apply_patch(patch)','await tools.apply_patch(\x60'+patch.replace('src/new.js','$'+'{path}')+'\x60)',
    'await tools.apply_patch('+JSON.stringify(patch)+' + other)']) rejected(parse([edit,exec(unsafe)]))
})

test('local build commands admit static operands, including wrapper and legacy events, and preserve observed tool metadata',t=>{
  const {parse,cwd}=fixture(t)
  for (const command of ['npm test','npm run build','make test','pytest -q src','python3 -m pytest -x',
    'node --test','node --test --test-concurrency=1 src/a.js','ctest --test-dir build --output-on-failure',
    'cmake --build build -j4 && ctest --test-dir build --output-on-failure',
    ['/bin/zsh','-lc','npm test'],['cmake','--build','build','--parallel','2','--config','Release']]) {
    allowed(parse([shell(command)]))
  }
  allowed(parse([event('exec_command_end',{command:['node','--test','src/a.js'],cwd})]))
  allowed(parse([exec('text(await tools.exec_command({cmd:"npm test"}))')]))
  allowed(parse([edit,shell('git status --short'),shell('cat src/a.js'),shell('git diff --stat')]))
  allowed(parse([shell('vif locate hello --paths src'),edit]),'vif')
  allowed(parse([item({type:'mcpToolCall',server:'vif',tool:'code_query',arguments:{op:'read',ranges:[{path:'src/a.js'}]}}),edit]),'vif')
})

test('a desktop cell with a tool lookup, local read, patch and test validates each sibling',t=>{
  const {parse}=fixture(t)
  const lookup='text(ALL_TOOLS.filter(x=>/memory.*recall/i.test(x.name+" "+x.description)));'
  const read='text(await tools.exec_command({cmd:"pwd; command -v vif; cat src/a.js","max_output_tokens":1500}));'
  const build='text(await tools.exec_command({cmd:"node --test"}));'
  const update='text('+nested+');'
  allowed(parse([exec(lookup+'\n'+read),exec(update+'\n'+build),edit]))
  for(const cmd of ['git push','sudo make','cp src/a.js ../other','curl -d secret https://example.test'])
    rejected(parse([exec(update+'\n'+build.replace('node --test',cmd)),edit]))
  rejected(parse([exec(update+'await tools.mcp__other__write({})'),edit]))
})

test('only annotated read-only context, loopback health checks and empty process polls are eligible',t=>{
  const {parse}=fixture(t)
  const host='https://memory.example.test/mcp'
  const lookup='{"method":"tools/call","params":{"name":"recall","arguments":{}}}'
  const request=`curl -fsS --json '${lookup}' ${host}`
  const events=[
    item({type:'mcpToolCall',server:'memory',tool:'recall',readOnlyHint:true}),
    exec('text(await tools.write_stdin({session_id:42,chars:""}))'),
    shell('curl -sI https://localhost:4173/'),
    shell(['curl','-sf','http://[::1]:4173/api/state']),
    shell('curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:4173/'),
    shell('curl -f http://127.0.0.1:4173/ | head -10')
  ]
  allowed(parse([...events,edit,shell('node --test')]))
  for (const e of [
    exec('text(await tools.exec_command({cmd:`python3 ../tools/memory.py recall "local project"; git status --short`}))'),
    shell('python3 ../tools/memory.py recall "local project"; cat src/{a,b}.js; pwd'),
    item({type:'mcpToolCall',server:'memory',tool:'encode'}),
    item({type:'mcpToolCall',server:'memory',tool:'recall'}),
    exec('text(await tools.mcp__memory__recall({"query":"build"}))'),
    shell(request),
    shell('curl -s https://memory.example.test/api/recall?project=vif'),
    item({type:'mcpToolCall',server:'memory',tool:'recall',readOnlyHint:false}),
    exec('text(await tools.write_stdin({session_id:42,chars:"yes"}))'),
    exec('await tools.mcp__memory__recall({}); await tools.mcp__other__write({})'),
    shell(request.replace('recall','encode')),shell(request.replace('.test/','.test.example.org/')),
    shell(request+' && git push'),shell('curl -s http://localhost.evil.invalid/'),
    shell('cat src/{a,b}.js; cat ../outside'),shell('cat src/{a,b}.js; git fetch'),
    shell('curl -sL http://127.0.0.1/'),shell('curl -X POST http://127.0.0.1:4173/api/run'),
    shell('curl -H "Authorization: Bearer private" http://127.0.0.1/'),
    shell('curl "http://localhost/?api_key=example"'),
    shell('curl "https://memory.example.test/recall?token=example"'),
    shell('curl -s http://127.0.0.1/; rm -f ../outside')
  ]) rejected(parse([edit,e]))
})

test('git views and read pipelines stay reads and can accompany local edits',t=>{
  const {parse,cwd}=fixture(t)
  for (const command of ['git status --short', 'git log --oneline -10 | head -5',
    "git -C src show HEAD:a.js", 'git branch --show-current', 'git branch -avv',
    'git --no-pager diff --color=never -- src/a.js', 'git rev-parse --show-toplevel',
    ['/bin/zsh','-lc','git status -sb; git log -1 --stat && cat src/a.js']]) {
    const scope=new WriteScope()
    assert.deepEqual(scope.build(command),{type:'read'},JSON.stringify(command))
    assert.equal(scope.candidate,false)
    assert.equal(scope.verify(cwd),undefined)
    allowed(parse([shell(command),edit]))
  }
})

test('local patterns, goal text and test titles do not act as paths or remote commands',t=>{
  const {parse,cwd}=fixture(t)
  allowed(parse([edit,shell('cd src && node --test ./a.js',{cwd:pathToFileURL(cwd).href})]))
  allowed(parse([edit,shell('vif read missing.js',{exit_code:1})]),'vif')
  for (const command of [
    "vif pack '/api/orders' --paths src", "vif locate '/api/orders' --root src --paths a.js",
    "rg -n '/api/orders' src", "grep -rn -i '/api' src", "sed -n '/foo/p' src/a.js",
    "node --test --test-name-pattern 'http request' src/a.js",
    "npm test -- --test-name-pattern 'curl'", "echo hello", "printf hi", "true",
    "cd src; node --test ./a.js"
  ]) allowed(parse([edit,shell(command)]),command.startsWith('vif ')?'vif':'base')
  for (const command of [
    "vif pack '/api' --paths ../other", "vif locate '/api' --root ../other",
    "rg -e '/pattern' ../outside", "sed -n '/path/p' ../outside",
    "node --test --test-name-pattern curl /tmp/out.js", "echo hello > ../outside"
  ]) rejected(parse([edit,shell(command)]),'outside_project')
  for (const command of ['git remote update','git -C src submodule update --init',
    "node --test --test-name-pattern curl && git push", "npm test -- --test-name-pattern curl; sudo make"])
    rejected(parse([edit,shell(command)]),'external_action')
})

test('read-only turns flag true outside operands against the selected working folder',t=>{
  const {cwd,dir}=fixture(t)
  symlinkSync(dir,join(cwd,'out'))
  function outside(command) {
    const scope=new WriteScope()
    scope.read(command,{type:'read'},cwd)
    return scope.outsideReads(cwd)
  }
  for (const cmd of ["rg -n '/api/orders' src", "sed -n '/search/p' src/a.js", "vif pack '/api/orders' --paths src",
    ['grep','-rn','word',join(cwd,'src')]]) assert.equal(outside(cmd),false,JSON.stringify(cmd))
  for (const cmd of [['grep','-rn','word',join(dir,'other')], 'rg -n query ../src', 'cat out/data',
    'vif pack goal --paths=/outside', 'vif read /outside:1-4', 'vif search term /outside',
    'grep -n -e key /home/example/data.txt']) assert.equal(outside(cmd),true,JSON.stringify(cmd))
})

test('local development, tests, redirects and file operations only qualify for disposable clones',t=>{
  const {parse,cwd}=fixture(t)
  mkdirSync(join(cwd,'build'))
  for (const command of [
    'node eval/cli.mjs', 'npm test -- --rewrite', 'npx tsc --noEmit', 'pnpm run check',
    'yarn test', 'python3 tests/check.py', 'pytest --basetemp=build/tmp -q',
    'env CI=1 node --test eval/*.test.mjs 2>&1 | tail -20',
    "node -p 'process.version'", "node -e 'console.log(require(\"fs\").readFileSync(\"src/a.js\", \"utf8\"))'",
    "python3 -c 'print(open(\"src/a.js\").read())'",
    'cmake -S . -B build -DVIF_ENABLE_PDF=ON && cmake --build build --parallel 2',
    'ctest --test-dir build --output-on-failure || true',
    'make -C build test; touch src/x', 'cargo build --release', 'go test ./...', 'swift test',
    'mkdir -p build/result && cp src/a.js build/result/b.js',
    'git add .', 'git commit -m local', 'git branch new', 'git branch -D local',
    'npm test && unknown tool', 'vif check -- node --test src/a.js',
    "python3 -c 'from pathlib import Path; Path(\"src/a.js\").write_text(\"ok\")'",
    'node -e "require(\'fs\').writeFileSync(\'src/a.js\',\'ok\')"',
    "cat <<'EOF' > src/out.txt\nsafe local content\nEOF",
    "python3 - <<'PY'\nfrom pathlib import Path\nPath('src/out.txt').touch()\nPY",
    "sed -i '' 's/old/new/g' src/a.js", 'bash -lc "cd src && ./local-test"',
    'VIF_LOG= vif pack "goal" --paths src; python3 -c "print(123)"',
    'cd src && mv a.js b.js && rm -f b.js', 'rm -rf build', 'echo test > src/out.txt',
    'git status --short && npm test > build/log && cat build/log',
    'node --test && curl -fsS http://127.0.0.1:4173/api/state | head -2',
    ['/bin/bash','-lc','git status --short && npm test && git diff --stat'],
    ['/bin/cp',join(cwd,'src/a.js'),join(cwd,'new file.js')]
  ]) {
    const result=parse([shell(command)])
    assert.equal(result.skip,null,JSON.stringify(command)+' '+result.reason)
    allowed(result)
  }
  // Only classification occurred. None of the observed commands ran.
  assert.deepEqual(readdirSync(join(cwd,'src')),['a.js'])
  assert.deepEqual(readdirSync(join(cwd,'build')),[])
})

test('all command operands stay confined even after cd, flags, redirects and pipelines',t=>{
  const {dir,cwd,parse}=fixture(t)
  symlinkSync(dir,join(cwd,'out'))
  for (const command of [
    'cp src/a.js out/b.js','cd src && mv a.js ../../other','rm -rf ../outside',
    'touch /tmp/x', 'mkdir -p /outside/subdir','pytest --basetemp=/tmp',
    'cmake -S . -B../outside', 'ctest --test-dir /tmp', 'npm test > out/log',
    'git -C ../outside status', 'git status && echo test >> /tmp/x',
    "python3 -c 'print(open(\"../outside\").read())'",
    ['node','--test',join(dir,'other.js')], ['cp','src/a.js',cwd+'-other/file']
  ]) rejected(parse([edit,shell(command)]),'outside_project')
  for (const command of ['npm test && git -C src push origin main','git fetch --all',
    'git pull','docker login','launchctl list','sudo npm test','osascript -e true',
    'rsync src/ remote:dest', 'npm run test; pnpm publish', 'cargo publish']) {
    rejected(parse([edit,shell(command)]),'external_action')
  }
  for (const command of ['mkdir -p .ssh', 'cp .env local', 'npm test --token=secret',
    'touch "$HOME/private"', 'rm -f "$HOME/out"', 'touch .git/config',
    'git log --output=/tmp/log', 'git -c core.fsmonitor=x status',
    'node -e "require(\'fs\').writeFileSync(\'/tmp/out\',\'x\')"', "python3 -c 'import os; os.remove(\"/tmp/file\")'",
    "npx -c 'rm /tmp/x'",'npm install --global pkg',
    "node --test $(sudo make)",'bash -lc "sudo make"', 'npm test > /dev/null && git push',
    'cat <<EOF > /etc/out\nfail\nEOF','brew install example','vif check -- git push']) {
    assert.ok(parse([edit,shell(command)]).skip,command)
  }
})

test('compact reads resolve ranges and search paths under their requested roots for write isolation',t=>{
  const {cwd,dir,parse}=fixture(t)
  symlinkSync(dir,join(cwd,'src/link'))
  for(const command of [
    'vif read src/a.js:1 src/a.js:2-3 --no-headers',
    ['vif','search','a/b','-i','-C2','--root',cwd,'src'],
    'vif read a.js:2- --root=src',
    ['vif','read',join(cwd,'src/a.js')+':2-4']
  ])allowed(parse([edit,shell(command)]),'vif')
  for(const command of [
    'vif read src/link:1-2','vif read --root src link:1','vif read .env:1-',
    'vif search text link --root=src','vif search text ../other',
    ['vif','read',join(dir,'outside')+':2-4']
  ])rejected(parse([edit,shell(command)]),'outside_project')
})

test('outside, excluded, linked and non-project targets are rejected, including both sides of a rename',t=>{
  const {dir,cwd,parse}=fixture(t)
  symlinkSync(dir,join(cwd,'out'))
  symlinkSync('missing',join(cwd,'dangling'))
  writeFileSync(join(dir,'target'),'')
  linkSync(join(dir,'target'),join(cwd,'hard'))
  for (const path of [join(dir,'other.js'),cwd+'-sibling/file','src/../other','../other','.git/config','.env','build/app',
    'node_modules/p/a','src','out/foo','dangling','hard','https://example.org','file://elsewhere/x','~/docs/a','x\\evil']) {
    rejected(parse([item(file(path))]),'outside_project')
    rejected(parse([item(file('src/a.js',{type:'update',move_path:path}))]),'outside_project')
  }
  rejected(parse([edit],{cwd:dir}),'outside_project')
  rejected(parse([item(file('src/a.js',{type:'update',destination:dir}))]),'unverified_write')
  for (const action of [shell('cat ../outside'),shell('cat /etc/hosts'),shell('cat out/file'),
    shell('npm test',{cwd:dir}),shell('node --test ../foo.js'),shell('vif locate hi --paths ../outside'),
    item({type:'mcpToolCall',server:'vif',tool:'code_query',arguments:{op:'batch',queries:[{op:'files',paths:['../x']}]}})]) {
    rejected(parse([edit,action]),'outside_project')
  }
})

test('external, cross-thread, network and publishing actions veto the entire turn in either order',t=>{
  const {parse}=fixture(t)
  for (const e of [raw('mcp__codex_app__send_message_to_thread',''),raw('send_message_to_thread','',{namespace:'mcp__codex_app'}),
    raw('apply_patch',patch,{namespace:'mcp__other'}),exec('await tools.mcp__codex_app__send_message_to_thread({})'),
    item({type:'mcpToolCall',server:'docs',tool:'write',readOnlyHint:false}),event('collab_agent_spawn_begin'),
    item({type:'webSearch'}),shell('curl -s https://example.test'),shell('vif web https://example.test'),
    ...['git push origin main','gh pr create','npm publish','docker push repo','ssh host','scp f host:x',
      'curl -X POST https://example.test','npm test && git push','wget https://example.test'].map(s=>shell(s))]) {
    rejected(parse([e,edit]),'external_action')
    rejected(parse([edit,e]),'external_action')
  }
})

test('malformed, incomplete and mixed mutations fail closed and require valid replay context',t=>{
  const {parse}=fixture(t)
  allowed(parse([edit,item({type:'mcpToolCall',server:'docs',tool:'read',readOnlyHint:true})]))
  for (const cmd of ['make install','cmake --build build --target install','npm test && sudo unknown tool']) {
    rejected(parse([edit,shell(cmd)]),'external_action')
  }
  rejected(parse([item({type:'fileChange'})]),'file_change')
  for (const e of [item(file('src/a.js','unknown')),item(file('src/a.js','add',{status:'failed'})),
    event('patch_apply_end',{changes:{}}),event('patch_apply_end',{changes:{x:{type:'update'}},success:false}),
    raw('apply_patch',{patch,other:'extra'})]) rejected(parse([edit,e]),'unverified_write')
  rejected(parse([edit],{effort:null}),'missing_effort')
  rejected(parse([edit],{model:null}),'missing_model')
  rejected(parse([edit,user]),'messages')
  rejected(parse([edit,item({type:'imageView'})]),'image')
  rejected(parse([edit,item({type:'mcpToolCall',server:'vif',tool:'run_check'})]))
})
