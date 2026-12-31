// Explicitly paid, isolated Codex trials. Only the provider's credential helper
// reads the key. No raw requests, responses, model text or command lines in output.
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { constants as F, appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { config, runSession } from './agent.mjs'
import { fixtures } from './proxy_workloads.mjs'

const upstream = 'https://openrouter.ai/api/v1'
const model = process.env.VIF_EVAL_MODEL
const q = JSON.stringify
const size = (rows, field) => rows.reduce((n,r) => n + r[field], 0)

export function proxyStats(rows) {
  return {
    requests: rows.length, tool_outputs: size(rows,'tool_outputs'), replaced: size(rows,'replaced'),
    memo_hits: size(rows,'cache_hits'), raw_bytes: size(rows,'raw_bytes'),
    compressed_bytes: size(rows,'compressed_bytes'), transform_us: size(rows,'elapsed_us'),
    errors: rows.filter(r => !r.ok).length, request_us: rows.map(r=>r.elapsed_us)
  }
}

export async function startProxy(binary, dir, log, limits) {
  const proc = spawn(binary, ['proxy', '--listen','127.0.0.1:0','--upstream',upstream,
    ...(limits.adaptive ? [] : ['--min-bytes',String(limits.min_bytes)]),'--max-bytes',String(limits.max_bytes),
    '--blob-dir',join(dir,'blobs'),'--log',log], {stdio:['ignore','pipe','ignore'],env:{PATH:'/usr/bin:/bin'}})
  const closed = new Promise(resolve => proc.once('close',resolve))
  const stop = () => { proc.kill(); return closed }
  const lines = createInterface({input:proc.stdout})
  const timer = setTimeout(stop, 8000)
  try {
    const [url] = await Promise.race([once(lines,'line'),once(proc,'error').then(()=>[]),closed.then(()=>[])])
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('Could not start proxy')
    return {base:url+'/v1', stop}
  } catch (e) { await stop(); throw e }
  finally { clearTimeout(timer); lines.close() }
}

export function settings(base, auth, catalog) {
  // Only the fixed provider and the loopback port printed by our child are used.
  return [
    'model_provider="openrouter"', 'model_catalog_json='+q(catalog),
    '[model_providers.openrouter]', 'name="OpenRouter"', 'base_url='+q(base),
    'wire_api="responses"', 'supports_websockets=false',
    '[model_providers.openrouter.auth]', 'command="/bin/cat"', 'args=['+q(auth)+']'
  ]
}

async function trial({codex, binary, auth, catalog, signal, limits}, fixture, arm) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'vif-proxy-eval-'))
  const work = join(dir,'work'), root = join(dir,'home'), temp = join(work,'.tmp')
  const log = join(dir,'usage.jsonl')
  let proxy
  try {
    for (const p of [work,temp,root,join(root,'config')]) mkdirSync(p,{mode:0o700})
    for (const [name, text] of Object.entries(fixture.files)) writeFileSync(join(work,name), text)
    if (arm === 'proxy') proxy = await startProxy(binary,dir,log,limits)
    let reproduced=false, reran=false
    const comparison = {
      observeItem(item) {
        if (fixture!==fixtures.repair || item.type!=='commandExecution') return
        const text=item.aggregatedOutput ?? ''
        if (item.exitCode===1 && /HTTP 500/.test(text) && /fail 1\b/.test(text)) reproduced=true
        if (reproduced && item.exitCode===0 && /pass 201\b/.test(text) && /fail 0\b/.test(text)) reran=true
      },
      provider:'openrouter', writeRoot:work, temp, active:()=>realpathSync(work)===work,
      path:[dirname(process.execPath),'/usr/bin','/bin','/opt/homebrew/bin'].join(':'),
      instructions:'Use the shell in this offline fixture. No network, installation or access to other workspaces. Use apply_patch for requested edits only.'
    }
    const effort = 'low'
    const ordinary = config(codex, binary, work, 'baseline', null, false, false, {effort,root,auth,comparison})
    const [provider,catalogFile,...section] = settings(proxy?.base ?? upstream, auth, catalog)
    writeFileSync(join(root,'config','config.toml'),[provider,catalogFile,ordinary,...section,''].join('\n'), {mode:0o600})
    let result
    await runSession({
      live:'baseline', baseline:true, codex, model, effort, work, root, signal, timeout:150, comparison,
      jobs:[fixture], prepare:f=>f.prompt, record(_,__,stats,elapsed) {
        const usage = stats.usage(elapsed)
        result = {...usage, responses:stats.responses, shell_calls:stats.calls.length,
          shell_bytes:size(stats.calls,'bytes'),
          ...(fixture===fixtures.repair ? {reproduced,reran} : {}),
          pass:usage.status==='completed' && fixture.verify(stats,work) && (fixture!==fixtures.repair || reran)}
      }
    })
    if (proxy) {
      const rows = existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)) : []
      result.proxy = proxyStats(rows)
      if (process.env.VIF_LOG && rows.length) publish(process.env.VIF_LOG,rows)
    }
    return result
  } finally {
    if (proxy) await proxy.stop()
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  }
}

