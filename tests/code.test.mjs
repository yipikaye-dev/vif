import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {cliTimeout} from './mcp.mjs'

const binary = process.env.VIF_BIN || resolve(dirname(fileURLToPath(import.meta.url)), '../build/vif')
const temp = mkdtempSync(join(tmpdir(), 'vif-code-'))
const root = join(temp, 'project')
after(() => rmSync(temp, { recursive: true, force: true }))
function put(name, contents) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}
function invoke(args) {
  return spawnSync(binary, ['code_query', '--root', root], {
    input: JSON.stringify(args), encoding: 'utf8', timeout: cliTimeout(10000)
  })
}
function query(args) {
  const { error, stdout, stderr, status } = invoke(args)
  assert.ifError(error)
  assert.equal(status, 0, stderr)
  const bytes = Math.min(args.max_bytes ?? 32768, 4 * (args.max_tokens ?? 8192))
  assert.ok(Buffer.byteLength(stdout.trimEnd()) <= bytes, 'serialized output exceeded ' + bytes + ' bytes')
  return JSON.parse(stdout)
}
function rejects(args) {
  const { error, status } = invoke(args)
  assert.ifError(error)
  assert.notEqual(status, 0, JSON.stringify(args))
}

put('src/a.ts', 'alpha\nBeta = 25\ngamma')
put('src/nested/b.ts', 'beta = 5\nnoise\n')
put('readme.ts', 'beta = 3')
put('src/nested/ignored.ts', 'beta = 40')
put('src/generated.inc', 'beta = 44')
put('src/included.inc', 'beta = 50')
put('vendor/library.ts', 'beta = 1')
put('vendor2/library.ts', 'beta = 3')
put('.gitignore', '# project ignore list\nvendor/\n*.inc\n!src/included.inc\n')
put('src/nested/.gitignore', '/ignored.ts\n')
put('data.bin', 'beta = 8\u0000x')
put('encoding.bin', Buffer.from([0x42,0xff,0xc0,0x9e]))
put('.secret', 'secret')
put('logs/one', 'ERROR x\nINFO x\nERROR y\nERROR x\n')
put('logs/two', 'ERROR z\r\nERROR y\r\nINFO y')
put('../outside', 'critical')
symlinkSync('../outside', join(root, 'link'))
symlinkSync('src', join(root, 'alias'))
linkSync(join(temp, 'outside'), join(root, 'hardlink'))

test('reads inclusive ranges, including repeated files and no final newline', () => {
  const res = query({ op: 'read', ranges: [
    { path: 'src/a.ts', start: 2, end: 2 }, { path: 'readme.ts' }, { path: './src/a.ts', start: 3 }
  ] })
  assert.deepEqual(res.results, [
    { path: 'src/a.ts', start: 2, end: 2, text: 'Beta = 25\n' },
    { path: 'readme.ts', start: 1, end: 1, text: 'beta = 3' },
    { path: 'src/a.ts', start: 3, end: 3, text: 'gamma' }
  ])
  assert.equal(res.files, 2)
  assert.equal(res.truncated, false)
})

test('literal and prefiltered search preserve PCRE2 lines, escapes, context and limits', () => {
  const file='literal-probes.txt'
  put(file,[
    'clear(', 'clearX', 'class Ledger', 'finishSteps', 'status=…skipped', "status='skipped",
    'status=skipped', 'rollup but no prefix', 'mode or rollup', 'step_ids', 'ab|cd', 'foo.bar',
    'fooXbar', 'check_cli', 'CHECK_CLI', 'A\\\\B', 'alpha', '123', 'βeta', '', 'tail'
  ].join('\n'))
  try {
    const args={op:'search',paths:[file]}
    for (const pattern of [
      'check_cli',String.raw`clear\(|class Ledger|finishSteps`,'mode.*rollup|step_ids|finishSteps',
      'status=.skipped','foo\\.bar',String.raw`ab\|cd|foo\.bar`,String.raw`A\\\\B`,
      'foo..ar|.*tail','.*','x|','|x','a?b','[ab]+','^check_cli$',String.raw`\d+|\bβeta`,
      '(?<=class )Ledger','(?i)check_cli','(?!foo).*','(?:ab|c)d','x|1|2|3|4|5|6|7|8|tail'
    ]) {
      const options={...args,context_lines:1,limit:4}
      // An empty lookahead disables all prefiltering on the reference.
      assert.deepEqual(query({...options,pattern}),query({...options,pattern:'(?=)'+pattern}),pattern)
    }
    assert.equal(query({...args,pattern:'check_cli',ignore_case:true}).results.length,2)
    rejects({...args,pattern:'check_cli',group:0})
    rejects({...args,pattern:'clear\\'})
    rejects({...args,pattern:'a|('})
  } finally { rmSync(join(root,file)) }
})

