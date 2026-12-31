// One cold, ephemeral app-server per arm. Never return model output, requests,
// command lines, paths, app-server diagnostics or errors supplied by the server.
import {stageCLI} from './cli_pair.mjs'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { cliHint, config, runSession } from './agent.mjs'
import { commandInfo } from './live_guard.mjs'
import { commandCall, maxCalls, rememberAnswer, safeCalls, toolCall, webSearchCall } from './live_calls.mjs'
import { validModel } from './live_session.mjs'
import { isCloneRoot } from './write_clone.mjs'
import { installCheck } from './write_check.mjs'

const inside = (dir, path) => dir === path || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

// Recheck canonical paths at execution, including turns discovered on disk.
export function safeWorkdir(work, auth) {
  const home = realpathSync(homedir())
  if (!statSync(work).isDirectory() || [home,auth,realpathSync(tmpdir())].some(path => inside(work,path))) return false
  return !['.ssh','.gnupg','.codex','.aws','.config','.local/state/vif'].some(d=>inside(join(home,d),work))
}

// Keep the same stock commands on both arms. Never copy the user's PATH.
// If vif shares a directory with stock tools, expose only those tools in
// the private bin directory. This also covers /usr/bin installations.
function shellPath(bin, binary, write) {
  const paths = [bin]
  for (const dir of new Set([dirname(process.execPath), '/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'])) {
    if (!existsSync(join(dir, 'vif')) && !(write && existsSync(join(dir,'vif-run-check')))) { paths.push(dir); continue }
    for (const name of ['node','sh','bash','zsh','ls','cat','head','tail','wc','grep','rg','sed','awk',
      'find','sort','cut','uniq','tr','git','pwd','env','xargs','python3','jq','stat','file','du','which',
      ...(write ? ['cc','c++','clang','clang++','gcc','g++','make','cmake','ctest','ninja','npm'] : [])]) {
      const source = join(dir, name), destination = join(bin, name)
      if (existsSync(source) && !existsSync(destination)) symlinkSync(source, destination)
    }
  }
  if (binary) {
    stageCLI(binary,bin)
    if (write) installCheck(bin)
  }
  return paths.join(':')
}

function metrics(stats, ms, cli, calls) {
  const { status, wall_ms, llm_turns, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens } = stats.usage(ms)
  const measured = llm_turns > 0 && input_tokens > 0 && cached_input_tokens >= 0 && uncached_input_tokens >= 0
  const result = {
    status: status === 'completed' && !measured ? 'missing_usage' : status,
    ...(stats.model ? {model:stats.model} : {}),
    ...(stats.reason ? {reason:stats.reason} : {}),
    ...(cli.edits!==undefined ? {edits:cli.edits} : {}),
    wall_ms, llm_turns, input_tokens, cached_input_tokens, uncached_input_tokens,
    vif_calls: stats.code_query + stats.web_query + cli.calls, web_calls: stats.web_query + cli.web, shell_calls: stats.shell,
    ...(Number.isSafeInteger(output_tokens) && output_tokens >= 0 ? {output_tokens} : {}),
    calls: safeCalls(calls), ...(cli.omitted ? {calls_omitted:cli.omitted} : {})
  }
  return result.status === 'completed' ? rememberAnswer(result, stats.answer) : result
}

// A provider prefix is part of the model ID. Only the built-in OpenAI
// provider may use this login. Never copy a watched session's provider config.
export async function runArm(options) {
  if (!options.watch) return attempt(options)
  const {model,provider='openai',fallbackModel,signal,timeout=120} = options
  if (signal?.aborted) return {status:'cancelled'}
  if (!validModel(model)) return {status:'model_mismatch',reason:'unsupported_label'}
  const start = performance.now()
  const exact = provider === 'openai'
  const watch = {}
  const result = exact ? await attempt(options,watch) : {status:'model_mismatch',reason:'provider_unsupported'}
  // Only a rejected model can switch, and only before any work was done.
  const rejected = (result.status === 'model_mismatch' && result.reason === 'model_mismatch') ||
    (result.reason === 'model_unavailable' && ['model_mismatch','turn_failed','rpc_failed'].includes(result.status))
  if (!validModel(fallbackModel) || (exact && (!rejected || fallbackModel === model ||
      watch.activity || result.llm_turns || result.calls?.length))) return result
  if (signal?.aborted) return {status:'cancelled'}
  const elapsed = performance.now() - start
  if (elapsed >= timeout * 1000) return {status:'timeout'}
  const fallback_reason = result.reason
  options.onProgress?.({model:fallbackModel,fallback_reason})
  const fallback = await attempt({...options,model:fallbackModel,timeout:timeout-elapsed/1000},{})
  // Preserve answer identity and charge the failed preflight to the replay.
  fallback.fallback_reason = fallback_reason
  if (Number.isFinite(fallback.wall_ms)) fallback.wall_ms += Math.round(elapsed)
  return fallback
}