function publish(path,rows) {
  const fd=openSync(path,F.O_WRONLY|F.O_CREAT|F.O_APPEND|F.O_NOFOLLOW|F.O_NONBLOCK,0o600)
  try {
    const st=fstatSync(fd)
    if(!st.isFile() || st.uid!==process.getuid() || st.mode&0o077) throw Error('Expected private usage log')
    for(const row of rows) appendFileSync(fd,q(row)+'\n')
  } finally { closeSync(fd) }
}

async function main() {
  if (!['--live','--probe'].includes(process.argv[2]) || !process.argv[3] || process.argv[3].startsWith('--') ||
      (process.argv.length!==4 && !(process.argv.length===5 && process.argv[4]==='--legacy-budgets')))
    throw Error('Paid trials: node eval/proxy_live.mjs --live PATH_TO_NEW_REPORT [--legacy-budgets] (or --probe for one proxied trial)')
  const limits = process.argv[4]==='--legacy-budgets' ? {min_bytes:1024,max_bytes:4096} : {adaptive:true,min_bytes:2048,max_bytes:3072}
  const out = resolve(process.argv[3])
  const codex = realpathSync(process.env.CODEX_BIN ?? execFileSync('/usr/bin/which',['codex'],{encoding:'utf8'}).trim())
  const binary = realpathSync(process.env.VIF_BIN ?? 'build/vif')
  if (!model || !process.env.OPENROUTER_KEY_FILE || !process.env.VIF_EVAL_CATALOG)
    throw Error('Set VIF_EVAL_MODEL, VIF_EVAL_CATALOG and OPENROUTER_KEY_FILE before using --live')
  const auth=realpathSync(process.env.OPENROUTER_KEY_FILE)
  const catalog=realpathSync(process.env.VIF_EVAL_CATALOG)
  const st=lstatSync(auth)
  if (!st.isFile() || st.uid!==process.getuid() || st.mode&0o077) throw Error('Expected private OpenRouter key file')
  if (!JSON.parse(readFileSync(catalog,'utf8')).models.some(m=>m.slug===model)) throw Error('Missing model in model catalog')
  const ac=new AbortController()
  for(const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>ac.abort())
  const report={model,limits,binary_sha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
    codex:execFileSync(codex,['--version'],{encoding:'utf8'}).trim(),
    vif:execFileSync(binary,['--version'],{encoding:'utf8'}).trim(),trials:[]}
  writeFileSync(out, q(report), {flag:'wx',mode:0o600})
  for(const [round,arms] of [['direct','proxy'],['proxy','direct']].entries()) {
    for(const [task,f] of Object.entries(fixtures)) for(const arm of arms) {
      if (ac.signal.aborted) {process.exitCode=130; return}
      if(process.argv[2]==='--probe' && arm!=='proxy') continue
      const row={task,round:round+1,arm,...await trial({codex,binary,auth,catalog,signal:ac.signal,limits}, f, arm)}
      report.trials.push(row)
      writeFileSync(out,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(row))
      if (!row.pass || !row.input_tokens || (arm==='proxy' && !row.proxy?.requests)) process.exitCode=1
      if (process.argv[2]==='--probe') return
    }
  }
}
if (process.argv[1]===fileURLToPath(import.meta.url)) await main()
