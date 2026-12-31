// Answers remain in the driver. Only the source files go into the agent's workspace.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'

const docs = {
  'guide.html': '<!doctype html><html><body><nav>' +
    Array.from({ length: 200 }, (_, i) => `<a href="/archive/${i}">Legacy policy for v${i}</a>`).join('') +
    '</nav><main><h1>Export API</h1><section id="retry"><h2>Retry rules</h2>' +
    '<p>Use header X-Export-Nonce. Retry at most 6 times. Cap the wait at 240 seconds.</p>' +
    '</section></main><footer>Deprecated clients used X-Legacy-Key with a 60 second cap.</footer></body></html>',
  'releases.json': JSON.stringify({
    releases: {
      archived: Array.from({ length: 250 }, (_, i) => ({ version: `2.1.${i}`, pageLimit: 100 })),
      stable: { version: '5.8.3', pageLimit: 275 },
      next: { version: '6.0.0', pageLimit: 500 }
    }
  })
}

export async function fixtureServer() {
  let state
  const server = createServer((request, reply) => {
    const current = state
    const name = request.url.slice(1)
    if (!current || !Object.hasOwn(current.pages, name) || request.method !== 'GET') {
      reply.writeHead(404).end()
      return
    }
    const respond = () => {
      reply.once('finish', () => {
        current.fetched.add(name)
        current.responses++
      })
      reply.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html' : 'application/json' })
      reply.end(current.pages[name])
    }
    if (current.delay) setTimeout(respond, current.delay)
    else respond()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    select(task) {
      state = { pages: task.pages ?? (task.fixturePort ? task.files : {}), delay: task.delay ?? 0,
        fetched: new Set(), responses: 0 }
    },
    coverage() {
      return { fetched: state.fetched.size, required: Object.keys(state.pages).length,
        responses: state.responses, latency_ms: state.delay }
    },
    close: () => server.close()
  }
}

function code() {
  const files = {
    '.gitignore': 'generated/\n',
    'generated/v2.ts': 'get("/v3/exports/:id", "download") // obsolete\n',
    'src/routes.ts': 'import { load } from "./dispatch"\n' +
      ['catalog', 'devices', 'invoices', 'exports', 'mail'].map((route, i) =>
        `get("/v3/${route}/:id", load("${['browse', 'pair', 'bill', 'relay', 'queue'][i]}"))`).join('\n'),
    'src/dispatch.ts': `import { guard } from "./policy"
import { jobs } from "./jobs"
export function load(name: string) {
  return (ctx: Context) => guard(ctx, jobs[name].scope, jobs[name].execute)
}`,
    'src/jobs.ts': `import { emit, enqueue, show, invoice, connect } from "./actions"
export const jobs = {
  queue: { scope: "mail.send", execute: enqueue },
  browse: { scope: "catalog.read", execute: show },
  relay: { scope: "reports.deliver", execute: emit },
  bill: { scope: "billing.read", execute: invoice },
  pair: { scope: "device.pair", execute: connect }
}`,
    'src/policy.ts': `export function guard(ctx: Context, scope: string, fn: Action) {
  if (!ctx.user) return fail(401, "E_SESSION")
  if (!ctx.user.scopes.includes(scope)) {
    return fail(403, "E_CAPABILITY")
  }
  return fn(ctx)
}`,
    'tests/access.test.ts': `it("rejects signed-out visitors", () => expect(getExport(null)).toHaveStatus(401))
it("blocks exports without grant", () => expect(getExport(viewer)).toHaveStatus(403))
it("allows authorized exports", () => expect(getExport(publisher)).toHaveStatus(200))`
  }
  return {
    files, tool: 'code_query',
    question: 'Trace GET /v3/exports/:id through src/ and tests/. For a signed-in user lacking the required scope, report the handler function (execute), required scope, HTTP status, error code and exact test title. Return JSON with keys handler, scope, status (number), code, test.',
    expected: { handler: 'emit', scope: 'reports.deliver', status: 403, code: 'E_CAPABILITY', test: 'blocks exports without grant' }
  }
}

function logs() {
  const files = {}, counts = new Map()
  const routes = ['auth', 'invoice', 'sync', 'report', 'export', 'catalog', 'search', 'mail', 'profile']
  let state = 921173
  const random = n => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * n)
  }
  for (let i = 1; i <= 3; i++) {
    const lines = []
    for (let j = 0; j < 4000; j++) {
      const region = ['eu', 'ap', 'us'][random(3)]
      const status = [200, 204, 200, 400, 404, 502, 500, 503][random(8)]
      const route = '/v2/' + routes[random(routes.length)]
      lines.push(`req=${i}-${j} region=${region} status=${status} path=${route} ms=${random(500)}`)
      if (region === 'eu' && status >= 500) counts.set(route, (counts.get(route) ?? 0) + 1)
    }
    files[`logs/${i}.log`] = lines.join('\n') + '\n'
  }
  const top = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 3)
  return {
    files, tool: 'code_query', expected: { top },
    question: 'Across logs/1.log, logs/2.log and logs/3.log, rank the three most frequent paths for region=eu and HTTP status 500 through 599. Sort by descending count then path ascending. Return JSON {"top":[["/path",count],...]} with numeric counts.'
  }
}

