import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkArgv, correct, tasks } from './fixtures.mjs'

export const cliHint = ' Aim for one call. For known files use vif search PATTERN FILE or vif read FILE:start-end. Explore with vif locate "goal" [--paths FILE] [--limit 1]. For logs use vif agg DIR --where k=v,status=500..599 --group-by FIELD --top K. Use --mode count for totals, --unique-by FIELD for distinct IDs. For docs use vif web URL --query "goal". Add --follow 8 for indexes.'

export function serverArgs(work, check) {
  const args = ['mcp', '--root', work]
  // The argv is private to the evaluator and never derived from model input.
  if (check) args.push('--allow-exec', '--check-argv', JSON.stringify(checkArgv))
  return args
}

export function config(codex, binary, work, arm, fixturePort, http, check, live) {
  const trial = live?.comparison
  const write = trial?.writeRoot
  if (write && (http || check || trial.http || !['cli','baseline'].includes(arm))) throw Error('Invalid write profile')
  const read = new Set([codex, write ? process.execPath : dirname(process.execPath), '/usr', '/bin', '/lib', '/lib64', '/opt/homebrew'])
  if (!write) read.add(work)
  const fixtureEnv = 'VIF_FIXTURE_PORT=' + JSON.stringify(fixturePort ?? '0')
  if (trial?.bin) read.add(trial.bin)
  // Node opens its system OpenSSL config even for a local, network-free test.
  if (check || write) read.add(process.platform === 'darwin' ? '/System/Library/OpenSSL/openssl.cnf' : '/etc/ssl/openssl.cnf')
  const settings = [
    'web_search="disabled"', 'default_permissions="fixture"',
    ...(live ? [
      'model_reasoning_effort=' + JSON.stringify(live.effort), 'project_doc_max_bytes=0',
      'allow_login_shell=false', 'cli_auth_credentials_store="file"',
      '[projects.' + JSON.stringify(work) + ']', 'trust_level="untrusted"'
    ] : []),
    ...(write ? ['[shell_environment_policy]', 'inherit="none"'] : []),
    ...(trial || arm==='baseline' ? ['[shell_environment_policy.set]'] : []),
    // Do not share a daemon across an evaluation sandbox or disposable clone.
    ...(trial ? ['PATH=' + JSON.stringify(trial.path),'VIF_NO_DAEMON="1"'] : []),
    ...(arm==='baseline' ? ['VIF_ROUTE_BYPASS="1"'] : []),
    ...(write ? [
      ...['HOME','TMPDIR','TMP','TEMP'].map(k=>k+'='+JSON.stringify(trial.temp)),
      'GIT_CONFIG_NOSYSTEM="1"', 'GIT_CONFIG_GLOBAL="/dev/null"', 'GIT_TERMINAL_PROMPT="0"',
      'GIT_CONFIG_COUNT="1"', 'GIT_CONFIG_KEY_0="core.hooksPath"', 'GIT_CONFIG_VALUE_0="/dev/null"'
    ] : []),
    ...(trial?.port ? ['VIF_FIXTURE_PORT=' + JSON.stringify(trial.port)] : []),
    '[features]', 'apps=false', 'browser_use=false', 'hooks=false', 'multi_agent=false',
    ...(live ? ['plugins=false', 'skip_host_skill_discovery=true', 'skill_mcp_dependency_install=false',
      'shell_snapshot=false', 'in_app_browser=false'] : ['skills=false']),
    ...(write ? ['browser_use_external=false','computer_use=false','in_app_local_automation=false',
      'image_generation=false','view_image=false','remote_plugin=false','skill_search=false',
      'workspace_dependencies=false','request_permissions_tool=false','exec_permission_approvals=false',
      // Codex needs the built-in dispatcher to invoke its sandboxed tools.
      'auth_elicitation=false','code_mode=false','code_mode_host=true','network_proxy=false'] : []),
    '[permissions.fixture.filesystem]', '":minimal"="read"',
    ...Array.from(read, path => JSON.stringify(path) + '="read"'),
    ...(write ? [JSON.stringify(write)+'="write"',
      ...['.git','.codex','.agents'].map(name=>JSON.stringify(join(write,name))+'="deny"')] : []),
    ...(live ? [live.root, live.auth].map(path => JSON.stringify(path) + '="deny"') : []),
    '[permissions.fixture.network]',
    ...(trial?.http ? ['enabled=true', 'mode="limited"', 'allow_local_binding=true',
      'domains={"127.0.0.1"="allow"}'] : ['enabled=false'])
  ]
  if (http && arm === 'baseline') settings.push(
    '[mcp_servers.fixture]', 'command=' + JSON.stringify(process.execPath),
    'args=' + JSON.stringify([modulePath, '--curl', fixturePort]), 'required=true', 'omit_tools_from=["deferred"]'
  )
  if (arm === 'vif') settings.push(
    '[mcp_servers.vif]', 'command=' + JSON.stringify(trial?.stub ? process.execPath : binary),
    'args=' + JSON.stringify(trial?.stub ? [trial.stub,'--stub'] :
      [...serverArgs(work, check), ...(trial?.slim ? ['--slim'] : [])]),
    ...(live && !trial?.port ? [] : ['env={' + fixtureEnv + '}']),
    'required=true', 'omit_tools_from=["deferred"]'
  )
  if (check && arm === 'vif') settings.push('[mcp_servers.vif.tools.run_check]', 'approval_mode="approve"')
  return settings.join('\n') + '\n'
}