test('line anchors stay local to each alternative and each prefiltered run', () => {
  const file='anchors.txt'
  put(file,[
    '## topic', ' # topic', 'x## topic', 'end', 'ending', 'the end', 'exact', 'inexact',
    'exactly', '^topic$', '^topic', 'a|b', 'ab|cd', '', '    ChatRequest:', '  ChatRequest:',
    'GET /presets/{slug}', '  /presets:', '  "/presets":', '  /other:',
    '    CreatePresetRequest:', '    99PresetRequest:', 'x    AddPresetRequest:',
    'x and suffix', 'x and suffix ignored', 'entry α', 'entry αβ', 'last end'
  ].join('\r\n'))
  try {
    const args={op:'search',paths:[file]}
    for (const pattern of [
      '^## ', '^    ChatRequest:', '^## |end$|^exact$|topic', '^exact$|^## |end$',
      '^$', '^', '$', 'end$|', 'x^y', 'x$y', '^x.*suffix$', '^entry .$',
      String.raw`^\^topic\$$|^a\|b$|cd$`, String.raw`^ab\|cd$|a\|^b`,
      String.raw`presets/\{slug\}|^  /presets|^  "/presets|^    [A-Za-z]+PresetRequest:`,
      '^    [A-Za-z]+PresetRequest:$', '^[a-z]*end$', '^[[:alpha:]]+ end$', '^entry [^z]$'
    ]) {
      const fast=query({...args,pattern})
      const reference=query({...args,pattern:'(?=)'+pattern})
      assert.deepEqual(fast,reference,pattern)
    }
    rejects({...args,pattern:'^abc[z-a]+$'})
  } finally { rmSync(join(root,file)) }
})

test('ASCII text fast path still rejects NUL and malformed UTF-8 at word boundaries', () => {
  const file='utf8.txt'
  const args={op:'search',paths:[file],pattern:'^row'}
  try {
    for (let i=0;i<8;i++) {
      const prefix='row data'+' '.repeat(i)
      put(file,prefix+'🌍 more data')
      assert.equal(query(args).results[0].text,prefix+'🌍 more data')
      put(file,prefix+'\0 more data')
      rejects(args)
      put(file,Buffer.concat([Buffer.from(prefix),Buffer.from([0xed,0xa0,0x80]),Buffer.from(' more data')]))
      rejects(args)
    }
  } finally { rmSync(join(root,file)) }
})

test('bulk literal scan preserves line numbers across sparse candidates and partial last lines', () => {
  const file='sparse.txt'
  const row='    WorkerRequest:'
  const block='  other value\r\n'.repeat(500)
  put(file,[row,block,'comment '+row,'    WorkerRequest: extra',block,row,block,row].join('\n'))
  try {
    const args={op:'search',paths:[file]}
    for (const pattern of ['^'+row, '^'+row+'$', 'WorkerRequest:$', 'WorkerRequest', 'no hits']) {
      for (const limit of [2,100])
        assert.deepEqual(query({...args,pattern,limit}),query({...args,pattern:'(?=)'+pattern,limit}),pattern)
    }
  } finally { rmSync(join(root,file)) }
})