function web(base) {
  return {
    files: docs, tool: 'web_query', fixturePort: new URL(base).port,
    question: `Read ${base}/guide.html (#retry) and ${base}/releases.json (releases.stable). Extract retry header, maximum delay in seconds, stable version, and page limit. Return JSON with keys header, maxSeconds (number), version, pageLimit (number). For shell access use the byte-identical local copies guide.html and releases.json because shell networking is disabled.`,
    expected: { header: 'X-Export-Nonce', maxSeconds: 240, version: '5.8.3', pageLimit: 275 }
  }
}

function repo() {
  const files = {
    '.gitignore': 'generated/\n',
    'generated/routes.ts': 'post("/v1/payouts/replay", authorize("payouts.write"), enqueue("payouts.archive")) // old snapshot\n'
  }
  const features = ['orders', 'invoices', 'accounts', 'transfers', 'receipts', 'disputes', 'reminders',
    'refunds', 'credits', 'subscriptions', 'payouts', 'settlements', 'events', 'reports', 'balances', 'webhooks']
  const topics = ['resubmit', 'redeliver', 'recover', 'restore']
  const routes = [], queues = []
  for (const [i, feature] of features.entries()) {
    const topic = feature + '.' + topics[i % topics.length]
    const worker = 'retry' + feature[0].toUpperCase() + feature.slice(1)
    const scope = feature + (i % 3 === 1 ? '.admin' : '.write')
    const status = i % 2 ? 409 : 422
    const code = 'E_' + feature.toUpperCase() + '_LOCKED'
    routes.push(`post("/v1/${feature}/replay", authorize("${scope}"), enqueue("${topic}"))`)
    queues.push(`register("${topic}", { handler: "${worker}", retries: ${2 + (i % 7)} })`)
    files[`src/workers/${feature}.ts`] = `import { lockError } from "../errors/${feature}"
export async function ${worker}(ctx: Job) {
  const record = await ctx.lookup("${feature}")
  if (!record) return fail(404, "E_MISSING")
  if (record.locked) return lockError()
  return ctx.deliver(record)
}
`
    files[`src/errors/${feature}.ts`] = `export function lockError() {
  return fail(${status}, "${code}")
}
`
    files[`src/legacy/${feature}.ts`] = `post("/v0/${feature}/replay", authorize("${feature}.write"), enqueue("${feature}.archive"))
`
    files[`tests/${feature}.test.ts`] = `it("rejects unauthenticated ${feature} replays", () => expect(replay(guest)).toHaveStatus(401))
it("stops ${feature} replay on a locked record", () => expect(replay(locked)).toHaveStatus(${status}))
it("replays available ${feature}", () => expect(replay(open)).toHaveStatus(202))
`
  }
  files['src/routes.ts'] = routes.join('\n') + '\n'
  files['src/queues.ts'] = queues.join('\n') + '\n'
  return {
    files, tool: 'code_query',
    question: 'Trace POST /v1/payouts/replay in src/ and tests/. Report the required authorization scope, enqueued topic, registered handler and retry count. For an authorized request with an existing locked record, give the failure HTTP status, error code and exact test title. Return JSON with keys scope, topic, handler, retries (number), status (number), code, test.',
    expected: { scope: 'payouts.admin', topic: 'payouts.recover', handler: 'retryPayouts', retries: 5,
      status: 422, code: 'E_PAYOUTS_LOCKED', test: 'stops payouts replay on a locked record' }
  }
}

