import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {binary, cliTimeout} from './mcp.mjs'

const minimum = 'name = "example"\nmatch = ["example", "list"]\n'

function tester(t, fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'vif-toml-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const path = join(dir, 'example.toml')
  if (fixture) {
    writeFileSync(join(dir, 'raw.txt'), fixture.raw)
    writeFileSync(join(dir, 'expected.txt'), fixture.expected)
  }
  return (source, valid = false) => {
    writeFileSync(path, source, {mode:0o600})
    const run = spawnSync(binary, ['filter','--test',path], {
      cwd:dir, encoding:'utf8', timeout:cliTimeout(5000),
      env:{...process.env, HOME:dir, VIF_LOG:'', VIF_ROUTE_BYPASS:'', VIF_PROJECT_FILTERS:''}
    })
    assert.ifError(run.error)
    assert.equal(run.signal, null)
    const message = run.stderr + run.stdout
    assert.equal(run.status === 0, valid, message + ' / ' + source.toString().slice(0, 150))
    if (!valid) assert.match(message, /[a-z]/i)
    return message
  }
}

test('filter TOML supports comments, multiline arrays, literal regexes and Unicode escapes', t => {
  const check = tester(t)
  check(minimum, true)
  check(String.raw`# Contributor filter
name = 'example-v2'
match = ["example", "list", "quoted \"arg\""]
read_only = true
strip_ansi = false
dedup = true
strip = [
  '^\s*loading', # literal PCRE2 escape
  "^\\d+% #progress", # the first hash is data
]
keep = ["\u00c9chec", "\U0001F6A8", 'error #']
replace = [
  {pattern = 'v\d+', with = ''},
  {with = "normalized", pattern = "^old"},
]
on_error = "passthrough"
keep_head = +10
keep_tail = 0
max_bytes = 8_192`.replaceAll('\n','\r\n'), true)
})

test('filter TOML decodes escapes exactly and respects quoted hashes in a golden case', t => {
  const check = tester(t, {
    raw: '123 loading\n456 loading\nWARNING #23\n',
    expected: '⚠ ☀ 🚨 #23\n'
  })
  check(minimum + String.raw`
strip = ['^\d+ loading', '^WARNING']
keep = ["WARNING #\\d+"] # with trailing comment
replace = [{pattern = "^WARNING", with = "\u26A0 \u2600 \U0001F6A8"}]
`, true)
})

test('filter TOML rejects malformed, ambiguous or executable configuration without printing values', t => {
  const check = tester(t)
  const diagnostic = check(minimum + 'execute = "private-marker"')
  assert.match(diagnostic, /line 3\b/)
  assert.doesNotMatch(diagnostic, /private-marker/)
  for (const invalid of [
    'name = "other"', 'dedup=true\ndedup=false', '[table]', 'nested.key = "x"',
    'strip_ansi=1', 'read_only="true"', 'read_only=true false', 'on_error="drop"',
    'strip=["a" "b"]', 'keep=["unterminated]', 'keep=["x",,]', 'keep="x"', 'keep=[["a"]]',
    'replace=[{pattern="x"}]', 'replace=[{pattern="x", with="", with="y"}]',
    'replace=[{pattern="x", with="", exec="ignored"}]', 'replace=[{pattern="x", with="",}]',
    'replace=[{pattern="x", with="\\u001b"}]', 'keep=["\\s"]', 'strip=["\\uD800"]',
    'keep=["\\U00110000"]', 'keep=["\\u0000"]', 'keep=["x\r\ny"]', '# comment\rkeep=[]',
    'keep_head=-1', 'keep_tail=01', 'max_bytes=1__2', 'max_bytes=1.5'
  ]) check(minimum + invalid)
  check(Buffer.concat([Buffer.from(minimum + '#'), Buffer.from([0xc0,0x80])]))
  check(minimum + '#\0')
})

test('filter TOML enforces slug and exact argv requirements', t => {
  const check = tester(t)
  check('match=["example"]')
  check('name="example"')
  for (const name of ['','1example','Example','foo/bar','a'.repeat(49)])
    check(`name="${name}"\nmatch=["example"]`)
  for (const args of [[],[''],['..'],['/bin/example'],['example',' '],['example','a\nb'],Array(17).fill('a')])
    check('name="example"\nmatch=' + JSON.stringify(args))
})

test('filter TOML bounds decoded bytes and rule count across strip, keep and replace', t => {
  const check = tester(t)
  const rules = 'on_error="filter"\nstrip=' + JSON.stringify(Array(30).fill('loading')) +
    '\nkeep=["' + 'é'.repeat(128) + '"]\nreplace=[{pattern="a",with="' + 'b'.repeat(256) + '"}]'
  const limits = rules + '\nkeep_head=1000\nkeep_tail=1000\nmax_bytes=4194304\n#'
  check((minimum + limits) + 'x'.repeat(65536 - Buffer.byteLength(minimum + limits)), true)
  check(minimum + '#' + 'x'.repeat(65536 - Buffer.byteLength(minimum)))
  for (const invalid of [
    rules.replace('strip=[', 'strip=["extra",'), 'strip=[""]', 'keep=["' + 'é'.repeat(129) + '"]',
    'replace=[{pattern="x",with="' + 'y'.repeat(257) + '"}]', 'max_bytes=0',
    'keep_head=1001', 'keep_tail=1001', 'max_bytes=4194305', 'max_bytes=' + '9'.repeat(64)
  ]) check(minimum + invalid)
})
