import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'

const zsh='/bin/zsh'
const needsZsh={skip:!existsSync(zsh)}
const init='eval "$(command vif shell-init zsh)" || exit 91\n'

function fixture(t,idle=5) {
  const root=mkdtempSync('/tmp/vif-zsh-')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const env={HOME:root,PATH:dirname(binary)+':/usr/bin:/bin',VIF_DAEMON_IDLE:String(idle),
    VIF_DAEMON_DIR:join(root,"sock'et"),VIF_BLOB_DIR:join(root,'test blobs')}
  const execute=(exe,args,extra={})=>{
    const r=spawnSync(exe,args,{cwd:root,env:{...env,...extra},timeout:cliTimeout(12000),stdio:['ignore','pipe','pipe']})
    assert.ifError(r.error)
    assert.equal(r.signal,null,r.stderr?.toString())
    return {status:r.status,stdout:r.stdout,stderr:r.stderr}
  }
  const shell=(code,args=[],extra={})=>execute(zsh,['-fc',init+code,'vif-test',...args],extra)
  const direct=(args,extra={})=>execute(binary,args,{...extra,VIF_NO_DAEMON:'1'})
  writeFileSync(join(root,'sample.txt'),'alpha\nbeta\n')
  return {root,env,shell,direct}
}

test('zsh matches the CLI byte for byte, including framing escapes, failures and large responses',needsZsh,t=>{
  const {root,shell,direct}=fixture(t)
  const strange="spaced 'quoted' \"%0A\"\nnew\rline 🚀.txt"
  writeFileSync(join(root,strange),'--\nλ %0A\nend without newline')
  writeFileSync(join(root,'data.bin'),Buffer.from([0,1,2,3]))
  writeFileSync(join(root,'huge.txt'),'a🦉b\n'.repeat(19000))
  for (const args of [
    ['read',strange],['read',strange+':2-3','sample.txt:2'],['read','data.bin'],['read','not-found'],
    ['read','huge.txt','--max-bytes','131072','--max-tokens','32768'],['read','huge.txt'],
    ['search','λ %0A|end without',strange],['search','bad('],['search','','sample.txt'],
    ['read'],['read','sample.txt:2-1'],['read','../outside']
  ]) {
    const extra={VIF_REQUIRE_COMPLETE:'1'}
    // Removing the CLI from PATH after startup makes accidental fallbacks fail.
    assert.deepEqual(shell('PATH=/no-vif-here; vif "$@"',args,extra),direct(args,extra),JSON.stringify(args))
  }
  const invalid=shell("vif read $'sample.txt\\0suffix'")
  assert.equal(invalid.status,1)
  assert.equal(invalid.stdout.length,0)
  assert.match(invalid.stderr.toString(),/NUL/)
})

test('zsh changes working directory and closes the previous descriptor when re-sourced',needsZsh,t=>{
  const {root,shell}=fixture(t)
  const target=join(root,'workspace\n%0A Français')
  mkdirSync(target)
  symlinkSync(target,join(root,'alias'))
  writeFileSync(join(target,'sample.txt'),'second workspace\n')
  const r=shell(`
    vif read sample.txt || exit 92
    cd alias || exit 93
    vif read sample.txt || exit 94
    fd=$_VIF_FD
    first=$_VIF_SOCKET
    export VIF_DAEMON_DIR=$HOME/second
    eval "$(command vif shell-init zsh)" || exit 95
    [[ -z $_VIF_FD && $_VIF_SOCKET != "$first" ]] || exit 96
    [[ -z $fd || ! -S /dev/fd/$fd ]] || exit 97
    PATH=/no-vif-here
    vif read sample.txt
  `)
  assert.equal(r.status,0,r.stderr.toString())
  assert.equal(r.stderr.length,0)
  assert.equal(r.stdout.toString(),'alpha\nbeta\n'+'second workspace\n'.repeat(2))
})

