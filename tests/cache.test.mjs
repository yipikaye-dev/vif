import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {gzipSync} from 'node:zlib'
import {server} from './mcp.mjs'

const html = '<main><p id="intro">Introduction</p><p id="api">API reference 🌐</p></main>'
const modified = 'Wed, 21 Oct 2015 07:28:00 GMT'
const etag = '"v1"'

// Each route has a sequence of replies. Record network requests separately
// from MCP calls so a conditional GET cannot pass for an in-memory hit.
async function fixture(t, routes) {
  const dir = mkdtempSync(join(tmpdir(), 'vif-cache-'))
  const log = join(dir, 'usage.jsonl')
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const seen = {}, methods = {}
  const http = createServer((req, res) => {
    (methods[req.url] ??= []).push(req.method)
    const requests = seen[req.url] ??= []
    const replies = routes[req.url]
    const {status = 200, body = html, ...headers} = replies[Math.min(requests.length, replies.length-1)]
    if (headers.Date === null) { res.sendDate = false; delete headers.Date }
    requests.push([req.headers['if-none-match'], req.headers['if-modified-since']])
    res.writeHead(status, {'Content-Type':'text/html', ...headers})
    res.end(status === 304 ? undefined : body)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const port = http.address().port
  const s = server(t, dir, port, {VIF_LOG:log})
  async function ask(path, options = {}) {
    const urls = ['http://127.0.0.1:' + port + path]
    const {results:[item]} = await s.query('web_query', {urls, ...options})
    assert.equal(item.error, undefined, path)
    return item
  }
  const usage = () => readFileSync(log, 'utf8').trim().split('\n').map(line => {
    const {cache_hit, input_bytes} = JSON.parse(line)
    return [cache_hit, input_bytes]
  })
  return {ask, seen, usage, methods}
}

test('Last-Modified validates the original body for a new projection, with ETag preferred', async t => {
  const {ask, seen, usage} = await fixture(t, {
    '/date': [{'Last-Modified':modified}, {status:304}],
    '/both': [{'Last-Modified':modified, ETag:etag, 'Cache-Control':'max-age=0'}, {status:304}]
  })
  for (const path of ['/date','/both']) {
    assert.match((await ask(path, {selector:'#intro'})).data, /Introduction/)
    const again = await ask(path, {selector:'#api'})
    assert.equal(again.cache, 'hit')
    assert.match(again.data, /API reference/)
    assert.doesNotMatch(again.data, /Introduction/)
  }
  assert.deepEqual(seen['/date'][1], [undefined, modified])
  assert.deepEqual(seen['/both'][1], [etag, undefined])
  const pair = [[false, Buffer.byteLength(html)], [true, 0]]
  assert.deepEqual(usage(), [...pair, ...pair])
})

test('HTML freshness uses 10% of the time since modification, capped at 60 seconds', async t => {
  const now = Date.now()
  const doc = {Date:new Date(now).toUTCString(), 'Last-Modified':modified, ETag:'"opaque-gzip"', Vary:'Accept-Encoding'}
  const recent = new Date(now - 200_000).toUTCString()
  const stale = extra => [{...doc,...extra},{status:304}]
  const {ask, seen, usage} = await fixture(t, {
    '/stable': [{...doc, Age:'8'}],
    '/near-cap': [{...doc, Age:'59'}],
    '/near-fraction': [{...doc, 'Last-Modified':recent, Age:'19'}],
    '/fraction': stale({'Last-Modified':recent, Age:'20'}),
    '/expires': stale({Expires:modified}),
    '/invalid': stale({Expires:'not-a-date'}),
    '/aged': stale({Age:'60'}),
    '/explicit': stale({'Cache-Control':'must-revalidate'}),
    '/recent': stale({'Last-Modified':doc.Date})
  })
  for (const path of ['/stable','/near-cap','/near-fraction']) {
    await ask(path, {query:'Introduction'})
    const second = await ask(path, {selector:'#api'})
    assert.equal(second.cache, 'hit', path)
    assert.match(second.data, /API reference/)
    assert.equal(seen[path].length, 1, path)
    assert.deepEqual(usage().at(-1), [true, 0])
  }
  for (const path of ['/fraction','/expires','/invalid','/aged','/explicit','/recent']) {
    await ask(path)
    assert.equal((await ask(path)).cache, 'hit', path)
    assert.deepEqual(seen[path][1], [doc.ETag, undefined], path)
  }
})

test('gzip HTML with a compression-specific ETag revalidates without downloading the body again', async t => {
  // Apache can reply 200 even when the compressed entity tag is unchanged.
  const body = gzipSync(html)
  const doc = {body, 'Content-Encoding':'gzip', 'Content-Length':body.length,
    Vary:'Accept-Encoding', ETag:'"v1-gzip"', 'Last-Modified':modified}
  const stale = {...doc, Age:'60'}
  const fallback = head => [stale, head, {body:'New version'}]
  const {ask, seen, methods, usage} = await fixture(t, {
    '/unchanged': [stale,doc],
    '/validated': [stale, {status:304, ETag:doc.ETag}],
    '/conflict': fallback({status:304, ETag:'"different"'}),
    '/changed': fallback({...doc, ETag:'"v2-gzip"'}),
    '/time': fallback({...doc, 'Last-Modified':'Thu, 22 Oct 2015 07:28:00 GMT'}),
    '/length': fallback({...doc, 'Content-Length':body.length+1}),
    '/unsupported': fallback({status:405})
  })
  await ask('/unchanged', {query:'Introduction'})
  const second = await ask('/unchanged', {selector:'#api'})
  assert.equal(second.cache, 'hit')
  assert.equal(second.status, 200)
  assert.match(second.data, /API reference/)
  assert.equal((await ask('/unchanged')).cache, 'hit')
  assert.deepEqual(methods['/unchanged'], ['GET','HEAD'])
  assert.deepEqual(seen['/unchanged'][1], [doc.ETag, undefined])
  assert.deepEqual(usage(), [[false,Buffer.byteLength(html)],[true,0],[true,0]])
  await ask('/validated')
  assert.equal((await ask('/validated')).status, 304)
  assert.deepEqual(methods['/validated'], ['GET','HEAD'])
  assert.deepEqual(usage().at(-1), [true,0])
  for (const path of ['/conflict','/changed','/time','/length','/unsupported']) {
    await ask(path)
    const refreshed = await ask(path)
    assert.equal(refreshed.cache, 'miss')
    assert.equal(refreshed.data, 'New version')
    assert.deepEqual(methods[path], ['GET','HEAD','GET'])
    assert.deepEqual(seen[path][2], [undefined, undefined])
  }
})

test('Expires sets freshness unless max-age or a cache restriction takes precedence', async t => {
  const now = Date.now()
  const future = {Date:new Date(now).toUTCString(), Expires:new Date(now + 120_000).toUTCString()}
  const {ask, seen} = await fixture(t, {
    '/expires': [future],
    '/undated': [{Date:null, Expires:future.Expires}],
    '/public': [{...future, 'Cache-Control':'public'}],
    '/max-age': [{Expires:modified, 'Cache-Control':'max-age=120'}],
    '/aged': [{...future, Age:'120'}],
    '/duplicate': [{...future, Expires:[future.Expires,future.Expires]}],
    '/zero': [{...future, 'Cache-Control':'max-age=0'}],
    '/nocache': [{...future, 'Cache-Control':'no-cache'}],
    '/private': [{...future, 'Cache-Control':'private'}],
    '/nostore': [{...future, 'Cache-Control':'no-store'}]
  })
  for (const path of ['/expires','/undated','/public','/max-age']) {
    await ask(path)
    assert.equal((await ask(path)).cache, 'hit', path)
    assert.equal(seen[path].length, 1, path)
  }
  for (const path of ['/aged','/duplicate','/zero','/nocache','/private','/nostore']) {
    await ask(path)
    assert.equal((await ask(path)).cache, 'miss', path)
    assert.equal(seen[path].length, 2, path)
  }
})

test('fresh max-age without a validator reprojects the cached HTML without contacting the server', async t => {
  const {ask, seen, usage} = await fixture(t, {
    '/docs': [{'Cache-Control':'public, MaX-aGe=120, must-revalidate'}]
  })
  assert.match((await ask('/docs', {selector:'#intro'})).data, /Introduction/)
  const second = await ask('/docs', {selector:'#api'})
  assert.equal(second.cache, 'hit')
  assert.match(second.data, /API reference/)
  assert.doesNotMatch(second.data, /Introduction/)
  assert.equal(seen['/docs'].length, 1)
  assert.deepEqual(usage(), [[false, Buffer.byteLength(html)], [true, 0]])
})

test('cache restrictions prevent storage or require revalidation even with a positive max-age', async t => {
  const fresh = {ETag:etag, 'Cache-Control':'max-age=120'}
  const validate = headers => [{...fresh, ...headers}, {status:304}]
  const {ask, seen} = await fixture(t, {
    '/store': [{...fresh, 'Cache-Control':'max-age=120, no-store'}],
    '/private': [{...fresh, 'Cache-Control':'private, max-age=120'}],
    '/vary': [{...fresh, Vary:'*'}],
    '/nocache': validate({'Cache-Control':'max-age=120, no-cache'}),
    '/zero': validate({'Cache-Control':'max-age=0'}),
    '/stale': validate({'Cache-Control':'max-age=120, must-revalidate', Age:'180'}),
    '/old': validate({Date:modified}),
    '/cap': validate({'Cache-Control':'max-age=7200', Age:'301'}),
    '/conflict': validate({'Cache-Control':['max-age=120','max-age=0']}),
    '/quoted': validate({'Cache-Control':'extension="a,max-age=600,b"'})
  })
  for (const path of ['/store','/private','/vary']) {
    await ask(path)
    assert.equal((await ask(path)).cache, 'miss', path)
    assert.deepEqual(seen[path][1], [undefined, undefined], path)
  }
  for (const path of ['/nocache','/zero','/stale','/old','/cap','/conflict','/quoted']) {
    await ask(path)
    assert.equal((await ask(path)).cache, 'hit', path)
    assert.deepEqual(seen[path][1], [etag, undefined], path)
  }
})

test('an expired max-age entry without validators fetches a new body', async t => {
  const {ask, seen} = await fixture(t, {
    '/short': [{'Cache-Control':'max-age=1, must-revalidate'}, {body:'Changed'}],
    '/always': [{'Cache-Control':'no-cache, max-age=90'}, {body:'Updated'}]
  })
  await ask('/short')
  await ask('/always')
  assert.equal((await ask('/always')).data, 'Updated')
  await new Promise(resolve => setTimeout(resolve, 1050))
  const item = await ask('/short')
  assert.equal(item.cache, 'miss')
  assert.equal(item.data, 'Changed')
  assert.deepEqual(seen['/short'][1], [undefined, undefined])
})

test('304 headers can refresh or evict a cached entry and a new 200 replaces the old body', async t => {
  const {ask, seen} = await fixture(t, {
    '/refresh': [{ETag:etag}, {status:304, 'Cache-Control':'max-age=120'}],
    '/renew': [{ETag:etag, Expires:modified}, {status:304, Expires:new Date(Date.now() + 120_000).toUTCString()}],
    '/evict': [{ETag:etag}, {status:304, 'Cache-Control':'no-store'}, {body:'Updated'}],
    '/replace': [{ETag:etag}, {body:'Updated', 'Cache-Control':'max-age=120'}]
  })
  for (const path of ['/refresh','/renew','/evict','/replace']) {
    await ask(path)
    const second = await ask(path)
    assert.equal(second.cache, path === '/replace' ? 'miss' : 'hit', path)
    assert.deepEqual(seen[path][1], [etag, undefined], path)
    const third = await ask(path)
    assert.equal(third.cache, path === '/evict' ? 'miss' : 'hit', path)
    assert.match(third.data, path === '/refresh' || path === '/renew' ? /Introduction/ : /Updated/)
    assert.equal(seen[path].length, path === '/evict' ? 3 : 2, path)
  }
  assert.deepEqual(seen['/evict'][2], [undefined, undefined])
})