test('regex search respects root and nested ignores, globstar, exclusions and path overlap', () => {
  const request = { op: 'search', pattern: '^beta\\s*= (?:[2-9]|25)$', ignore_case: true,
                    globs: ['**/*.ts', '!vendor2/**'] }
  const lines = args => query(args).results.map(r => [r.path, r.line])
  assert.deepEqual(lines(request), [['readme.ts', 1], ['src/a.ts', 2], ['src/nested/b.ts', 1]])
  assert.deepEqual(lines({ ...request, globs: ['src/**/*.ts'], paths: ['src','src/nested'] }),
                  [['src/a.ts', 2], ['src/nested/b.ts', 1]])
  assert.deepEqual(lines({ ...request, pattern: 'beta', globs:['*.inc'] }), [['src/included.inc', 1]])
  assert.deepEqual(lines({ ...request, pattern:'beta', paths:['src/nested'] }), [['src/nested/b.ts', 1]])
  assert.equal(lines({ ...request, pattern:'beta', respect_gitignore:false }).length, 5)
  const limited = query({ ...request, limit: 1 })
  assert.equal(limited.results.length, 1)
  assert.equal(limited.truncated, true)
  assert.equal(query({ op: 'search', pattern: 'critical|secret' }).results.length, 0)
  assert.equal(query({ op: 'search', pattern: 'beta' }).skipped, 2)
  assert.equal(query({ op: 'search', paths:['vendor'], pattern: 'beta' }).results.length, 0)
})

test('one read can discover and return small files across filtered directories', () => {
  const read = {op:'read', paths:['src', 'src/nested', 'vendor'], globs:['**/*.ts']}
  const res = query(read)
  assert.equal(res.files, 2)
  assert.equal(res.truncated, false)
  assert.deepEqual(res.results, [
    {path:'src/a.ts', start:1, end:3, text:'alpha\nBeta = 25\ngamma'},
    {path:'src/nested/b.ts', start:1, end:2, text:'beta = 5\nnoise\n'}
  ])
  rejects({...read,ranges:[{path:'src/a.ts'}]})
  rejects({op:'read'})
})

test('files lists only metadata for visible, filtered text files in deterministic order', () => {
  const args = { op: 'files', globs: ['**/*.ts', '!vendor2/**'] }
  const res = query(args)
  assert.deepEqual(res.results, [
    { path: 'readme.ts', bytes: 8, lines: 1 },
    { path: 'src/a.ts', bytes: 21, lines: 3 },
    { path: 'src/nested/b.ts', bytes: 15, lines: 2 }
  ])
  assert.equal(res.files, 3)
  assert.equal(res.truncated, false)
  assert.deepEqual(query({ ...args, paths: ['src/nested', 'src', 'vendor'] }).results,
                   [res.results[2], res.results[1]])
  assert.equal(query({ ...args, respect_gitignore: false }).files, 5)
  assert.deepEqual(query({ op: 'files', globs: ['*.inc'] }).results.map(r => r.path), ['src/included.inc'])
  const limited = query({ ...args, limit: 2 })
  assert.deepEqual(limited.results, res.results.slice(0, 2))
  assert.equal(limited.truncated, true)
  assert.equal(query({ ...args, limit: 3 }).truncated, false)
})

test('files skips oversized, binary, linked and hidden entries, and counts logical lines', () => {
  put('inventory/empty', '')
  put('inventory/unicode', '✦\r\n\nnode')
  put('inventory/big', '')
  truncateSync(join(root, 'inventory/big'), 17 * 1024 * 1024)
  const res = query({ op: 'files' })
  assert.deepEqual(res.results.filter(item => item.path.startsWith('inventory/')), [
    { path: 'inventory/empty', bytes: 0, lines: 0 },
    { path: 'inventory/unicode', bytes: 10, lines: 3 }
  ])
  assert.equal(res.skipped, 3)
  assert.ok(res.results.every(r => !/^(alias|hardlink|link|\.|data\.bin|encoding\.bin)/.test(r.path)))
  const short = query({ op: 'files', max_bytes: 256 })
  assert.equal(short.truncated, true)
  assert.ok(short.results.length > 0)
  assert.deepEqual(short.results, res.results.slice(0, short.results.length))
})

