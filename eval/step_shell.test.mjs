import assert from 'node:assert/strict'
import test from 'node:test'
import {decodeSteps} from './step_shell.mjs'

const parse=command=>decodeSteps({command})
const reads=command=>parse(command).filter(part=>!part.invalid).map(part=>part.args)
const skip={invalid:true,args:[],next:';'}

test('extract separate stock and vif reads from mixed desktop command chains',()=>{
  const source="git status -sb; VIF_LOG= vif read eval/ui.test.mjs:232-266; rg -n 'link|popstate' eval/ui.test.mjs | head -30; date"
  const expected=[skip,{args:['vif','read','eval/ui.test.mjs:232-266'],next:';'},
    {args:['rg','-n','link|popstate','eval/ui.test.mjs'],next:'|'},
    {args:['head','-30'],next:';'},{...skip,next:''}]
  assert.deepEqual(parse(source),expected)
  assert.deepEqual(parse(['/bin/zsh','-lc',source]),expected)
  assert.deepEqual(parse("sed -n '1,120p' eval/step_plan.mjs && echo \"---\" && sed -n '1,100p' eval/live_watch.mjs"),[
    {args:['sed','-n','1,120p','eval/step_plan.mjs'],next:'&&'},{...skip,next:'&&'},
    {args:['sed','-n','1,100p','eval/live_watch.mjs'],next:''}])
  assert.deepEqual(reads('git status -sb; VIF_LOG= vif read foo'),[['vif','read','foo']])
  assert.equal(parse('false && cat a; cat b')[0].next,'&&')
})

test('strip benign assignments and env, never propagate values or loader options',()=>{
  for (const prefix of ['VIF_LOG=',"VIF_LOG=''","NO_COLOR=1 VIF_LOG= LC_ALL=C",
    'env -- LC_ALL=C.UTF-8','/usr/bin/env VIF_LOG=','VIF_WEB_CACHE=0','TZ=UTC LANG=C.utf8',
    'VIF_LOG="" NO_COLOR="1" LC_ALL="C"']) {
    assert.deepEqual(reads(prefix+' vif search "one|two" file'),[['vif','search','one|two','file']],prefix)
  }
  const argv=['env','LC_ALL=C','VIF_LOG=','vif','read','file:10-20']
  assert.deepEqual(reads(argv),[argv.slice(3)])
  for (const prefix of ['VIF_LOG=trace','VIF_WEB_CACHE=folder','env -C elsewhere','env -S',
    'PATH=bin','LD_PRELOAD=file','SHELL=/bin/sh','SECRET=a','env UNKNOWN=1']) {
    assert.deepEqual(reads(prefix+' cat hidden; cat visible'),[['cat','visible']],prefix)
  }
})

test('quoted program data and literal argv never become sibling commands',()=>{
  const file='/repo with spaces/records.log'
  assert.deepEqual(reads(`rg -n 'one; cat ghost && two|3' "${file}" | head -n 4`),
    [['rg','-n','one; cat ghost && two|3',file],['head','-n','4']])
  assert.deepEqual(reads(['rg','-n','foo; cat fake',file]),[['rg','-n','foo; cat fake',file]])
  assert.deepEqual(reads('python3 -c "print(\'cat fake; cat ghost\')" && cat real'),[['cat','real']])
  assert.deepEqual(reads("awk '{print $2}' x | sort | uniq -c | sort -nr | head -4"),
    [['awk','{print $2}','x'],['sort'],['uniq','-c'],['sort','-nr'],['head','-4']])
  assert.deepEqual(reads('rg "key|token|password" src; cat src/a'),[['rg','key|token|password','src'],['cat','src/a']])
  assert.deepEqual(reads('echo "cd"; cat a'),[['cat','a']])
  assert.deepEqual(reads("sh -lc 'cd src && cat a; head -2 b'"),[['cd','src'],['cat','a'],['head','-2','b']])
})

test('unsafe statements never expose a safe-looking fragment of a pipeline',()=>{
  for (const stmt of ['cat secret > dest','cat secret >> dest','cat secret 2>&1',
    'cat secret | head > out','cat secret | sh','echo unknown | cat secret','touch x','rm -rf build',
    'cat secret | # lost consumer\ncat fake','cat "$name"','cat $(echo x; cat ghost)','cat <(cat ghost)',
    'echo `cat hidden; cat ghost`','cat a || cat b','cat src/{x,y}.js']) {
    assert.deepEqual(parse('cat first; '+stmt+'; cat last'),[
      {args:['cat','first'],next:';'},skip,{args:['cat','last'],next:''}],stmt)
  }
  assert.deepEqual(reads('cat a # cat hidden; cat secret\ncat b'),[['cat','a'],['cat','b']])
  assert.deepEqual(reads('rg value |\n head -n 3'),[['rg','value'],['head','-n','3']])
})

test('never extract reads from script bodies, incomplete control flow or an uncertain cwd',()=>{
  for (const stmt of ['cd "$HOME"; cat fake','pushd dir; cat fake','command cd x; cat fake','echo x | cd dir; cat fake',
    'if true; then echo x; cat fake; fi','(cd there; cat fake)','{ cat a; cat fake; }',
    'cat "unterminated; cat fake','cat "$(printf \'x\'; cat fake)"; cat ghost',
    'node <<EOF\ncat fake\ncat ghost','python3 <<A <<B\nA\ncat fake\nB']) {
    assert.deepEqual(reads('cat first; '+stmt),[['cat','first']],stmt)
  }
  assert.deepEqual(reads("cat first; python3 - <<'PY'\ncat ghost\nPY\ncat last"),[['cat','first'],['cat','last']])
})

test('MCP and bounded inputs preserve data-only decoding',()=>{
  const args={op:'search',pattern:'x; cat fake'}
  assert.deepEqual(decodeSteps({tool:'code_query',args}),[{args:['vif','code_query',JSON.stringify(args)],next:''}])
  assert.deepEqual(decodeSteps({tool:'run_check',args}),[])
  for(const value of ['x'.repeat(16385),[],['cat',null],['bash','-c','cat x','arg']])assert.deepEqual(parse(value),[])
  assert.equal(parse('cat a;'.repeat(170)).length,64)
  assert.equal(parse('cat a # note\n'.repeat(170)).length,64)
})
