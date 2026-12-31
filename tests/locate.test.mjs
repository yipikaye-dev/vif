import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { server } from './mcp.mjs'

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vif-locate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'root')
  mkdirSync(root)
  const path = name => join(root, name)
  function put(name, value) {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), value)
  }
  const s = server(t, root)
  const locate = (query, args = {}) => s.query('code_query', { op: 'locate', query, ...args })
  const rejects = async args => {
    const response = await s.call('tools/call', { name: 'code_query', arguments: { op: 'locate', ...args } })
    assert.ok(response.result.isError, JSON.stringify(args))
  }
  return { put, path, locate, rejects }
}

test('resident segments survive repeated queries and refresh on edit, save, rename and deletion', async t => {
  const { put, path, locate } = project(t)
  put('a.py', 'def render():\n    return "first"\n')
  put('b.py', 'render()\n')
  const first = await locate('render')
  assert.equal(first.indexed, 2)
  assert.equal(first.reused, 0)
  const warm = await locate('render')
  assert.deepEqual(warm.results, first.results)
  assert.equal(warm.indexed, 0)
  assert.equal(warm.reused, 2)
  const stamp = statSync(path('a.py'))
  put('a.py', 'def render():\n    return "other"\n')
  utimesSync(path('a.py'), stamp.atime, stamp.mtime)
  const edited = await locate('render')
  assert.equal(edited.indexed, 1)
  assert.equal(edited.reused, 1)
  assert.match(edited.results[0].text, /other/)
  put('new', 'def render():\n    return "third"\n')
  renameSync(path('new'), path('a.py'))
  assert.match((await locate('render')).results[0].text, /third/)
  renameSync(path('a.py'), path('renamed.py'))
  assert.equal((await locate('render')).results[0].path, 'renamed.py')
  unlinkSync(path('renamed.py'))
  assert.deepEqual((await locate('third')).results, [])
})

test('fresh scope, nested ignore and link checks precede every cached lookup', async t => {
  const { put, path, locate, rejects } = project(t)
  put('src/route.js', 'import { coldStore } from "./storage"\nserve("/v2/store", coldStore)\n')
  put('src/storage.js', 'export function coldStore() { return "sensitive" }\n')
  put('tests/store.test.js', 'test("store works", () => coldStore())\n')
  const query = 'How does /v2/store work?'
  const call = async args => JSON.stringify((await locate(query, args)).results)
  assert.match(await call(), /sensitive/)
  assert.doesNotMatch(await call({ paths: ['src/route.js'] }), /sensitive|store works/)
  assert.doesNotMatch(await call({ globs: ['*.js', '!src/storage.js'] }), /sensitive/)
  assert.doesNotMatch(await call({ include_tests: false }), /store works/)
  put('src/.gitignore', '/storage.js\n')
  assert.doesNotMatch(await call(), /sensitive/)
  assert.match(await call({ respect_gitignore: false }), /sensitive/)
  unlinkSync(path('src/.gitignore'))
  renameSync(path('src/storage.js'), path('../outside'))
  symlinkSync('../../outside', path('src/storage.js'))
  assert.doesNotMatch(await call(), /sensitive/)
  await rejects({ query, paths: ['src/storage.js'] })
  unlinkSync(path('src/storage.js'))
  linkSync(path('../outside'), path('src/storage.js'))
  assert.doesNotMatch(await call(), /sensitive/)
  await rejects({ query, paths: ['src/storage.js'] })
  await rejects({ query, paths: ['../outside'] })
})