test('context lines stay within the matched file, preserve blanks and keep line numbers', () => {
  put('around/a', 'a\r\n\r\nfirst\nsecond\nend')
  put('around/b', 'first\n')
  const args = { op: 'search', paths: ['around'], pattern: 'first|second', context_lines: 2 }
  const res = query(args)
  assert.deepEqual(res.results, [
    { path: 'around/a', line: 3, text: 'first', before: ['a', ''], after: ['second', 'end'] },
    { path: 'around/a', line: 4, text: 'second', before: ['', 'first'], after: ['end'] },
    { path: 'around/b', line: 1, text: 'first', before: [], after: [] }
  ])
  assert.equal(res.truncated, false)
  assert.equal(query({ ...args, limit: 1 }).truncated, true)
  assert.deepEqual(query({ ...args, context_lines: 0 }).results[0], { path: 'around/a', line: 3, text: 'first' })
  put('around/long', '"'.repeat(2000) + '\nhead\nfirst\ntail')
  const tiny = query({ ...args, paths: ['around/long'], context_lines: 10, max_bytes: 256 })
  assert.equal(tiny.truncated, true)
  assert.deepEqual(tiny.results, [{ path: 'around/long', line: 3, text: 'first', before: ['head'], after: ['tail'] }])
  for (const context_lines of [-1, 1.5, '2', 11]) rejects({ ...args, context_lines })
})

test('rank, filter, dedupe, count and regex grouping over files or inline output', () => {
  const args = { op: 'aggregate', paths: ['logs'], pattern: '^ERROR (.+)$', group: 1 }
  const ranked = query({ ...args, top_k: 2 })
  assert.deepEqual(ranked.results, [{ value:'x',count:2 }, { value:'y',count:2 }])
  assert.equal(ranked.matches, 5)
  assert.equal(ranked.distinct, 3)
  assert.equal(ranked.truncated, true)
  assert.deepEqual(query({ ...args, mode:'dedupe' }).results, ['x','y','z'])
  assert.deepEqual(query({ ...args, mode:'filter' }).results, ['x','y','x','z','y'])
  assert.equal(query({ ...args, mode:'count' }).matches, 5)
  const inline = { op:'aggregate', text:'c\na\nb\na\nb\na', top_k:2 }
  assert.deepEqual(query(inline).results, [{ value:'a',count:3 }, { value:'b',count:2 }])
  const values = Array.from({length:5000}, (_,i) => String(i))
  assert.deepEqual(query({ ...inline, text:[...values,'455','122','455'].join('\n') }).results,
                   [{ value:'455',count:3 }, { value:'122',count:2 }])
})

test('quoted multibyte output respects byte and token budgets without broken text', () => {
  put('large.txt', '✦"'.repeat(5000))
  for (const limit of ['max_tokens','max_bytes']) {
    const res = query({ op:'read', ranges:[{path:'large.txt'}], [limit]:256 })
    assert.equal(res.truncated, true)
    assert.ok(res.results[0].text.startsWith('✦"'))
    assert.equal(res.results[0].partial, true)
    assert.ok(!res.results[0].text.includes('�'))
    if (limit === 'max_tokens') assert.ok(Buffer.byteLength(res.results[0].text) > 256)
  }
})

test('partial ranges fill the escaped budget and end on the reported complete line', () => {
  const line = '\u0001\t\b"\\🌎\r\n'
  put('escaped', line.repeat(10000))
  const ranges = [{ path: 'readme.ts' }, { path: 'escaped', start: 10 }]
  for (const max_bytes of [360, 1024, 16384, 32768]) {
    const res = query({ op: 'read', ranges, max_bytes })
    assert.equal(res.truncated, true)
    assert.equal(res.results[0].text, 'beta = 3')
    const part = res.results[1]
    assert.equal(part.partial, true)
    assert.equal(part.text, line.repeat(part.end - part.start + 1))
    assert.ok(Buffer.byteLength(JSON.stringify(res)) > max_bytes - 100)
  }
})