test('zsh supports pack, locate, aggregate, blob and stats over the live socket',needsZsh,t=>{
  const {root,env,shell,direct}=fixture(t)
  const blob='one\ntwo\nthree'
  const id=createHash('sha256').update(blob).digest('hex').slice(0,16)
  mkdirSync(env.VIF_BLOB_DIR,{mode:0o700})
  writeFileSync(join(env.VIF_BLOB_DIR,id+'.txt'),blob,{mode:0o600})
  writeFileSync(join(root,'main.js'),'function quotaLimit() { return 70 }\n')
  writeFileSync(join(root,'app.log'),'service=web status=502\nservice=api status=200\n')
  writeFileSync(join(root,'usage.jsonl'),'')
  for (const args of [
    ['pack','quotaLimit','--paths','main.js'],['locate','quotaLimit','--paths','main.js'],
    ['agg','app.log','--group-by','service'],['blob',id,'--tail','2'],['stats','usage.jsonl','--json']
  ]) {
    const expected=direct(args)
    assert.equal(expected.status,0,expected.stderr.toString())
    assert.deepEqual(shell('PATH=/no-vif-here; vif "$@"',args),expected,JSON.stringify(args))
  }
})

test('zsh passes unsupported ops, piped input, sandbox and opt-out through unmodified',needsZsh,t=>{
  const {root,shell}=fixture(t)
  writeFileSync(join(root,'vif'),'#!/bin/sh\nprintf "%s\\n" "$@"\nexit 47\n',{mode:0o700})
  for (const [prefix,args] of [
    ['CODEX_SANDBOX=1 ',['read','sample.txt']],['CODEX_SANDBOX= ',['read','sample.txt']],
    ['CODEX_TOOL_CALL_ID=call CODEX_SESSION_ID=session ',['read','sample.txt']],
    ['CODEX_SANDBOX_NETWORK_DISABLED=1 ',['search','one','sample.txt']],
    ['VIF_NO_DAEMON=1 ',['search','one two','sample.txt']],['print data | ',['read','sample.txt']],
    ...['web','proxy','wrap','doctor','init','run','bypass','check'].map(x=>['',[x,'q u o t e']]),
    ['',['blob','--gc']],['',['stats','--watch']],['',[]]
  ]) {
    const r=shell('PATH=$PWD; '+prefix+'vif "$@"',args)
    assert.equal(r.status,47,r.stderr.toString())
    assert.equal(r.stdout.toString(),args.join('\n')+'\n')
    assert.equal(r.stderr.length,0)
  }
})

test('zsh reuses only its own socket and does not leak descriptors to execs or on per-call close',needsZsh,t=>{
  const {shell}=fixture(t)
  const r=shell(`
    PATH=/no-vif-here
    files=(/dev/fd/*)
    before=$#files
    vif read sample.txt >/dev/null || exit 51
    retained=$_VIF_FD
    if [[ $OSTYPE == darwin* ]]; then [[ -n $retained ]] || exit 52; fi
    if [[ -n $retained ]]; then
      /bin/sh -c 'test ! -S /dev/fd/$1' check "$retained" || exit 53
      ( vif read sample.txt >/dev/null && [[ $_VIF_PID == $sysparams[pid] ]] ) || exit 54
    fi
    repeat 48; do
      vif read sample.txt >/dev/null || exit 55
      [[ $_VIF_FD == "$retained" ]] || exit 56
    done
    repeat 48; do
      VIF_ZSH_RECONNECT=1 vif read sample.txt >/dev/null || exit 57
      [[ -z $_VIF_FD ]] || exit 58
    done
    files=(/dev/fd/*)
    (( $#files == before )) || exit 59
  `)
  assert.equal(r.status,0,r.stderr.toString())
  assert.equal(r.stdout.length+r.stderr.length,0)
})

test('zsh reconnects after daemon idle expiry, preserving SIGPIPE handling and output',needsZsh,t=>{
  const {shell}=fixture(t,1)
  const r=shell(`
    trap 'print -u2 caught' PIPE
    vif read sample.txt || exit 61
    for i in {1..80}; do
      [[ -S $_VIF_SOCKET ]] || break
      sleep 0.05
    done
    [[ ! -S $_VIF_SOCKET ]] || exit 62
    vif read sample.txt || exit 63
    [[ -S $_VIF_SOCKET ]] || exit 64
    PATH=/no-vif-here
    vif read sample.txt || exit 65
    kill -s PIPE $$
  `)
  assert.equal(r.status,0,r.stderr.toString())
  assert.equal(r.stdout.toString(),'alpha\nbeta\n'.repeat(3))
  assert.equal(r.stderr.toString(),'caught\n')
})
