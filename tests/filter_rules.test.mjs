import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vif-rules-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, 'filter.toml')
  const invoke = (spec, input, status=0) => {
    writeFileSync(file, 'name = "sample"\nmatch = ["sh"]\n'+spec+'\n', {mode:0o600})
    const args = status
      ? ['run', '--filter-file', file, '--', 'sh', '-c', 'cat; exit '+status]
      : ['filter', '--filter-file', file]
    const result = spawnSync(binary, args, {
      input, cwd:dir, timeout:cliTimeout(5000), maxBuffer:8*1024*1024,
      env:{...process.env, HOME:dir, VIF_LOG:'', VIF_ROUTE_BYPASS:'', VIF_PROJECT_FILTERS:''}
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stderr.toString())
    assert.equal(result.stderr.length, 0, result.stderr.toString())
    assert.ok(result.stdout.length <= Buffer.byteLength(input))
    return result.stdout
  }
  return (rules, input, status) => {
    const output = invoke(rules, input, status)
    return Buffer.isBuffer(input) ? output : output.toString()
  }
}

test('rules evaluate keep before strip, remove SGR, normalize, then dedup adjacent lines', t => {
  const apply = setup(t)
  const spec = String.raw`
strip = ['^task']
keep = ['action']
replace = [{pattern = 'step #[0-9]+', with = 'step'}, {pattern = 'foo', with = '$1'}]
dedup = true
`
  const raw = '\x1b[31mtask noise\x1b[0m\r\ntask action foo foo\r\nstep #1\nstep #2\nstep #3\nnext\nstep #4'
  assert.equal(apply(spec,raw), 'task action $1 $1\nstep x3\nnext\nstep')
  assert.equal(apply("strip_ansi = false\nstrip = ['^task']",raw), raw.split('\n')[0]+'\n'+raw.split('\n').slice(2).join('\n'))
  assert.equal(apply("strip = ['^task']", 'task noise\n'), '')
  assert.equal(apply("strip = ['^task']", 'task noise\nfinal'), 'final')
})

test('head and tail override strip, and byte limits reserve priority lines in original order', t => {
  const apply = setup(t)
  const raw = 'top\n'+'work in progress\n'.repeat(10)+'required\n'+'ordinary line\n'.repeat(50)+'ERROR: oops\nend\n'
  const spec = "keep_head=1\nkeep_tail=1\nkeep=['^required']\n"
  assert.equal(apply(spec+"strip=['.*']", raw), 'top\nrequired\nend\n')
  assert.equal(apply(spec+'max_bytes=29', raw), 'top\nrequired\nERROR: oops\nend\n')
  assert.equal(apply('max_bytes=5','☀☀☀☀'), '☀')
  assert.equal(apply("replace=[{pattern='(?=.)',with='+'}]\nstrip=['^noise']", 'noise noise\n☀æ'), '+☀+æ')
})

test('nonzero exits preserve exact status and use keep, filter or passthrough behavior', t => {
  const apply = setup(t)
  const raw = 'title\nprogress\nWArNiNg: busy\nERROR: denied\nfailed to run\nurl: details\nreminder\nfooter\n'
  const spec = "keep_head=1\nkeep_tail=1\nkeep=['url:']\nstrip=['^progress','^url:', '^failed']\n"
  const kept = raw.replace('progress\n','').replace('reminder\n','')
  assert.equal(apply(spec,raw,73), kept)
  assert.equal(apply(spec+'on_error="keep"',raw,41), kept)
  assert.equal(apply(spec+'on_error="filter"',raw,9), raw.replace('progress\n','').replace('failed to run\n',''))
  assert.equal(apply(spec+'on_error="passthrough"',raw,23), raw)
  assert.equal(apply("strip=['.*']", 'progress\nTypeError: bad argument\n',17), 'TypeError: bad argument\n')
  assert.equal(apply("strip=['.*']", 'unclassified detail\n',17), 'unclassified detail\n')
})

test('non-shrinking edits, invalid text, unsupported escapes and oversize streams remain raw', t => {
  const apply = setup(t)
  for (const word of ['bat','cats'])
    assert.equal(apply(`replace=[{pattern='cat', with='${word}'}]`,'cat\n'), 'cat\n')
  for (const suffix of [[0],[0xff],[0xc0,0x80],[27,91,50,74]]) {
    const raw = Buffer.concat([Buffer.from('drop this\n'), Buffer.from(suffix)])
    assert.deepEqual(apply("strip=['^drop']",raw), raw)
  }
  const large = Buffer.alloc(4*1024*1024+1,'drop text\n')
  assert.ok(apply("strip=['^drop']",large).equals(large))
})

test('regex and replacement limits fail open for the whole stream without losing earlier bytes', t => {
  const apply = setup(t)
  const raw = 'drop this\n'+'a'.repeat(8192)+'!\n'
  assert.equal(apply("strip=['^drop','(*NO_AUTO_POSSESS)^(a+)+$']",raw),raw)
  assert.equal(apply("strip=['^drop']\nreplace=[{pattern='a',with=''}]",raw),raw)
  const manyStarts = 'drop this\n'+'a'.repeat(32768)+'!\n'
  assert.equal(apply("strip=['^drop','(*NO_START_OPT)(?=.*)x']",manyStarts),manyStarts)
})

test('filter --test reports invalid regex offsets without printing the pattern', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vif-regex-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, 'filter.toml')
  for (const bad of ["keep=['sensitive(']", "strip=['sensitive[']", "replace=[{pattern='sensitive(',with=''}]"]) {
    writeFileSync(file, 'name="demo"\nmatch=["demo"]\n'+bad+'\n', {mode:0o600})
    const result = spawnSync(binary, ['filter','--test',file], {
      cwd:dir, timeout:cliTimeout(5000), encoding:'utf8', env:{...process.env, HOME:dir, VIF_LOG:'', VIF_ROUTE_BYPASS:''}
    })
    assert.ifError(result.error)
    assert.ok(result.status > 0)
    assert.match(result.stdout+result.stderr,/regex at byte \d+/i)
    assert.doesNotMatch(result.stdout+result.stderr,/sensitive/)
  }
})