test('batch keeps independent scan state and returns ordered standalone answers', () => {
  const queries = [
    { op: 'files', paths: ['src'], globs: ['**/*.inc'], respect_gitignore: false },
    { op: 'search', paths: ['src'], pattern: '^beta', context_lines: 1 },
    { op: 'read', ranges: [{ path: 'src/a.ts', start: 2 }] },
    { op: 'aggregate', paths: ['logs'], pattern: 'ERROR', mode: 'count' }
  ]
  const res = query({ op: 'batch', queries })
  assert.equal(res.truncated, false)
  assert.deepEqual(res.results, queries.map(query))
})

test('batch context_lines applies to searches and can be overridden locally', () => {
  const files = { op: 'files', paths: ['src'] }
  const search = { op: 'search', pattern: 'Beta', paths: ['src/a.ts'] }
  const queries = [files, search, { ...search, context_lines: 0 }]
  const result = query({ op:'batch', context_lines:1, queries })
  assert.deepEqual(result.results, [
    query(files), query({...search, context_lines:1}), query(search)
  ])
  rejects({op:'batch', context_lines:11, queries})
})

test('batch isolates bad arguments, unsafe inputs and nested calls', () => {
  const read = { op: 'read', paths: ['readme.ts'] }
  const queries = [
    read, { op: 'search', pattern: '(' }, { op: 'read', paths: ['link'] },
    { op: 'batch', queries: [read] }, { op: 'files', max_bytes: 1024 }, null,
    { op: 'search', pattern: 'x', context_lines: 12 }, read
  ]
  const res = query({ op: 'batch', queries })
  assert.equal(res.results.length, queries.length)
  assert.deepEqual(res.results[0], query(read))
  for (const item of res.results.slice(1, -1)) assert.ok(item.error)
  assert.match(res.results[3].error, /nested/i)
  assert.deepEqual(res.results.at(-1), query(read))
  for (const queries of [undefined, [], {}, Array(9).fill(read)]) rejects({ op: 'batch', queries })
  rejects({ op: 'batch', queries, paths: ['src'] })
})

test('batch shares one serialized budget, preserving partial and later answers', () => {
  put('batch/large', '✦"\n'.repeat(5000))
  const read = { op: 'read', paths: ['readme.ts'] }
  const queries = [
    read, { op: 'read', paths: ['batch/large'] },
    { op: 'aggregate', text: 'a\na\nb', mode: 'count' }
  ]
  const res = query({ op: 'batch', queries, max_tokens: 256 })
  assert.equal(res.truncated, true)
  assert.deepEqual(res.results[0], query(read))
  assert.equal(res.results[1].results[0].partial, true)
  assert.deepEqual(res.results[2], query(queries[2]))
  for (const max_bytes of [256, 301, 560, 768, 1024]) {
    const tiny = query({ op: 'batch', queries: [...queries, ...queries, ...queries.slice(1)], max_bytes })
    assert.equal(tiny.truncated, true)
    assert.deepEqual(tiny.results[0], query(read))
  }
})

test('rejects unsafe paths, malformed patterns, invalid counts and ambiguous inputs', () => {
  for (const path of ['hardlink', 'link', 'alias/a.ts', '.secret', '../outside', '/etc/hosts',
                      'src/../readme.ts', 'data.bin', 'encoding.bin', 'src/a.ts\0.txt']) {
    rejects({ op:'read', ranges:[{path}] })
    rejects({ op:'search', paths:[path], pattern:'secret' })
    rejects({ op:'files', paths:[path] })
  }
  rejects({op:'read',ranges:[{path:'src/a.ts',start:3,end:2}]})
  rejects({op:'read',ranges:[{path:'src/a.ts',stop:1}]})
  rejects({op:'search',pattern:'beta',path:'src/a.ts'})
  rejects({op:'search',pattern:'beta',text:'ignored'})
  rejects({op:'search',pattern:'['})
  rejects({op:'search',pattern:'a',limit:-1})
  rejects({op:'aggregate',group:2,pattern:'(.)',text:'x'})
  rejects({op:'aggregate',text:'x',paths:['src']})
  rejects({op:'aggregate',text:'x',top_k:0})
})