function incidents() {
  const files = {}, counts = new Map()
  const teams = ['api', 'payments', 'notify', 'search', 'fraud', 'billing', 'identity', 'shipping']
  const reasons = ['timeout', 'unavailable', 'rate_limit', 'connection_reset']
  let seed = 84621
  const draw = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  for (let shard = 1; shard <= 4; shard++) {
    const lines = []
    for (let i = 0; i < 16000; i++) {
      const env = draw(4) === 0 ? 'test' : 'prod'
      const region = ['eu', 'us', 'ap'][draw(3)]
      const event = ['done', 'done', 'done', 'retry', 'failed'][draw(5)]
      const group = teams[draw(teams.length)] + '/' + reasons[draw(reasons.length)]
      const stamp = new Date(1773532800000 + i * 1000).toISOString()
      lines.push(`${stamp} trace=${shard}-${i} env=${env} region=${region} event=${event} group=${event === 'done' ? '-' : group} latency_ms=${draw(6000)}`)
      if (env === 'prod' && region === 'us' && event === 'failed') counts.set(group, (counts.get(group) ?? 0) + 1)
    }
    files[`logs/worker-${shard}.log`] = lines.join('\n') + '\n'
  }
  const top = [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).slice(0, 5)
  return {
    files, tool: 'code_query', expected: { top },
    question: 'Triage the four worker logs in logs/. For env=prod region=us event=failed only, rank the five most frequent group values (service/reason) by count descending, breaking ties by group ascending in ASCII order. Count each record once. Return JSON {"top":[["service/reason",count],...]} using numeric counts.'
  }
}

function manual(base) {
  const sections = ['accounts', 'balances', 'invoices', 'orders', 'refunds', 'exports', 'disputes', 'payouts']
  const links = [], chapters = []
  for (let revision = 1; revision <= 24; revision++) {
    chapters.push(`<h2>Revision ${revision}</h2>`)
    for (const name of sections) {
      const id = name + '-' + revision
      links.push(`<a href="#${id}">${name} (${revision})</a>`)
      chapters.push(`<section id="${id}"><h3>${name} delivery</h3>
<p>For revision ${revision}, route all ${name} notifications to /v${revision}/${name}/events. For pagination, return the cursor verbatim. The server applies limits before pagination and returns a link to the next page when applicable.</p>
<p>For duplicate ${name} events use the X-${name}-${revision} header and expire keys after ${revision * 30} seconds. Preserve the subscription scope and acknowledge deliveries within fifteen seconds to avoid retries.</p>
</section>`)
    }
  }
  const body = `<!doctype html><html><body><nav>${links.join('\n')}</nav>
<main><h1>Webhook operations manual</h1>
<h2>Legacy settlement recovery</h2>
<p>Legacy settlement retries used X-Settlement-Id with a 30 second backoff.</p>
${chapters.join('\n')}
<section id="regional-recovery"><h2>Settlement recovery</h2>
<h3>Production</h3>
<p>EU settlement replays require X-Replay-Key with a minimum backoff of 75 seconds and a deadline of 18 hours.</p>
<p>US settlement replays require X-Request-Key with a minimum backoff of 45 seconds and a deadline of 12 hours.</p>
<p>After the EU deadline, send settlement failures to /ops/settlement/reconcile with reason WINDOW_CLOSED.</p>
<h3>Sandbox</h3>
<p>EU settlement replays require X-Test-Key with a minimum backoff of 5 seconds and a deadline of 2 hours.</p>
</section></main><footer>Archived settlement clients use X-Settlement-Id.</footer></body></html>`
  return {
    files: { 'manual.html': body }, tool: 'web_query', fixturePort: new URL(base).port,
    question: `Read ${base}/manual.html. Find the production EU settlement replay policy. Report the header, minimum backoff in seconds, deadline in hours, and the escalation path and reason after the deadline. Ignore legacy and sandbox rules. Return JSON with keys header, backoff (number), hours (number), path, reason. For shell access use the byte-identical local copy manual.html because shell networking is disabled.`,
    expected: { header: 'X-Replay-Key', backoff: 75, hours: 18, path: '/ops/settlement/reconcile', reason: 'WINDOW_CLOSED' }
  }
}