async function attempt({ arm, transport = 'mcp', prompt, cwd, model, effort, timeout = 120, codex, binary, auth, signal,
                         offline = false, onProgress, writeRoot }, watch) {
  if (signal?.aborted) return { status: 'cancelled' }
  const write = writeRoot!==undefined
  let scratch, temp
  try {
    if (!['vif', 'baseline'].includes(arm) || (arm === 'vif' && !['cli','mcp'].includes(transport)) ||
        !Number.isFinite(timeout) || timeout <= 0 ||
        ![prompt, model, effort].every(s => typeof s === 'string' && s.trim()) ||
        ![codex, cwd, auth, ...(arm === 'vif' ? [binary] : [])].every(p => typeof p === 'string' && isAbsolute(p)))
      return { status: 'invalid_config' }

    if (write && (!isCloneRoot(writeRoot) || !inside(writeRoot,cwd))) return {status:'unsafe_cwd'}
    const work = realpathSync(cwd)
    auth = realpathSync(auth)
    // The sandbox re-execs the Codex binary for apply_patch. Resolve a
    // launcher symlink before granting read access to that single file.
    if (write) codex = realpathSync(codex)
    if (write && (work!==cwd || !inside(writeRoot,work) || inside(writeRoot,auth) ||
        inside(writeRoot,codex) || (arm==='vif' && inside(writeRoot,realpathSync(binary)))))
      return {status:'unsafe_cwd'}
    if (!statSync(work).isDirectory() || !statSync(auth).isFile()) return { status: 'invalid_config' }
    // No broad roots containing the user's home, credentials or replay state.
    // vif runs as a separate MCP, so don't rely solely on shell permissions.
    if (!safeWorkdir(work,auth)) return { status: 'unsafe_cwd' }
    if (write) temp = mkdtempSync(join(writeRoot,'.vif-scratch-'))
    scratch = mkdtempSync(join(realpathSync(tmpdir()), 'vif-live-'))
    // Only bin is exposed to the shell. Deny the whole temporary HOME,
    // including the private login and app-server configuration.
    const root = join(scratch, 'home'), bin = join(scratch, 'bin')
    mkdirSync(root, { mode: 0o700 })
    mkdirSync(bin, { mode: 0o700 })
    const home = join(root, 'config')
    mkdirSync(home, { mode: 0o700 })
    const credentials = join(home, 'auth.json')
    copyFileSync(auth, credentials)
    chmodSync(credentials, 0o600)
    // Host MCP servers run outside the shell sandbox. In a clone, even
    // vif-run-check is a private CLI helper launched inside that sandbox.
    const live = arm === 'vif' && (write || transport === 'cli') ? 'cli' : arm
    const cli = {calls:0, web:0, omitted:0}
    if (write) cli.edits=0
    const calls = []
    const comparison = {
      bin, path: shellPath(bin, live === 'cli' ? binary : null, write), watch,
      ...(write ? {writeRoot,temp,active:()=>isCloneRoot(writeRoot) && realpathSync(work)===work} : {}),
      ...(write || offline ? {port:'0'} : {}),
      instructions: write ?
        'Work only inside this disposable offline project copy. Use shell tools and apply_patch to make the requested edits. ' +
        'Run relevant local builds and tests. Do not install dependencies, use the network, or access other workspaces.' +
        (live === 'cli' ? ' Start with vif pack "goal" for definitions, callers and tests. Edit directly from complete excerpts. If context is missing, batch gaps with vif read FILE:START-END ... or use vif search PATTERN FILE. Verify with vif check -- PROGRAM ARG... for source diagnostics.' : '') :
        'Read-only investigation. Do not edit files, install software, or run builds or tests.' +
          (live === 'baseline' ? ' Use stock shell tools for retrieval.' :
            ' Use vif for retrieval.' + (live === 'cli' ? cliHint : '')),
      observeItem(item) {
        let call
        if (item?.type === 'commandExecution') {
          const info = commandInfo(item.command)
          if (item.exitCode === 0 && info?.argv) cli.calls++
          if (info?.type === 'web_query' && item.exitCode === 0) cli.web++
          call = commandCall(item, item.command, info)
          // A baseline that finds vif by absolute path isn't a stock run.
          if (live === 'baseline' && !info?.argv && call.kind === 'vif') cli.calls++
          if (write && live==='cli' && call.kind==='vif' && ['check','run_check'].includes(call.op) && !info?.argv &&
              (item.exitCode===0 || item.exitCode===1)) cli.calls++
          if (call.kind === 'shell' && call.op === 'curl') cli.web++
        } else if (write && item?.type==='fileChange') {
          const ok = item.status==='completed'
          if (ok) cli.edits++
          call = {kind:'other',op:'file_change',ok,ms:null,bytes:null}
        } else if (item?.type === 'mcpToolCall') {
          call = toolCall(item, item.server === 'vif' ? item.tool : null)
        } else if (item?.type === 'webSearch') {
          call = webSearchCall(item)
          cli.web++
        }
        if (call && calls.length >= maxCalls) cli.omitted++
        else if (call) {
          calls.push(call)
          onProgress?.({calls:safeCalls(calls)})
        }
      }
    }
    const settings = config(codex, binary, work, live, null, false, false, { effort, root, auth, comparison })
    writeFileSync(join(home, 'config.toml'), settings, { mode: 0o600 })
    let outcome
    await runSession({
      live, baseline:arm==='baseline', codex, model, effort, work, root, signal, timeout, comparison, jobs: [null],
      prepare: () => prompt, record: (_, __, stats, ms) => { outcome = metrics(stats, ms, cli, calls) }
    })
    return outcome
  } catch {
    return { status: signal?.aborted ? 'cancelled' : 'runner_failed' }
  } finally {
    let failed = false
    for (const dir of [scratch,temp]) {
      if (!dir) continue
      if (dir===temp && !isCloneRoot(writeRoot)) { failed=true; continue }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
      catch { failed=true }
    }
    if (failed) return { status: 'cleanup_failed' }
  }
}