test('one question retrieves exact route, registration, implementation, policy and matching test', async t => {
  const { put, locate } = project(t)
  const files = {}
  let routes = '', registry = ''
  for (let i = 0; i < 24; ++i) {
    const name = 'kind' + i
    routes += 'post("/' + name + '/retry", dispatch("' + name + '.wake"))\r\n'
    registry += 'register("' + name + '.wake", { handler: "start' + i + '" })\n'
    files['src/jobs/' + name + '.ts'] = 'import { fail } from "../errors/' + name + '"\n' +
      'export function start' + i + '(ctx) {\n  return fail(ctx)\n}\n'
    files['src/errors/' + name + '.ts'] = 'export function fail(ctx) { return "E_' + name + '_BLOCKED" }'
    files['tests/' + name + '.spec.ts'] = 'it("rejects blocked ' + name + ' retry", () => check())\n'
  }
  files['src/routes.ts'] = routes
  files['src/bindings.ts'] = registry
  for (const [path, body] of Object.entries(files)) put(path, body)
  const query = 'Trace POST /kind17/retry. Find the handler and blocked error code and its test.'
  const response = await locate(query)
  assert.equal(response.results[0].via, 'route')
  const text = response.results.map(r => r.text).join('\n')
  assert.match(text, /kind17\.wake/)
  assert.match(text, /function start17/)
  assert.match(text, /E_kind17_BLOCKED/)
  assert.match(text, /rejects blocked kind17 retry/)
  assert.doesNotMatch(text, /function start1\(/)
  for (const row of response.results) {
    const lines = files[row.path].split(/(?<=\n)/)
    assert.equal(row.text, lines.slice(row.start - 1, row.end).join(''))
  }
  const limited = await locate(query, { limit: 1 })
  assert.equal(limited.results.length, 1)
  assert.equal(limited.omitted, response.results.length + response.omitted - 1)
  assert.equal(limited.truncated, true)
})

test('inline require keeps the route and resolves its module property', async t => {
  const { put, locate } = project(t)
  put('src/api.js', "router.post('/orders', require('./handlers').create)\n")
  put('src/handlers.js', 'exports.create = () => storeOrder()\n')
  put('src/other.js', 'function create() { return unrelated() }\n')
  const { results } = await locate('Trace POST /orders')
  assert.equal(results[0].via, 'route')
  assert.equal(results[0].text, "router.post('/orders', require('./handlers').create)\n")
  assert.ok(results.some(r => r.via === 'import' && r.path === 'src/handlers.js'))
  assert.ok(!results.some(r => r.path === 'src/other.js'))
})

test('route queries keep lexical helper tests below direct dependencies without expanding them', async t => {
  const { put, locate } = project(t)
  put('src/api.ts', 'import { deliver } from "./worker"\npost("/v2/messages/send", deliver)\n')
  put('src/worker.ts', 'export function deliver() { return 403 }\n')
  put('src/client.ts', 'export function simulate() { return "unrelated detail" }\n')
  put('tests/policy.test.ts', 'import { simulate } from "../src/client"\n' +
    'it("rejects an expired entitlement", () => expect(simulate()).toBe(403))\n' +
    'it("checks ordinary messages", () => expect(simulate()).toBe(200))\n')
  const query = 'Trace /v2/messages/send for an expired entitlement'
  const res = await locate(query)
  assert.deepEqual(res.results.slice(0, 2).map(r => r.path), ['src/api.ts', 'src/worker.ts'])
  assert.ok(res.results.some(r => r.via === 'test' && r.start === 2 && r.text.includes('expired entitlement')))
  assert.ok(!res.results.some(r => r.path === 'src/client.ts'))
  const excluded = await locate(query, { include_tests: false })
  assert.ok(!excluded.results.some(r => r.path.startsWith('tests/')))
  const limited = await locate(query, { limit: 2 })
  assert.deepEqual(limited.results, res.results.slice(0, 2))
  assert.equal(limited.omitted, res.results.length + res.omitted - 2)
  assert.ok(limited.truncated)
  const tiny = await locate(query, { max_bytes: 256 })
  assert.equal(tiny.results[0].via, 'route')
  assert.ok(tiny.omitted && tiny.truncated)
})

test('named import aliases resolve their exported name only in the selected module', async t => {
  const { put, locate } = project(t)
  put('api.ts', "import { stop, run as handler } from './worker'\nrouter.post('/orders', handler)\n")
  put('worker.ts', 'export function stop() {}\nexport function run() { return perform() }\n')
  put('wrong.ts', 'export function handler() {}\nexport function run() {}\n')
  const { results } = await locate('/orders')
  assert.ok(results.some(r => r.via === 'import' && r.path === 'worker.ts' && r.start === 2))
  assert.ok(!results.some(r => r.path === 'wrong.ts'))
  const scoped = await locate('/orders', { globs: ['!worker.ts'] })
  assert.deepEqual(scoped.results.map(r => r.path), ['api.ts'])
})

test('multiple identifiers never add up to an exact route match', async t => {
  const { put, locate } = project(t)
  put('api.ts', "post('/run', submitOrder)\n")
  put('noise.ts', 'const PrepFoo = 0, PrepBar = 1, PrepBaz = 2, PrepQux = 3\n')
  put('real.ts', 'function submitOrder() { return queue() }\n')
  const { results } = await locate('Trace /run with PrepFoo PrepBar PrepBaz PrepQux')
  assert.equal(results[0].path, 'api.ts')
  assert.equal(results[0].via, 'route')
  assert.ok(!results.some(r => r.path === 'noise.ts'))
})

test('a symbol or tokenized question finds the definition and its references', async t => {
  const { put, locate } = project(t)
  put('lib.js', 'export function normalizeOrderQuantity(v) {\n  return v * 2\n}\n')
  put('caller.js', 'const result = normalizeOrderQuantity(4)')
  put('random.txt', 'order content\n'.repeat(50))
  const res = await locate('normalizeOrderQuantity')
  assert.equal(res.results[0].path, 'lib.js')
  assert.equal(res.results[0].via, 'definition')
  assert.ok(res.results.some(row => row.path === 'caller.js'))
  const natural = await locate('Where do we normalize the order quantity?')
  assert.equal(natural.results[0].path, 'lib.js')
  assert.deepEqual((await locate('nothingMatchableHereZZ')).results, [])
})

test('CMake defaults outrank build overrides, conditional uses and unrelated value symbols', async t => {
  const { put, locate } = project(t)
  const option = 'option(ENABLE_CODEC "Compile the optional image codec" OFF)\n'
  put('CMakeLists.txt', '# option(ENABLE_CODEC "old default" ON)\n' + option +
    'if(ENABLE_CODEC)\n  target_compile_definitions(app PRIVATE ENABLE_CODEC=1)\nendif()\n')
  put('src/format.cpp', 'static string lowercase(View text) {\n  string value(text);\n  return value;\n}\n')
  put('packaging/build.sh', 'cmake -DENABLE_CODEC=ON .\n')
  put('tools/fixture.js', 'const ENABLE_CODEC = "CMakeLists.txt default value"\n')
  for (const query of ['ENABLE_CODEC','In CMakeLists.txt what is the default value of ENABLE_CODEC?']) {
    const {results} = await locate(query,{limit:1,max_bytes:256})
    assert.deepEqual(results,[{path:'CMakeLists.txt',start:2,end:2,via:'definition',text:option}])
  }
  const scoped = await locate('ENABLE_CODEC',{paths:['tools'],limit:1})
  assert.equal(scoped.results[0].path,'tools/fixture.js')
})

test('CMake option definitions match only the named variable and retain multiline defaults', async t => {
  const { put, locate } = project(t)
  const option = '  OpTiOn (\n    "WITH_DRIVER"\n    "Use hardware driver"\n    ON\n  )\n'
  put('cmake/features.cmake','option(WITH_DRIVER_TESTS "WITH_DRIVER" OFF)\n' + option + 'if(WITH_DRIVER)\nendif()\n')
  put('notes.txt','option(WITH_DRIVER "default" OFF)\n')
  const hit = await locate('What is the default value of WITH_DRIVER?',{limit:1})
  assert.deepEqual(hit.results,[{path:'cmake/features.cmake',start:2,end:6,via:'definition',text:option}])
})

test('locate preserves partial UTF-8 source and accounts for omitted candidates', async t => {
  const { put, locate, rejects } = project(t)
  put('long.ts', 'function massive() { return "' + '☁\\"'.repeat(10000) + '" }\nmassive()\n')
  const tiny = await locate('massive', { max_bytes: 256 })
  assert.equal(tiny.truncated, true)
  assert.ok(tiny.results[0].partial)
  assert.ok(!tiny.results[0].text.includes('�'))
  assert.equal(tiny.omitted, 1)
  for (const args of [{}, { query: '' }, { query: 7 }, { query: 'q', depth: 0 }, { query: 'q', depth: 5 },
                      { query: 'q', include_tests: 1 }, { query: 'q', limit: 0 }]) await rejects(args)
})

test('versioned configuration questions prefer implementation evidence under a tight budget', async t => {
  const { put, locate } = project(t)
  put('README.md', 'HTTP(S) deployments support HTTP/2 multiplexing. See installHelper().\n')
  put('docs/queries.md', 'Where is HTTP/2 multiplexing configured? Read the manual.\n')
  put('packaging/linux.Dockerfile', '# HTTP(S) dependencies with HTTP/2 multiplexing\n')
  put('web/web.cpp', 'void init() {\n' + '  unrelatedSetup();\n'.repeat(16) +
    '  if (flags & CURL_VERSION_HTTP2)\n    set(CURLMOPT_PIPELINING, CURLPIPE_MULTIPLEX);\n}\n' +
    'if (multiplex) {\n  set(CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_2TLS);\n}\n')
  put('src/unrelated.cpp', 'void installHelper() { return; }\n')
  const result = await locate('Where is HTTP/2 multiplexing configured?', { max_bytes: 1600 })
  const hits = result.results.slice(0, 2)
  assert.ok(hits.every(r => r.path === 'web/web.cpp'))
  assert.ok(hits.some(r => r.text.includes('CURLPIPE_MULTIPLEX')))
  assert.ok(hits.some(r => r.text.includes('CURL_HTTP_VERSION_2TLS')))
  assert.equal((await locate('README HTTP/2 multiplexing')).results[0].path, 'README.md')
  assert.equal((await locate('multiplexing', { paths: ['docs'] })).results[0].path, 'docs/queries.md')
})

test('prose never supplies graph edges, including when it is the only match', async t => {
  const { put, locate } = project(t)
  for (const name of ['docs/guide.md', 'manual.txt', 'intro.rst', 'LICENSE', 'NOTICE']) {
    put(name, 'QuasarPhrase asks about hiddenHelper()\n')
  }
  put('worker.ts', 'export function hiddenHelper() { return "irrelevant" }\n')
  const result = await locate('QuasarPhrase')
  assert.equal(result.results.length, 5)
  assert.ok(result.results.every(r => r.via === 'terms' && r.path !== 'worker.ts'))
})

test('compound version and verb matching also work beyond HTTP and curl', async t => {
  const { put, locate } = project(t)
  put('src/protocol.c', 'configure(WIRE_VERSION_7, STREAM_COMPRESS);\n')
  put('src/decoy.c', 'int wire = 7;\n')
  assert.equal((await locate('WIRE/7 compressing')).results[0].path, 'src/protocol.c')
})

test('default locate skips lockfiles and bulky data but still indexes small configuration files', async t => {
  const { put, locate } = project(t)
  const locks = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock',
    'composer.lock', 'poetry.lock']
  const formats = ['json', 'csv', 'tsv', 'xml', 'svg', 'map', 'min.js', 'min.css']
  for (const lock of locks) put('vendor/' + lock, 'generatedMarker\n')
  const large = 'generatedMarker\n' + ' '.repeat(256 * 1024)
  for (const ext of formats) put('output/assets.' + ext, large)
  put('settings.json', '{"smallSetting":true}\n')
  put('src/index.js', 'export function generatedMarker() {}\n')
  const cold = await locate('generatedMarker')
  assert.equal(cold.skipped, locks.length + formats.length)
  assert.equal(cold.truncated, false)
  assert.equal(cold.indexed, 2)
  assert.deepEqual(cold.results.map(r => r.path), ['src/index.js'])
  const warm = await locate('smallSetting')
  assert.equal(warm.skipped, cold.skipped)
  assert.equal(warm.reused, 2)
  assert.equal(warm.results[0].path, 'settings.json')
})

