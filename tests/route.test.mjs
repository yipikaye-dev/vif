import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

function fixture(t) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'vif-route-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd=join(home,'repo')
  mkdirSync(join(cwd,'src'),{recursive:true})
  for(const path of ['a','src/b.txt','space name',"quote's",'.secret'])
    writeFileSync(join(cwd,path),'one\ntwo\n')
  writeFileSync(join(home,'outside'),'out\n')
  symlinkSync('a',join(cwd,'link'))
  symlinkSync('src',join(cwd,'alias'))
  linkSync(join(home,'outside'),join(cwd,'hardlink'))
  const run=(args,input,env={})=>{
    const r=spawnSync(binary,['route',...args],{cwd,input,encoding:'utf8',timeout:cliTimeout(5000),
      env:{...process.env,VIF_LOG:undefined,VIF_ROUTE_BYPASS:undefined,VIF_ALLOW_LOCALHOST:undefined,
        VIF_FIXTURE_PORT:undefined,...env}})
    assert.equal(r.status,0,r.stderr||r.error?.message)
    assert.equal(r.stderr,'')
    return r.stdout
  }
  const plain=cmd=>run([cmd]).replace(/\n$/,'')
  const hook=(command,extra={})=>JSON.stringify({hook_event_name:'PreToolUse',tool_name:'Bash',
    cwd,tool_input:{command,description:'inspect',timeout:3000},...extra})
  return {home,cwd,run,plain,hook}
}

test('route leaves single-file reads with the original utility in hook and plain modes',t=>{
  const {cwd,plain,run,hook}=fixture(t)
  for(const cmd of ['cat a','cat -- ./a','cat "'+join(cwd,'space name')+'"',
    'head a','head -30 a','head -n 1 ./a','head -n 5 -- a',
    'sed -n "2p" a',"sed -n '2,$p' a","sed -n '1,20p' a"]) {
    assert.equal(plain(cmd),cmd)
    assert.equal(run([],hook(cmd)),'')
    assert.equal(run(['--format','claude'],hook(cmd)),'')
  }
})

test('route batches literal file reads and normalizes in-root arguments',t=>{
  const {cwd,plain}=fixture(t)
  for(const [cmd,want] of [
    ['cat -- a src/b.txt','vif read --no-headers a src/b.txt'],
    ['head -4 a src/b.txt','vif read a:1-4 src/b.txt:1-4'],
    ['head -n 1 ./a src/b.txt','vif read a:1-1 src/b.txt:1-1'],
    ["sed -n '2,$p' a src/b.txt",'vif read a:2- src/b.txt:2-'],
    ["sed -n '2,4p' a src/b.txt",'vif read a:2-4 src/b.txt:2-4'],
    ['cat "'+join(cwd,'space name')+'" a',"vif read --no-headers 'space name' a"],
    ['cat "quote\'s" a', "vif read --no-headers 'quote'\\''s' a"]
  ]) assert.equal(plain(cmd),want,cmd)
})

test('basic grep quotes BRE literals for PCRE2 and declines unsupported operators',t=>{
  const {plain,run,hook}=fixture(t)
  const cmd="grep -n 'server(t' a"
  assert.equal(JSON.parse(run([],hook(cmd))).hookSpecificOutput.updatedInput.command,"vif search 'server\\(t' a")
  for(const [command,want] of [
    ["grep -n 'a(b){2}+?|c' a","vif search 'a\\(b\\)\\{2\\}\\+\\?\\|c' a"],
    ["grep -in '^foo[()+?|].*bar\\.js$' a","vif search '^foo[()+?|].*bar\\.js$' a -i"],
    ["grep -n '[[:alpha:]]+' a","vif search '[[:alpha:]]\\+' a"],
    ["grep -n 'a^b$c' a","vif search 'a\\^b\\$c' a"],
    ["grep -nE 'a(b)+|c' a","vif search 'a(b)+|c' a"],
    ["grep -nF 'a.*(b)' a","vif search -F 'a.*(b)' a"]
  ]) assert.equal(plain(command),want,command)
  for(const pattern of ['a\\(b\\)','a\\+','[broken','a\\','foo\\1']) {
    const command="grep -n '"+pattern+"' a"
    assert.equal(plain(command),command)
    assert.equal(run([],hook(command)),'')
  }
})

test('route searches preserve literal regex arguments, case, globs and context',t=>{
  const {plain}=fixture(t)
  for(const [cmd,want] of [
    ["rg -n 'foo|bar' src","vif search 'foo|bar' src"],
    ["rg -n -g '*.cpp' -C 2 one src","vif search one src -C 2 --globs '*.cpp'"],
    ["grep -rin 'one' src",'vif search one src -i'],
    ["grep -nE 'a.*b' a","vif search 'a.*b' a"],
    ['rg -F a.b a','vif search -F a.b a'],
    ["grep -inF 'a|b' a","vif search -F 'a|b' a -i"],
    ["rg --fixed-strings '[-_][a-z]{1,24}' src","vif search -F '[-_][a-z]{1,24}' src"],['rg one','vif search one']
  ]) assert.equal(plain(cmd),want,cmd)
})