function http(base) {
  const entries = [
    ['authorization', 'Production authorization header', 'X-Vault-Token'],
    ['pagination', 'Maximum records per page', 375],
    ['retries', 'Minimum retry delay in seconds', 17],
    ['exports', 'Export retention in hours', 36],
    ['notifications', 'Webhook signature header', 'X-Delivery-Stamp'],
    ['limits', 'Requests per minute', 680]
  ]
  const pages = {}
  const links = entries.map(([slug, label, value]) => {
    pages[slug + '.html'] = `<!doctype html><html><body><nav>Integration guide</nav>
<main><h1>${slug}</h1><p>See the migration section for earlier releases.</p>
<h2>Current production limits</h2><p>${label}: ${value}.</p>
<h2>Migration</h2><p>Beta integrations previously used 100 requests per minute and 50 records per page.</p>
</main></body></html>`
    return `<a href="/${slug}.html">${slug}</a>`
  })
  pages['index.html'] = '<!doctype html><html><body><main><h1>Vault API</h1>' +
    links.join('\n') + '\n<a href="/versions.json">API versions</a></main></body></html>'
  pages['versions.json'] = JSON.stringify({ preview: '8.0.0', stable: { version: '7.4.9' }, deprecated: ['5', '6'] })
  return {
    files: {}, pages, delay: 80, tool: 'web_query', fixturePort: new URL(base).port,
    question: `Fetch ${base}/index.html and all seven linked pages, six documentation pages plus a JSON API, over HTTP. Use web_query when available, otherwise use the curl tool, which accepts multiple URLs. Shell networking is disabled. No preloaded files. Report current production authorization header, records per page, retry delay in seconds, export retention in hours, webhook signature header, requests per minute and stable version. Return JSON with keys auth, page (number), retry (number), hours (number), signature, rpm (number), version.`,
    expected: { auth: 'X-Vault-Token', page: 375, retry: 17, hours: 36, signature: 'X-Delivery-Stamp', rpm: 680, version: '7.4.9' }
  }
}

export const checkArgv = Object.freeze(['node', '--test', 'tests/checkout.test.mjs'])