test('targeted paths and globs opt in to generated files only for the requested scope', async t => {
  const { put, locate } = project(t)
  put('vendor/yarn.lock', 'registryMarker\n')
  put('data/dump.json', '{"registryMarker":1}\n' + ' '.repeat(256 * 1024))
  const names = ['data/dump.json', 'vendor/yarn.lock']
  for (const args of [{ paths: names }, { globs: ['data/*.json', '*.lock'] }]) {
    const response = await locate('registryMarker', args)
    assert.deepEqual(response.results.map(r => r.path).sort(), names)
    assert.equal(response.skipped ?? 0, 0)
  }
  const mixed = await locate('registryMarker', { paths: ['.', 'vendor/yarn.lock'] })
  assert.deepEqual(mixed.results.map(r => r.path), ['vendor/yarn.lock'])
  assert.equal(mixed.skipped, 1)
  for (const args of [{}, { paths: ['vendor', 'data'] }, { globs: ['!unrelated.js'] }]) {
    const fresh = await locate('registryMarker', args)
    assert.deepEqual(fresh.results, [])
    assert.equal(fresh.reused, 0)
    assert.equal(fresh.skipped, 2)
    assert.equal(fresh.truncated, false)
  }
})

test('locate preserves source and test evidence when earlier documents exhaust the index budget', async t => {
  const { put, locate } = project(t)
  // Empty lines consume line-table space without generating postings. Just
  // under 4 MiB of documents exceeds the 128 MiB index accounting limit.
  const padding = '\n'.repeat(124 * 1024)
  const docs = 32
  for (let i = 0; i < docs; ++i) put('archive/notes-' + i + '.txt', padding)
  put('src/beacon.js', 'export function releaseBeacon() { return true }\n' + padding)
  put('tests/beacon.test.js', 'test("beacon", () => releaseBeacon())\n' + padding)
  const response = await locate('releaseBeacon')
  assert.ok(response.skipped > 0)
  assert.equal(response.truncated, true)
  assert.equal(response.indexed + response.skipped, docs + 2)
  assert.deepEqual(response.results.map(r => r.path).sort(), ['src/beacon.js', 'tests/beacon.test.js'])
})
