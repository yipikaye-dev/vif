import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {cliTimeout} from './mcp.mjs'

const binary = process.env.VIF_BIN || resolve(dirname(fileURLToPath(import.meta.url)), '../build/vif')
const temp = mkdtempSync(join(tmpdir(), 'vif-trace-'))
const root = join(temp, 'project')
after(() => rmSync(temp, { recursive: true, force: true }))

function put(path, text) {
  const dest = join(root, path)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, text)
}
function invoke(args) {
  return spawnSync(binary, ['code_query', '--root', root], {
    input: JSON.stringify({ op: 'trace', ...args }), encoding: 'utf8', timeout: cliTimeout(10000)
  })
}
function trace(args) {
  const { error, status, stdout, stderr } = invoke(args)
  assert.ifError(error)
  assert.equal(status, 0, stderr)
  const bytes = Math.min(args.max_bytes ?? 32768, 4 * (args.max_tokens ?? 8192))
  assert.ok(Buffer.byteLength(stdout.trimEnd()) <= bytes)
  return JSON.parse(stdout)
}
const snippets = args => trace(args).results.map(r => r.text).join('\n')

put('.gitignore', 'generated/\n')
put('generated/old.ts', 'serve("/catalog/merge", run("obsolete"))')
put('src/routes.ts', 'serve("/other/merge", run("other.merge"))\nserve("/catalog/merge", run("catalog.merge"))')
put('src/registry.ts', 'bind("catalog.merge", { handler: "syncCatalog" })\nbind("other.merge", { handler: "syncElse" })')
put('src/workers/index.ts', 'import { rejectJob } from "../policy"\nexport function syncCatalog(ctx: Job) {\n  return rejectJob(ctx)\n}')
put('src/policy.ts', 'export function rejectJob(ctx: Job) {\n  return "E_PAUSED"\n}')
put('src/else.ts', 'export function rejectJob() { return "WRONG_BINDING" }')
put('tests/catalog.spec.ts', 'it("catalog merge validates state", () => check())')
put('tests/other.spec.ts', 'it("other merge does nothing", () => check())')

test('quoted keys, named functions and relative bindings form distinct hops', () => {
  const args = { pattern: '/catalog/(merge|fetch)' }
  const res = trace(args)
  assert.equal(res.truncated, false)
  assert.deepEqual(res.results[0], {
    path: 'src/routes.ts', line: 2, via: 'anchor', text: 'serve("/catalog/merge", run("catalog.merge"))'
  })
  const text = res.results.map(r => r.text).join('\n')
  assert.match(text, /syncCatalog/)
  assert.match(text, /E_PAUSED/)
  assert.match(text, /catalog merge validates/)
  assert.doesNotMatch(text, /obsolete|WRONG_BINDING|other merge|syncElse/)
  assert.equal(new Set(res.results.map(x => x.path + ':' + x.line)).size, res.results.length)
  assert.doesNotMatch(snippets({ ...args, depth: 1 }), /function syncCatalog/)
  assert.match(snippets({ ...args, depth: 2 }), /function syncCatalog/)
  assert.doesNotMatch(snippets({ ...args, depth: 2 }), /E_PAUSED/)
  assert.doesNotMatch(snippets({ ...args, include_tests: false }), /catalog merge validates/)
  assert.doesNotMatch(snippets({ ...args, globs: ['src/routes.ts'] }), /bind/)
  assert.match(snippets({ ...args, respect_gitignore: false }), /obsolete/)
  assert.equal(trace({ ...args, limit: 1 }).truncated, true)
})