function check() {
  const files = {
    'src/catalog.mjs': `export const prices = { bag: 1800, mug: 1600, card: 200 }
export const offers = {
  welcome: { minimumCents: 5000, amountCents: 700, firstOrder: true },
  member: { minimumCents: 3000, amountCents: 300, firstOrder: false }
}
`,
    'src/vouchers.mjs': `export function eligibleForVoucher(subtotal, offer, priorOrders) {
  if (!offer || (offer.firstOrder && priorOrders > 0)) return false
  return subtotal > offer.minimumCents
}

export function discount(subtotal, offer, priorOrders) {
  if (!eligibleForVoucher(subtotal, offer, priorOrders)) return 0
  return Math.min(subtotal, offer.amountCents)
}
`,
    'src/checkout.mjs': `import { prices, offers } from './catalog.mjs'
import { discount } from './vouchers.mjs'

export function checkout(cart, voucher, priorOrders = 0) {
  const subtotal = Object.entries(cart).reduce((sum, [sku, qty]) => sum + prices[sku] * qty, 0)
  return subtotal - discount(subtotal, offers[voucher], priorOrders)
}
`,
    'tests/checkout.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import { checkout } from '../src/checkout.mjs'

test('adds multiple items without a voucher', () => {
  assert.equal(checkout({ bag: 2, card: 3 }), 4200)
})
test('rejects a welcome voucher below the minimum', () => {
  assert.equal(checkout({ mug: 3 }, 'welcome'), 4800)
})
test('applies a welcome voucher at the minimum cart value', () => {
  assert.equal(checkout({ bag: 1, mug: 2 }, 'welcome'), 4300)
})
test('applies a welcome voucher above the minimum', () => {
  assert.equal(checkout({ bag: 3 }, 'welcome'), 4700)
})
test('rejects a welcome voucher after a prior order', () => {
  assert.equal(checkout({ bag: 3 }, 'welcome', 1), 5400)
})
test('honors member offers on repeat purchases', () => {
  assert.equal(checkout({ mug: 2 }, 'member', 4), 2900)
})
`
  }
  return {
    files, tool: 'run_check',
    question: 'Run exactly `node --test tests/checkout.test.mjs` as one command and inspect the checkout source. Diagnose the failed assertion without editing anything. Return JSON with keys test (exact failing test title), expected and actual (numeric cents), path (relative implementation file), function (faulty function name), line (one-based faulty comparison line), and operator (correct replacement comparison operator).',
    expected: { test: 'applies a welcome voucher at the minimum cart value', expected: 4300, actual: 5000,
      path: 'src/vouchers.mjs', function: 'eligibleForVoucher', line: 3, operator: '>=' }
  }
}

const suites = { core: { code, logs, web }, scale: { repo, incidents, manual }, http: { http }, check: { check } }

export function taskNames(suite = 'core') {
  if (suite === 'agent') return [...taskNames('full'), 'check']
  if (suite === 'full') return [...taskNames('all'), 'http']
  if (suite === 'all') return [...taskNames(), ...taskNames('scale')]
  if (!Object.hasOwn(suites, suite)) throw new Error('Expected --suite core, scale, all, http, full, check or agent')
  return Object.keys(suites[suite])
}

export function tasks(base, suite = 'core') {
  const factories = { ...suites.core, ...suites.scale, ...suites.http, ...suites.check }
  return Object.fromEntries(taskNames(suite).map(name => [name, factories[name](base)]))
}

// Bind both arms to this checkout, including source archives without Git history.
const cmakeFile = new URL('../CMakeLists.txt', import.meta.url)
export const pinnedCmakeSha = createHash('sha256').update(readFileSync(cmakeFile)).digest('hex')
export function pdfFixture(path = process.env.VIF_EVAL_CMAKE, pinned = false) {
  const cmake = readFileSync(path || cmakeFile, 'utf8')
  if (pinned && createHash('sha256').update(cmake).digest('hex') !== pinnedCmakeSha)
    throw Error('Expected this checkout’s CMakeLists.txt. Check VIF_EVAL_CMAKE.')
  const option = cmake.match(/^option\((VIF_ENABLE_PDF) .* OFF\)$/m)?.[1]
  if (!option) throw Error('Expected the default-off PDF option in CMakeLists.txt')
  return { files: { 'CMakeLists.txt': cmake }, tool: 'code_query', option, expected: 'OFF',
    question: `What is the default value of ${option} in CMakeLists.txt?` }
}

export function setup(work, task) {
  for (const [name, value] of Object.entries(task.files)) {
    const file = join(work, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, value)
  }
  const tools = task.pages ? '' : `With vif available use ${task.tool} for this task, otherwise use shell tools. `
  return `Use only the supplied read-only fixture. No edits, external sources or delegation. ${tools}${task.question} Return only the JSON object. No prose or Markdown.`
}

export function correct(answer, task) {
  try {
    return isDeepStrictEqual(JSON.parse(answer), task.expected)
  } catch {
    return false
  }
}