test('route recognizes trusted test invocations without running them',t=>{
  const {plain}=fixture(t)
  for(const cmd of ['ctest','ctest --test-dir src --output-on-failure -R smoke','node --test',
    'node --test src/b.txt','npm test','pytest -q src','cargo test --workspace','go test ./...'])
    assert.equal(plain(cmd),'vif check -- '+cmd,cmd)
})

test('route recognizes only a single public curl GET, without fetching it',t=>{
  const {plain}=fixture(t)
  assert.equal(plain('curl -fsS https://example.org/docs'),'vif web https://example.org/docs')
  assert.equal(plain('curl -X GET https://example.org/docs'),'vif web https://example.org/docs')
  assert.equal(plain("curl -q --compressed 'https://example.org/api?q=a&page=2'"),
    "vif web 'https://example.org/api?q=a&page=2'")
  for(const tail of ['-H Authorization:x','-u a:b','-d a=b','--upload-file a','-X POST','--config a',
    '-o a','-k','-L','--proxy http://example.org','--next','--cookie abc'])
    assert.equal(plain('curl '+tail+' https://example.org'),'curl '+tail+' https://example.org')
  for(const url of ['http://localhost','http://127.0.0.1','https://10.0.0.1','http://[::1]',
    'https://repo.local','https://user:pass@example.org','file:///etc/hosts','https://example.org:100',
    'https://example.org/?api_key=s','https://example.org/?AccessToken=s','https://example.org/?%74oken=s'])
    assert.equal(plain("curl '"+url+"'"),"curl '"+url+"'")
})

test('route declines shell syntax, unsafe flags and path escapes in both hook and plain modes',t=>{
  const {cwd,home,plain,hook,run}=fixture(t)
  for(const cmd of ['cat a > out','cat a >> out','cat a 2>/dev/null','cat < a','cat <<EOF\nX\nEOF',
    'cat $(pwd)','cat `pwd`','cat a | head','cat a && rm a','cat a || cat a','cat a; cat a',
    'cat a &','cat a\ncat a','cat $HOME','cat *','cat a # ok','cat "incomplete','cat -n a','cat -',
    'cat link a','cat alias/b.txt a','cat hardlink a','cat .secret a','cat ../outside a','cat '+join(home,'outside')+' a',
    'cat '+join(cwd,'a')+'/../a','cat src','cat a/.','cat a missing','head -c 3 a','sed -i s/a/b/ a',
    'sed -n "1,2w out" a','rg --pre node foo','rg --log=out a','rg --files','grep -v one a',
    'grep foo','grep foo src','ctest -S a','ctest --output-log a','pytest --junitxml=out',
    'node --test --require=evil','npm test -- --write','cargo test --manifest-path ../Cargo.toml',
    'go test -exec foo','vif read a','VIF_ROUTE_BYPASS=1 cat a']) {
    assert.equal(plain(cmd),cmd,cmd)
    assert.equal(run([],hook(cmd)),'',cmd)
  }
})

test('route preserves hook input and ignores unrelated, malformed, bypassed or ambiguous events',t=>{
  const {cwd,run,hook}=fixture(t)
  const input=hook('head -3 b.txt b.txt',{cwd:join(cwd,'src')})
  for (const fmt of ['codex','claude']) {
    const decision=JSON.parse(run(['--format',fmt],input)).hookSpecificOutput
    assert.equal(decision.hookEventName,'PreToolUse')
    assert.equal(decision.permissionDecision,fmt==='codex'?'allow':undefined)
    assert.deepEqual(decision.updatedInput,{command:'vif read b.txt:1-3 b.txt:1-3',description:'inspect',timeout:3000})
    const dry=JSON.parse(run(['--dry-run','--format',fmt],input)).hookSpecificOutput
    assert.equal(dry.updatedInput,undefined)
    assert.equal(dry.permissionDecision,undefined)
    assert.match(dry.additionalContext,/vif read b.txt/)
  }
  const batch='cat a src/b.txt'
  for(const event of ['{invalid','[]',hook(batch,{tool_name:'Write'}),
    hook(batch,{hook_event_name:'PostToolUse'}),hook(batch,{cwd:'relative'}),hook('pytest',{cwd:cwd+'/..'}),
    hook(batch,{tool_input:{command:batch,dangerouslyDisableSandbox:true}})])
    assert.equal(run([],event),'')
  const env={VIF_ROUTE_BYPASS:'1'}
  assert.equal(run([],input,env),'')
  assert.equal(run([],hook('curl https://example.org'),{VIF_ALLOW_LOCALHOST:'1'}),'')
  assert.equal(run(['--format','plain',batch],undefined,env),batch+'\n')
  assert.equal(run(['--dry-run',batch]),'vif read --no-headers a src/b.txt\n')
  assert.equal(run(['--format','plain'],input),'vif read b.txt:1-3 b.txt:1-3\n')
})