test('dispatch via a quoted table key and a called function includes its policy and tests', () => {
  put('app/route.ts', 'import { load } from "./loader"\nget("/workspace/preview", load("snapshot"))')
  put('app/loader.ts', 'import { check } from "./access"\nexport function load(k: string) {\n  return check(actions[k])\n}')
  put('app/table.ts', 'const actions = {\n  snapshot: { grant: "work.view", execute: renderPage }\n}')
  put('app/access.ts', 'export function check(action) {\n  return deny(403, "DENIED")\n}')
  put('app/tests/check.ts', 'it("blocks workspace preview", () => verify())')
  const text = snippets({ pattern: '/WORKSPACE/preview', ignore_case: true, paths: ['app'] })
  assert.match(text, /work\.view/)
  assert.match(text, /return check/)
  assert.match(text, /deny\(403, "DENIED"\)/)
  assert.match(text, /blocks workspace preview/)
})

test('follows CommonJS, C headers, Python relative imports and references to constants', () => {
  put('js/main.js', 'const worker = require("./jobs")\nstart("trigger", worker)')
  put('js/jobs/index.js', 'module.exports = () => complete("ok")')
  assert.match(snippets({ pattern: 'trigger', paths: ['js'] }), /complete/)
  put('cpp/entry.cpp', '#include "threshold.h"\nint work() { return MAX_RETRIES; }')
  put('cpp/threshold.h', '#define MAX_RETRIES 23')
  assert.match(snippets({ pattern: 'int work', paths: ['cpp'] }), /MAX_RETRIES 23/)
  assert.match(snippets({ pattern: '#define MAX_RETRIES', paths: ['cpp'] }), /int work/)
  put('py/main.py', 'from .lib import crunch\nvalue = crunch("daily")')
  put('py/lib.py', 'def crunch(inp):\n    return 239\n\ndef different(inp):\n    return 198')
  const py = snippets({ pattern: 'daily', paths: ['py'] })
  assert.match(py, /return 239/)
  assert.doesNotMatch(py, /return 198/)
})

test('trace confines imports, terminates on cycles and respects shared serialized budgets', () => {
  put('../outside.js', 'export const leak = "sensitive"')
  symlinkSync('../../outside.js', join(root, 'src/link.js'))
  put('src/edges.js', 'const leak = require("../../outside")\nconst unsafe = require("./link")\ninvoke("trap", leak, unsafe)')
  assert.doesNotMatch(snippets({ pattern: 'trap', paths: ['src'] }), /sensitive/)
  put('loop/a.ts', 'import { second } from "./b"\nfunction first() { return second() }')
  put('loop/b.ts', 'import { first } from "./a"\nfunction second() { return first() }')
  assert.equal(trace({ pattern: 'function first', paths: ['loop'], depth: 4 }).results.length, 2)
  put('huge.ts', 'const anchor = "' + '⚪"'.repeat(5000) + '"')
  const res = trace({ pattern: 'anchor', paths: ['huge.ts'], max_bytes: 256 })
  assert.ok(res.truncated && res.results[0].partial)
  assert.ok(!res.results[0].text.includes('�'))
  const op = { op: 'trace', pattern: '/catalog/merge' }
  const batch = trace({ op: 'batch', max_bytes: 1024, queries: [op, op] })
  assert.equal(batch.results.length, 2)
  assert.ok(batch.truncated)
  for (const item of batch.results) assert.equal(item.results[0].via, 'anchor')
})

test('bad trace arguments are errors and absent anchors return an empty list', () => {
  for (const args of [{}, { pattern: '[' }, { depth: 0 }, { depth: 5 }, { depth: 2.5 },
                      { include_tests: 'no' }, { paths: ['src/link.js'] }, { paths: ['../outside.js'] }]) {
    const query = Object.keys(args).length ? { pattern: 'input', ...args } : args
    assert.notEqual(invoke(query).status, 0)
  }
  assert.deepEqual(trace({ pattern: 'no-such-anchor' }).results, [])
})

test('disabling tests excludes them before reading files or charging scan limits', () => {
  put('tests/large.txt', 'x'.repeat(16*1024*1024+1))
  const result = trace({paths:['tests/large.txt','tests/catalog.spec.ts'],pattern:'catalog',include_tests:false})
  assert.equal(result.files, 0)
  assert.deepEqual(result.results, [])
})