// Never retain arbitrary arguments, commands or returned text in the report.
const codeOps = ['files', 'search', 'read', 'aggregate', 'trace', 'locate', 'batch']
const op = value => codeOps.includes(value) ? value : 'unknown'

function describeCall(item, ok) {
  if (item.type === 'commandExecution') {
    const output = item.aggregatedOutput
    const call = { tool: 'shell', ok, bytes: typeof output === 'string' ? Buffer.byteLength(output) : null }
    // Flag names are hints about command shape. Never retain values or free text.
    const command = Array.isArray(item.command) ? item.command.join(' ') : item.command
    const cli = command?.match(/(?:^|[\s'"/])vif\s+(locate|pack|read|search|check|agg|web|code_query|web_query)(?=[\s'"|;]|$)/)
    if (cli) {
      call.cli = cli[1]
      const flags = /\s--(paths|globs|depth|limit|no-tests|where|group-by|unique-by|unique|dedupe|top|mode|query|selector|path|filter|format|follow|first-match|max-tokens|max-bytes|json|no-headers|ignore-case|context)(?=[=\s'"]|$)/g
      call.flags = []
      for (const hit of command.slice(cli.index).matchAll(flags)) {
        call.flags.push(hit[1])
        if (call.flags.length === 20) break
      }
    }
    if (/(?:^|[\s'"/])curl\s/.test(command)) call.curl = true
    return call
  }
  const text = item.result?.content?.filter(block => typeof block.text === 'string')
  const bytes = text?.length ? text.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0) : null
  const args = item.arguments ?? {}
  const call = { tool: item.tool, ok, bytes }
  if (item.tool === 'code_query') {
    call.op = op(args.op)
    const structured = query => ['field', 'fields', 'where', 'group_by', 'unique_by'].some(key => query?.[key] != null)
    if (structured(args) || (Array.isArray(args.queries) && args.queries.some(structured))) call.structured = true
    if (call.op === 'aggregate') {
      // Byte lengths alone cannot distinguish a successful count from a miss.
      const mode = args.mode ?? 'rank'
      if (['rank','filter','count','dedupe'].includes(mode)) call.mode = mode
      if (mode === 'rank' && Number.isInteger(args.top_k) && args.top_k > 0 && args.top_k <= 10000)
        call.top_k = args.top_k
      if (typeof args.unique_by === 'string') call.unique = true
      try {
        const body = JSON.parse(text?.[0]?.text)
        if (Number.isSafeInteger(body.matches) && body.matches >= 0) call.matches = body.matches
        if (typeof body.tied_at_cutoff === 'boolean') call.tied_at_cutoff = body.tied_at_cutoff
        if (Array.isArray(body.samples)) call.schema = true
      } catch { /* A transport error supplies no aggregate metadata. */ }
    }
    if (call.op === 'batch' && Array.isArray(args.queries)) {
      call.ops = args.queries.map(q => op(q?.op))
      if (Object.hasOwn(args, 'context_lines')) call.shared_context = true
      try {
        const {results, error} = JSON.parse(text?.[0]?.text)
        if (Array.isArray(results)) call.subquery_errors = results.filter(x => x?.error).length
        if (typeof error === 'string') {
          const known = ['context_lines','limit','paths','pattern','globs','ignore_case','respect_gitignore']
          const name = known.find(key => error === 'Unexpected code_query argument: ' + key)
          call.issue = name ? 'unexpected_' + name : 'batch_error'
        }
      } catch { /* Tool transport errors have no JSON result to inspect. */ }
    }
  } else if (item.tool === 'web_query') {
    call.filtered = typeof args.filter === 'string' && !!args.filter
    if (Array.isArray(args.requests)) {
      call.requests = args.requests.length
      call.filtered ||= args.requests.some(req => typeof req?.filter === 'string' && !!req.filter)
    }
    if (args.follow_links) call.follow_links = true
    const requests = [args, ...(Array.isArray(args.requests) ? args.requests : [])]
    if (requests.some(req => typeof req?.query === 'string')) call.ranked = true
    if (requests.some(req => req?.include_chrome === true)) call.include_chrome = true
  } else if (item.tool === 'run_check' && ok) {
    try {
      const result = JSON.parse(text?.[0]?.text)
      if (Number.isInteger(result.exit_code)) call.exit_code = result.exit_code
      call.timed_out = result.timed_out === true
      call.truncated = result.truncated === true
      call.failures = Array.isArray(result.failures) ? result.failures.length : 0
      call.frames = Array.isArray(result.frames) ? result.frames.length : 0
    } catch { /* Missing diagnostics never count as a reproduced failure. */ }
  }
  return call
}

// This task expects an actual failed assertion. Exit 1 alone is also returned
// for missing modules or a denied runtime startup, neither of which qualifies.
function shellFailure(item) {
  const cmd = checkArgv.join(' ')
  const command = typeof item.command === 'string' ? item.command.trim() : ''
  const exact = command === cmd || ['"', "'"].some(quote => command.endsWith(' ' + quote + cmd + quote))
  return exact && item.exitCode === 1 && item.aggregatedOutput?.includes('ERR_ASSERTION')
}

// A single user turn can contain many LLM responses, each with concurrent tool calls.
// Keep the cumulative usage, never a sum of cumulative snapshots.
export class Metrics {
  constructor(previous = null) {
    this.previous = previous
    this.total = previous
  }
  turns = 0
  shell = 0
  curl = 0
  code_query = 0
  web_query = 0
  run_check = 0
  shellFailure = false
  vifFailure = false
  total = null
  responses = []
  calls = []
  answer = ''
  status = 'no_completion'
  accept({ method, params }) {
    if (method === 'thread/tokenUsage/updated') {
      const total = params.tokenUsage.total
      if (total.totalTokens > (this.total?.totalTokens ?? 0)) {
        const delta = key => {
          const prev = this.total ? this.total[key] : 0
          return Number.isInteger(total[key]) && Number.isInteger(prev) ? total[key] - prev : null
        }
        this.responses.push({
          input: delta('inputTokens'), cached: delta('cachedInputTokens'), output: delta('outputTokens')
        })
        this.turns++
        this.total = total
      }
    } else if (method === 'item/completed') {
      const item = params.item
      if (item.type === 'agentMessage' && item.phase !== 'commentary') this.answer = item.text
      if (item.type === 'commandExecution') {
        const ok = item.exitCode === 0
        if (ok) this.shell++
        const call = describeCall(item, ok)
        if (shellFailure(item)) this.shellFailure = call.expected_failure = true
        this.calls.push(call)
      } else if (item.type === 'mcpToolCall' && (
        (item.server === 'vif' && ['code_query', 'web_query', 'run_check'].includes(item.tool)) ||
        (item.server === 'fixture' && item.tool === 'curl'))) {
        const ok = item.status === 'completed' && !item.error && !item.result?.isError
        if (ok) this[item.tool]++
        const call = describeCall(item, ok)
        if (item.tool === 'run_check' && ok && call.exit_code === 1 && !call.timed_out &&
            call.failures > 0 && JSON.stringify(item.arguments?.argv) === JSON.stringify(checkArgv))
          this.vifFailure = call.expected_failure = true
        this.calls.push(call)
      }
    } else if (method === 'turn/completed') {
      this.status = params.turn.status === 'completed' ? 'completed' : 'turn_failed'
    }
  }
  usage(elapsed) {
    const delta = key => {
      const before = this.previous ? this.previous[key] : 0
      return this.turns && Number.isInteger(before) && Number.isInteger(this.total?.[key]) ? this.total[key] - before : null
    }
    const inputTokens = delta('inputTokens'), cachedInputTokens = delta('cachedInputTokens'), outputTokens = delta('outputTokens')
    const hasUsage = Number.isInteger(inputTokens) && inputTokens > 0 && Number.isInteger(cachedInputTokens)
    return {
      status: this.status,
      wall_ms: Math.round(elapsed),
      llm_turns: this.turns || null,
      input_tokens: hasUsage ? inputTokens : null,
      cached_input_tokens: hasUsage ? cachedInputTokens : null,
      uncached_input_tokens: hasUsage ? inputTokens - cachedInputTokens : null,
      output_tokens: outputTokens ?? null
    }
  }
  result(task, arm, elapsed) {
    const check = task.tool === 'run_check'
    const used = check ? (arm === 'baseline' ? this.shellFailure : this.vifFailure)
      : arm === 'baseline' ? (task.pages ? this.curl : this.shell) > 0 : this[task.tool] > 0
    const exact = correct(this.answer, task)
    return {
      ...this.usage(elapsed),
      response_tokens: this.responses, tool_calls: this.calls,
      successful_calls: { shell: this.shell, code_query: this.code_query, web_query: this.web_query,
        curl: this.curl, run_check: this.run_check },
      ...(check ? { reproduced_failure: used } : {}),
      exact, used_expected_tool: used,
      pass: this.status === 'completed' && exact && used
    }
  }
}

function environment(root) {
  return {
    HOME: root, CODEX_HOME: join(root, 'config'), TMPDIR: root, LANG: 'en_US.UTF-8',
    PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'].join(':')
  }
}

// The shell stays offline. Only this stateless tool can invoke stock curl,
// using literal GET URLs from the current HTTP fixture and no user config.
const modulePath = fileURLToPath(import.meta.url)

export async function curlPages(task, urls) {
  const port = task.fixturePort
  assert(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535)
  const allowed = Object.keys(task.pages).map(path => 'http://127.0.0.1:' + port + '/' + path)
  assert(Array.isArray(urls) && urls.length && urls.length <= 8 && urls.every(url => allowed.includes(url)))
  const args = ['-q', '--proto', '=http', '--noproxy', '*', '--max-time', '10', '--fail', '--silent', '--parallel']
  args.push('--write-out', '\\n%{url_effective}\\n', '--', ...urls)
  return (await promisify(execFile)('curl', args, {
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin' }, timeout: 15000
  })).stdout
}

async function serveCurl() {
  const task = tasks('http://127.0.0.1:' + process.argv[3], 'http').http
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id == null) continue
    const reply = { jsonrpc: '2.0', id }
    if (method === 'initialize') reply.result = {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' }
    }
    else if (method === 'tools/list') reply.result = { tools: [{
      name: 'curl', annotations: { readOnlyHint: true, openWorldHint: false }, description: 'Run curl on the Vault HTTP fixture. Parallel GET, raw responses.',
      inputSchema: { type: 'object', required: ['urls'], additionalProperties: false, properties: {
        urls: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } },
      } }
    }] }
    else if (method === 'tools/call' && params.name === 'curl') {
      try {
        const text = await curlPages(task, params.arguments.urls)
        reply.result = { content: [{ type: 'text', text }] }
      } catch {
        reply.result = { isError: true, content: [{ type: 'text', text: 'Expected valid fixture URLs returning HTTP success.' }] }
      }
    } else if (method === 'ping') reply.result = {}
    else reply.error = { code: -32601, message: 'Method not found' }
    process.stdout.write(JSON.stringify(reply) + '\n')
  }
}

if (process.argv[1] === modulePath && process.argv[2] === '--curl') await serveCurl()

export async function runAgent({ codex, binary, model, jobs, arm, work, root, auth, timeout,
                                 prepare, record }) {
  const env = environment(root)
  const port = jobs.find(job => job.task.fixturePort)?.task.fixturePort
  symlinkSync(auth, join(env.CODEX_HOME, 'auth.json'))
  const check = jobs.some(job => job.task.tool === 'run_check')
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), config(codex, binary, work, arm, port, jobs.some(job => job.task.pages), check))
  return runSession({ codex, model, jobs, work, root, timeout, prepare, baseline:arm==='baseline',
    record: (job, index, stats, ms) => record(job, index, stats.result(job.task, arm, ms)) })
}

// Classify known rejections without retaining server-controlled messages.
function unavailableModel(error) {
  return [error?.code, error?.data?.code, error?.codexErrorInfo, error?.message].some(value =>
    typeof value === 'string' && /\b(?:model_not_found|unsupported_model|model_unavailable|modelNotFound|model (?:is )?not (?:supported|available|found))\b/i.test(value))
}

// A rejected model may be reported asynchronously after turn/start. Treat
// even partial generation or a started tool as work, regardless of usage.
function replayActivity({method,params,result}) {
  const items = params?.turn?.items ?? result?.turn?.items
  if (items?.some(item=>item?.type !== 'userMessage')) return true
  if (method === 'thread/tokenUsage/updated') return params?.tokenUsage?.total?.totalTokens !== 0
  if (method === 'item/started' || method === 'item/completed') return params?.item?.type !== 'userMessage'
  return method?.startsWith('item/') || method?.startsWith('rawResponseItem/') || method?.endsWith('/delta')
}

// The workspaceWrite protocol treats cwd as implicitly writable. Its
// writableRoots list can omit the clone itself only when cwd is that root.
function clonePolicy(r,work,comparison) {
  const root = comparison.writeRoot, policy = r.sandbox
  const onlyClone = a => Array.isArray(a) && a.length===1 && a[0]===root
  return r.thread.cwd===work && r.thread.ephemeral===true && r.activePermissionProfile.extends===null &&
    onlyClone(r.runtimeWorkspaceRoots) && Array.isArray(r.instructionSources) && !r.instructionSources.length &&
    policy?.type==='workspaceWrite' && policy.networkAccess===false &&
    policy.excludeTmpdirEnvVar===true && policy.excludeSlashTmp===true &&
    (onlyClone(policy.writableRoots) ||
      (work===root && Array.isArray(policy.writableRoots) && !policy.writableRoots.length))
}

// Fixture and live sessions share one protocol, clock and token accounting path.
export async function runSession({ codex, model, jobs, work, root, timeout, prepare, record,
                                   live = false, baseline = live==='baseline', effort = 'low', signal, comparison }) {
  const provider = comparison?.provider === 'openrouter' ? 'openrouter' : 'openai'
  const watched = live && comparison?.watch
  const write = live && comparison?.writeRoot
  const env = environment(root)
  // A hook runs in the app-server environment before shell policy is applied.
  if (baseline) env.VIF_ROUTE_BYPASS='1'
  if (live) Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null'
  })
  if (comparison) {
    env.PATH = comparison.path
    env.VIF_NO_DAEMON='1'
  }
  if (comparison?.port) env.VIF_FIXTURE_PORT = comparison.port
  let stats = new Metrics()
  let index = 0, threadId, submitted = false
  let prompt = prepare(jobs[0])
  let start = performance.now()
  const args = ['app-server', '--stdio']
  if (live) args.push('--strict-config')
  const proc = spawn(codex, args, { cwd: live ? root : work, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
  const exited = new Promise(resolve => proc.once('close', resolve))
  proc.on('error', () => { stats.status = 'spawn_failed' })
  proc.stdin.on('error', () => {}) // A dead worker is accounted for below.
  const send = (method, params, id) => proc.stdin.write(JSON.stringify({ method, params, id }) + '\n')
  const turn = () => {
    submitted = true
    // Codex app-server equivalent of codex exec --output-schema. Omit the
    // field entirely for unconstrained jobs, including ordinary live turns.
    send('turn/start', { threadId, input: [{ type: 'text', text: prompt }], effort,
      outputSchema: jobs[index]?.outputSchema }, index + 3)
  }
  const kill = () => {
    if (!proc.pid) return
    try { process.kill(-proc.pid, 'SIGKILL') } catch { /* Already closed */ }
  }
  const lines = createInterface({ input: proc.stdout })
  const stop = status => { stats.status = status; kill(); lines.close(); proc.stdout.destroy() }
  const cancel = () => stop('cancelled')
  signal?.addEventListener('abort', cancel, { once: true })
  const deadline = () => setTimeout(() => stop('timeout'), timeout * 1000)
  let timer = deadline()
  const finish = () => record(jobs[index], index, stats, performance.now() - start)
  try {
    if (signal?.aborted) { cancel(); return finish() }
    send('initialize', { clientInfo: { name: 'vif_eval', version: '1' }, capabilities: { experimentalApi: true } }, 1)
    for await (const line of lines) {
      if (stats.status === 'timeout' || signal?.aborted) break
      const event = JSON.parse(line)
      if (watched && replayActivity(event)) watched.activity = true
      if (!live && event.params?.turn?.error?.message?.includes('model_not_found'))
        console.error('Model unavailable. Choose an accessible model with --model.')
      if (event.error) {
        stats.status = 'rpc_failed'
        if (watched && event.id === (submitted ? 3 : 2) && unavailableModel(event.error)) {
          stats.reason = 'model_unavailable'
          if (!submitted) stats.status = 'model_mismatch'
        }
        break
      }
      if (event.method && event.id != null) {
        stats.status = 'interactive_request'
        break
      }
      if (event.id === 1) {
        send('initialized', {})
        send('thread/start', { cwd: work, model, approvalPolicy: 'never', ephemeral: true, permissions: 'fixture',
          ...(write ? {runtimeWorkspaceRoots:[write],selectedCapabilityRoots:[],dynamicTools:[]} : {}),
          ...(live ? {
            modelProvider: provider, allowProviderModelFallback: false,
            developerInstructions: comparison?.instructions ?? 'Read-only investigation. Use the available retrieval tools, preferring vif when available. Do not edit files, install software, or run builds or tests.'
          } : {}) }, 2)
      } else if (event.id === 2) {
        if ((watched || write) && submitted) { stats.status = 'rpc_failed'; break }
        const r = event.result
        if (r?.thread?.model !== model || r?.thread?.modelProvider !== provider ||
            (live && (r.model !== model || r.modelProvider !== provider))) {
          stats.status = 'model_mismatch'
          if (watched) stats.reason = r?.thread?.modelProvider === provider && r?.modelProvider === provider
            ? 'model_mismatch' : 'provider_unsupported'
          break
        }
        if (live) {
          if (watched) stats.model = model
          if (r.reasoningEffort !== effort) {
            stats.status = 'model_mismatch'
            if (watched) stats.reason = 'effort_mismatch'
            break
          }
          if (r.cwd !== work || r.approvalPolicy !== 'never' || r.activePermissionProfile?.id !== 'fixture' ||
              (write ? !clonePolicy(r,work,comparison) :
                r.sandbox?.type !== 'readOnly' || (!comparison?.http && r.sandbox.networkAccess !== false))) {
            stats.status = 'sandbox_mismatch'
            break
          }
        }
        threadId = event.result.thread.id
        if (live) send('mcpServerStatus/list', { threadId }, comparison ? 1000 : 4)
        else turn()
      } else if (live && event.id === (comparison ? 1000 : 4)) {
        // Check the effective tool set before exposing the prompt to a model.
        if ((watched || write) && (!threadId || submitted)) { stats.status = 'rpc_failed'; break }
        const { data, nextCursor } = event.result
        const allowed = live !== 'vif' ? Array.isArray(data) && data.length === 0 :
          data.length === 1 && data[0].name === 'vif' &&
          JSON.stringify(Object.keys(data[0].tools).sort()) === '["code_query","web_query"]'
        if (!allowed || nextCursor || (write && !comparison.active())) { stats.status = 'sandbox_mismatch'; break }
        turn()
      } else if (event.method) {
        if (write && ['item/started','item/completed'].includes(event.method) &&
            ['webSearch','mcpToolCall','collabAgentToolCall','imageGeneration'].includes(event.params?.item?.type)) {
          stats.status = 'sandbox_mismatch'
          break
        }
        if (event.method === 'item/completed') comparison?.observeItem?.(event.params.item)
        stats.accept(event)
        if (event.method !== 'turn/completed') continue
        if (watched && unavailableModel(event.params.turn.error)) stats.reason = 'model_unavailable'
        if (!watched && comparison && event.params.turn.error) {
          const error = event.params.turn.error
          const kind = typeof error.codexErrorInfo === 'string' ? error.codexErrorInfo :
            Object.keys(error.codexErrorInfo || {})[0]
          console.error('Codex turn failed', /^[A-Za-z]{1,60}$/.test(kind || '') ? kind : 'unknown')
        }
        clearTimeout(timer)
        finish()
        if (++index === jobs.length) return
        if (!stats.turns || stats.status !== 'completed') throw new Error('Cannot continue an incomplete warm thread')
        stats = new Metrics(stats.total)
        prompt = prepare(jobs[index])
        start = performance.now()
        timer = deadline()
        turn()
      }
    }
    finish()
    if (index + 1 < jobs.length) throw new Error('Warm session interrupted. Partial run saved.')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    proc.stdin.end()
    if (live) kill()
    const reap = setTimeout(kill, 3000)
    await exited.finally(() => clearTimeout(reap))
  }
}
