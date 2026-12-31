// Read-only dashboard projection. Neither raw rollouts nor arbitrary strings
// from the ledgers or benchmark files belong in a browser response.
import {closeSync, constants as F, fstatSync, openSync, readSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {safeCalls} from './live_calls.mjs'
import {preview, safeFolder} from './live_privacy.mjs'
import {efforts, modelLabel as model, reasons, skipStates} from './live_session.mjs'
import {summarize} from './live_table.mjs'
import {stepLabel,stepPath,stepRow,stepTotals,stepWindow} from './step_data.mjs'

const count = n => Number.isSafeInteger(n) && n >= 0
const timestamp = n => count(n) && n <= 8640000000000000
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const allowed = (v, options, fallback = 'unknown') => options.includes(v) ? v : fallback
const flags = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK | F.O_NOCTTY
const utf8 = new TextDecoder('utf-8', {fatal:true})

// Keep separate cursors so rotating one log never invalidates the other.
// Re-read a small overlap for copy-truncate followed by rapid appends.
function follow(path, limit, make) {
  const buffer = Buffer.alloc(64 * 1024)
  let state, last, offset, tail, line, discard
  function reset() {
    state = make()
    last = null
    offset = 0
    tail = line = Buffer.alloc(0)
    discard = false
  }
  reset()
  function accept(end) {
    if (discard || !line.length) return false
    let row
    try { row = JSON.parse(utf8.decode(line)) } catch { return false }
    if (record(row)) state.add(row,end-line.length)
    return true
  }
  function consume(chunk) {
    let cursor = 0
    while (cursor < chunk.length) {
      const newline = chunk.indexOf(10, cursor)
      const part = chunk.subarray(cursor, newline < 0 ? chunk.length : newline)
      if (line.length + part.length > limit) discard = true
      if (!discard) line = line.length ? Buffer.concat([line, part]) : Buffer.from(part)
      if (newline < 0) break
      accept(offset+newline)
      line = Buffer.alloc(0)
      discard = false
      cursor = newline + 1
    }
  }
  return () => {
    let fd
    try {
      fd = openSync(path, flags)
      const st = fstatSync(fd)
      if (!st.isFile()) { reset(); return state }
      if (last && (st.ino !== last.ino || st.dev !== last.dev || st.size < offset ||
          (st.size === offset && st.mtimeMs !== last.mtimeMs) ||
          readSync(fd,buffer,0,tail.length,offset-tail.length) !== tail.length ||
          !tail.equals(buffer.subarray(0,tail.length)))) reset()
      // Bound work per poll, even on huge or continuously growing logs.
      const end = Math.min(st.size, offset + 8*1024*1024)
      while (offset < end) {
        const n = readSync(fd,buffer,0,Math.min(buffer.length,end-offset),offset)
        if (!n) break
        const chunk = buffer.subarray(0,n)
        consume(chunk)
        offset += n
        tail = n >= 128 ? Buffer.from(chunk.subarray(-128)) : Buffer.concat([tail,chunk]).subarray(-128)
      }
      state.loading = offset < st.size
      // A complete final record can lack a newline. Do not count it again
      // when the writer adds its terminator on the next poll.
      if (!state.loading && accept(offset)) { discard = true; line = Buffer.alloc(0) }
      last = st
    } catch { reset() }
    finally { if (fd !== undefined) closeSync(fd) }
    return state
  }
}

const statuses = ['done','observing','pending','replaying','unused','failed',...skipStates,
  'timeout','error','cancelled','incomplete']
const armStatuses = ['completed','pending','running','missing_usage','invalid_config','unsafe_cwd',
  'cancelled','timeout','runner_failed','cleanup_failed','no_completion','turn_failed','spawn_failed',
  'rpc_failed','interactive_request','model_mismatch','sandbox_mismatch']

function arm(raw) {
  if (!record(raw)) return
  const calls = Array.isArray(raw.calls) ? raw.calls : raw.tool_calls
  const out = {status:allowed(raw.status,armStatuses), calls:safeCalls(Array.isArray(calls) ? calls : [])}
  if (raw.model) out.model=model(raw.model)
  for (const field of ['reason','fallback_reason']) if (reasons.includes(raw[field])) out[field]=raw[field]
  for (const k of ['wall_ms','llm_turns','input_tokens','cached_input_tokens','uncached_input_tokens',
    'output_tokens','vif_calls','shell_calls','web_calls','calls_omitted','edits','files_changed']) {
    if (count(raw[k])) out[k] = raw[k]
  }
  if (timestamp(raw.started_ms)) out.started_ms = raw.started_ms
  return out
}

// Rollups are saved sums of locally timed tool comparisons, not model runs.
// Project only their own measurements, even if a log contains extra fields.
function rollup(r) {
  if (r.status!=='done' || !/^[a-f0-9]{32}$/.test(r.id) || !timestamp(r.ts_ms) ||
      !count(r.step_count) || !r.step_count || !Array.isArray(r.step_ids) ||
      r.step_ids.length>Math.min(16,r.step_count) || new Set(r.step_ids).size!==r.step_ids.length ||
      !r.step_ids.every(id=>typeof id==='string' && /^[a-f0-9]{32}$/.test(id))) return
  const row={id:r.id,ts_ms:r.ts_ms,mode:'rollup',status:'done',preview:preview(r.preview),
    transport:allowed(r.transport,['cli','vif1','mcp','mixed']),step_count:r.step_count,step_ids:r.step_ids}
  for (const key of ['base','vif']) {
    const arm=r[key]
    if (!record(arm) || !Number.isFinite(arm.ms) || arm.ms<=0 || arm.ms>Number.MAX_SAFE_INTEGER ||
        !count(arm.bytes)) return
    row[key]={ms:arm.ms,bytes:arm.bytes}
  }
  if (reasons.includes(r.reason)) row.reason=r.reason
  if (safeFolder(r.cwd_name)) row.cwd_name=safeFolder(r.cwd_name)
  return row
}

function liveRow(r) {
  if (!record(r) || typeof r.id !== 'string' || !/^[a-f0-9-]{32,36}$/.test(r.id)) return
  if (r.mode==='rollup') return rollup(r)
  const row = {id:r.id, ts_ms:timestamp(r.ts_ms) ? r.ts_ms : null,
    preview:preview(r.preview),
    status:allowed(r.status,statuses,'incomplete'),
    transport:allowed(r.transport,['cli','mcp','mixed']), mode:allowed(r.mode,['watch','prompt']),
    model:model(r.model), effort:allowed(r.effort,efforts,null), base:arm(r.base), vif:arm(r.vif)}
  if(timestamp(r.rerun_ms))row.rerun_ms=r.rerun_ms
  if(r.replacement===true)row.replacement=true
  if (r.write===true) {
    row.write=true
    row.snapshot=allowed(r.snapshot,['current','turn_start'])
    if (typeof r.diff_match==='boolean') row.diff_match=r.diff_match
    if (row.diff_match===false && record(r.diff_counts)) {
      const {paths,content,modes}=r.diff_counts
      if ([paths,content,modes].every(count)) row.diff_counts={paths,content,modes}
    }
    if (Number.isFinite(r.clone_ms) && r.clone_ms>=0) row.clone_ms=r.clone_ms
    if (row.status==='done' && (row.snapshot==='unknown' || row.diff_match===undefined ||
        !count(row.base?.files_changed) || !count(row.vif?.files_changed))) row.status='incomplete'
  } else if (row.mode === 'watch') row.observed = allowed(r.observed,['base','vif'],'vif')
  if (reasons.includes(r.reason) || ['workspace_large','unsafe_cwd','clone_failed','cleanup_failed'].includes(r.reason))
    row.reason=r.reason
  const folder = safeFolder(r.cwd_name)
  if (folder) row.cwd_name = folder
  if (typeof r.answer_match === 'boolean') row.answer_match = r.answer_match
  if (['pending','replaying'].includes(row.status) && ['base','vif'].includes(r.active)) row.active = r.active
  if (row.status === 'done' && row.vif?.vif_calls === 0)
    row.status = row.observed === 'base' || row.write ? 'unused' : 'skipped (no vif)'
  if (row.status === 'done' && (row.ts_ms === null || row.vif?.web_calls || row.base?.web_calls ||
      (row.base?.shell_calls === 0 && !(row.write && (row.base.files_changed || row.base.edits))) ||
      !summarize([row]).pairs)) row.status = 'incomplete'
  return row
}

function paired(rows, benchmark = false) {
  const turns=benchmark ? rows : rows.filter(r=>r.mode!=='rollup')
  const summary = {...summarize(turns), total:turns.length, wins:0, ties:0, losses:0, pending:0,
    fallbacks:0,pass_base:benchmark ? 0 : null, pass_vif:benchmark ? 0 : null}
  for (const row of turns) {
    if (benchmark) {
      if (row.base?.pass) summary.pass_base++
      if (row.vif?.pass) summary.pass_vif++
    }
    if (['pending','replaying','observing'].includes(row.status)) summary.pending++
    if (row.status !== 'done') continue
    if (row.base?.fallback_reason || row.vif?.fallback_reason) summary.fallbacks++
    const ratio = row.base.wall_ms / row.vif.wall_ms
    if (ratio >= 1.05) summary.wins++
    else if (ratio < 0.95) summary.losses++
    else summary.ties++
  }
  if (!benchmark) {
    const writes=turns.filter(r=>r.write && r.status==='done')
    summary.write_pairs=writes.length
    summary.matching_diffs=writes.filter(r=>r.diff_match).length
    const edited=writes.filter(r=>r.base.files_changed && r.vif.files_changed)
    summary.both_edited=edited.length
    summary.identical_edits=edited.filter(r=>r.diff_match).length
  }
  // Bound each window independently. A burst of skips or a set of open
  // threads must never evict all scored comparisons before the UI filters.
  if (!benchmark) {
    let comparisons=0, skipped=0, observing=0, rollups=0
    rows=rows.filter(row=>{
      if (row.mode==='rollup') return ++rollups<=200
      if (row.status==='observing') return ++observing<=32
      if (['done','pending','replaying'].includes(row.status)) return ++comparisons<=200
      return ++skipped<=200
    })
  }
  return {rows,summary}
}

// Links can outlive the display window. Include at most one extra row and
// leave cached pages and totals unchanged.
function pin(page,id,lookup,key='rows') {
  if (!id || page[key].some(r=>r.id===id)) return page
  const row=lookup(id)
  return row?.id===id ? {...page,[key]:[...page[key],row]} : page
}

// Resolve against all retained IDs, not just the visible page.
// Full IDs stay constant-time. Only abbreviated links need a scan.
function linked(page,rows,id) {
  if (typeof id!=='string' || !id) return page
  if (rows.has(id)) return pin(page,id,key=>rows.get(key))
  let resolvedId
  if (/^[a-f0-9]{32}$/.test(id)) {
    const uuid=[id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join('-')
    if (rows.has(uuid)) resolvedId=uuid
  } else if (/^[a-f0-9]{8,31}$/.test(id)) {
    const first=id.slice(0,8)
    for (const key of rows.keys()) {
      if (!key.startsWith(first) || !key.replaceAll('-','').startsWith(id)) continue
      if (resolvedId) return {...page,ambiguous:true}
      resolvedId=key
    }
  }
  return resolvedId ? {...pin(page,resolvedId,key=>rows.get(key)),resolvedId} : page
}

function ledger(project=liveRow,totals=paired,limit=Infinity) {
  const rows = new Map()
  let cached,cachedSince,windowed=false
  // Bound the step index by latest occurrence, so a rerun of an older
  // step stays addressable. The append-only log remains the full history.
  function put(map,row) {
    if (map===rows || limit!==Infinity) map.delete(row.id)
    map.set(row.id,row)
    if (map.size<=limit) return false
    map.delete(map.keys().next().value)
    return true
  }
  return {
    add(raw) {
      const row = project(raw)
      if (!row) return
      if (put(rows,row)) windowed=true
      cached = null
    },
    get(id) { return rows.get(id) },
    snapshot(pending,id,since) {
      let all=rows, clipped=windowed
      for (const raw of pending) {
        const row = project(raw)
        if (!row) continue
        if (all===rows) all=new Map(rows)
        if (put(all,row)) clipped=true
      }
      // Resolve reruns and in-flight replacements first. Filter before the
      // display cap, and keep all IDs available to the separate link lookup.
      let result = all===rows && cachedSince===since && cached
      if (!result) {
        const stamp=r=>since ? r.rerun_ms ?? r.ts_ms : r.ts_ms
        let visible=[...all.values()]
        if (since) visible=visible.filter(r=>stamp(r)>=since)
        result=totals(visible.reverse().sort((a,b)=>stamp(b)-stamp(a)))
      }
      if (clipped) result.summary.windowed=true
      if (all===rows) { cached = result; cachedSince=since }
      return this.loading || !id ? result : linked(result,all,id)
    }
  }
}

const errors = ['invalid_args','query','unknown_tool','output_limit','timeout','subquery','web_url']
const proxyErrors = ['proxy','client_abort','client_timeout','upstream_3xx','upstream_4xx','upstream_5xx',
  'upstream_timeout','upstream_disconnect','upstream_network','upstream_error']
const filteredTools = ['run','filter','bypass']
const filterOps = ['git-status','git-log','git-diff','gh-pr-list','gh-pr-view','gh-pr-checks',
  'gh-issue-list','gh-issue-view','docker-ps','docker-logs','kubectl-get','kubectl-logs','passthrough','declarative',
  'git-add','git-commit','git-push','git-pull','git-fetch','git-branch',
  'git-show','git-stash','gh-run-list','gh-run-view','npm-install','pnpm-install',
  'yarn-install','bun-install','pip-install','uv-sync','uv-pip-install','npm-audit',
  'pnpm-audit','npm-outdated','cargo-build','cargo-test','cmake','make',
  'ninja','next-build','vite-build','webpack','turbo','docker-build',
  'docker-images','docker-compose-ps','docker-compose-logs','kubectl-describe','kubectl-events','kubectl-top',
  'terraform-plan','terraform-apply','aws','golangci-lint','go-build','go-vet',
  'biome','prettier','flake8','pylint','rubocop','rspec',
  'gradle','mvn','dotnet-build','dotnet-test','phpunit','prisma',
  'tsc','eslint','ruff','mypy','cargo-check','cargo-clippy',
  'pytest','go-test','jest','vitest','playwright']
const driftReasons = ['system_prompt_changed','tools_changed','early_message_mutated','volatile_prefix_token']
const shaperModes = ['off','terse','concise']
const shieldCategories = ['AWS','GITHUB','OPENAI','ANTHROPIC','STRIPE','SLACK','PEM','BEARER',
  'DATABASE','ASSIGNMENT','CREDENTIAL']
const validHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
function event(r,offset) {
  if (!record(r) || !timestamp(r.ts_ms) || !count(r.elapsed_us) || !count(r.input_bytes) || !count(r.output_bytes) ||
      typeof r.tool !== 'string' || [r.ok,r.truncated,r.cache_hit].some(b=>typeof b!=='boolean')) return
  const tool = allowed(r.tool,['code_query','web_query','run_check','proxy',...filteredTools])
  const op = filteredTools.includes(tool) ? allowed(r.op,filterOps) :
    tool === 'proxy' ? 'compress' : tool === 'web_query' ? 'fetch' : tool === 'run_check' ? 'check' : tool === 'code_query' ?
    allowed(r.op,['locate','pack','read','search','files','aggregate','trace','batch']) : 'unknown'
  const row={ts_ms:r.ts_ms, tool, op, elapsed_us:r.elapsed_us, input_bytes:r.input_bytes,
    output_bytes:r.output_bytes, ok:r.ok, truncated:r.truncated, cache_hit:r.cache_hit,
    error_kind:r.ok ? null : allowed(r.error_kind,errors)}
  // The append offset distinguishes identical events in the same millisecond.
  const digest=createHash('sha256').update(JSON.stringify(row))
  // Keep existing usage links stable. Only project numeric proxy counters
  // and a fixed vocabulary. Never surface a user prompt, tool or argument.
  if (tool==='proxy') {
    if (!count(r.replaced) || !count(r.cache_hits) || (r.ok && (r.cache_hits>r.replaced || r.output_bytes>r.input_bytes)) ||
        (r.tool_outputs!==undefined && (!count(r.tool_outputs) || r.replaced>r.tool_outputs))) return
    row.replaced=r.replaced
    row.cache_hits=r.cache_hits
    row.tool_outputs=r.tool_outputs??null
    // A null status means no upstream response. An absent status on a
    // legacy "proxy" failure gives no information about who failed.
    if (r.http_status===null || (count(r.http_status) && r.http_status>=200 && r.http_status<=599))
      row.http_status=r.http_status
    if (!r.ok) row.error_kind=allowed(r.error_kind,proxyErrors)
    if (driftReasons.includes(r.prefix_drift)) {
      row.prefix_drift=r.prefix_drift
      if (count(r.prefix_drift_offset)) row.prefix_drift_offset=r.prefix_drift_offset
    }
    if (shaperModes.includes(r.output_shaper_mode)) {
      row.output_shaper_mode=r.output_shaper_mode
      if (typeof r.output_shaper_holdout==='boolean') row.output_shaper_holdout=r.output_shaper_holdout
    }
    if (count(r.recalled_blobs) && count(r.recalled_bytes)) {
      row.recalled_blobs=r.recalled_blobs
      row.recalled_bytes=r.recalled_bytes
    }
    if (count(r.tools_raw_bytes) && r.tools_raw_bytes<=0xffffffff &&
        count(r.tools_sent_bytes) && r.tools_sent_bytes<=0xffffffff) {
      row.tools_raw_bytes=r.tools_raw_bytes
      row.tools_sent_bytes=r.tools_sent_bytes
      row.tools_saved_bytes=r.tools_raw_bytes-r.tools_sent_bytes
    }
    if (record(r.masked_secrets)) {
      row.masked_secrets={}
      for (const name of shieldCategories) {
        const n=r.masked_secrets[name]
        if (count(n)&&n>0) row.masked_secrets[name]=n
      }
    }
    for (const key of ['curl_code','retry_curl_code','post_bytes','prefix_bytes','suffix_bytes'])
      if (count(r[key]) && r[key]>0) row[key]=r[key]
    for (const key of ['ttft_ms','stream_ms','cost'])
      if (Number.isFinite(r[key]) && r[key]>=0 && r[key]<=Number.MAX_SAFE_INTEGER) row[key]=r[key]
    // Accept the proxy's normalized counters and both provider spellings.
    const input=r.input_tokens??r.prompt_tokens, output=r.output_tokens??r.completion_tokens
    const cached=r.input_tokens_details?.cached_tokens??r.cached_tokens??r.prompt_tokens_details?.cached_tokens
    if (count(input)) row.input_tokens=input
    if (count(output)) row.output_tokens=output
    if (count(cached) && cached<=row.input_tokens) row.cached_tokens=cached
    if (validHash(r.raw_sha256) && validHash(r.memo_sha256)) {
      // Bind the ID to the exact preview even if a log rotates under an open tab.
      digest.update(r.raw_sha256).update(r.memo_sha256)
      row.preview=true
    }
  }
  row.id='u-'+offset.toString(36)+'-'+digest.digest('hex').slice(0,20)
  return row
}

// Seek to a single older call without retaining a second, unbounded index.
function olderEvent(path,id,keysOnly=false) {
  const offset=parseInt(id.split('-')[1],36)
  if (!count(offset)) return
  let fd
  try {
    fd=openSync(path,flags)
    const st=fstatSync(fd)
    if (!st.isFile() || offset>=st.size) return
    const buf=Buffer.alloc(4098), prefix=Number(offset>0)
    const n=readSync(fd,buf,0,buf.length,offset-prefix)
    if (prefix && buf[0]!==10) return
    const line=buf.subarray(prefix,n)
    const end=line.indexOf(10)
    const bytes=end<0?line:line.subarray(0,end)
    if (bytes.length>4096) return
    const raw=JSON.parse(utf8.decode(bytes)), row=event(raw,offset)
    if (row?.id!==id) return
    if (!keysOnly) return row
    if (row.preview) return {raw_sha256:raw.raw_sha256,memo_sha256:raw.memo_sha256}
  } catch { return undefined }
  finally { if(fd!==undefined)closeSync(fd) }
}

export function previewKeys(usagePath,id) {
  if (typeof id==='string' && /^u-[0-9a-z]{1,11}-[a-f0-9]{20}$/.test(id))
    return olderEvent(usagePath,id,true)
}

function quantiles(histogram,calls) {
  const sorted = [...histogram].sort(([a],[b])=>a-b)
  const at = rank => {
    for (const [value,n] of sorted) if ((rank-=n)<=0) return value
    return null
  }
  return {median:calls ? (at(Math.ceil(calls/2)) + at(Math.floor(calls/2)+1))/2 : null,
    p95:at(Math.ceil(calls*0.95))}
}

function timings(histogram,calls) {
  const {median,p95}=quantiles(histogram,calls)
  return {median_ms:calls ? median/1000 : null, p95_ms:calls ? p95/1000 : null}
}

function outputGroup() {
  const histogram=new Map()
  let count=0,total=0
  return {
    add(n) {
      histogram.set(n,(histogram.get(n)||0)+1)
      count++
      total+=n
    },
    snapshot() {
      return {count,median:quantiles(histogram,count).median,mean:count ? total/count : null}
    }
  }
}

function usage(since) {
  const groups = new Map(), latency = new Map(), rows = []
  // Keep proxy requests visible in Live even after a burst of tool calls
  // fills the separate feed. Both windows reference the same safe projection.
  const proxyRows = []
  const totals = {calls:0,input_bytes:0,output_bytes:0,errors:0,truncated:0,cache_hits:0}
  const overhead = new Map(), proxy = {calls:0,errors:0,input_bytes:0,output_bytes:0,
    elapsed_us:0,cache_hits:0,replaced:0,tool_outputs:0}
  const ttft=new Map()
  const shaped=outputGroup(),holdout=outputGroup()
  let ttftSamples=0, cacheSamples=0, inputTokens=0, cachedTokens=0, costSamples=0, cost=0
  let reportedInput=0
  let cached, seen=0
  return {
    add(raw,offset) {
      if (since && (!timestamp(raw.ts_ms) || raw.ts_ms<since)) return
      const r = event(raw,offset)
      if (!r) return
      const {tool,op,elapsed_us} = r
      rows[seen++ % 500] = r
      cached = null
      if (tool==='proxy') {
        proxyRows[proxy.calls % 200] = r
        proxy.calls++
        proxy.elapsed_us+=elapsed_us
        overhead.set(elapsed_us,(overhead.get(elapsed_us)||0)+1)
        // Request-side diagnostics apply even when the upstream rejects a request.
        if (r.prefix_drift) {
          const reasons=proxy.prefix_drift??={}
          reasons[r.prefix_drift]=(reasons[r.prefix_drift]||0)+1
        }
        if (r.recalled_blobs!==undefined) {
          proxy.recalled_blobs=(proxy.recalled_blobs??0)+r.recalled_blobs
          proxy.recalled_bytes=(proxy.recalled_bytes??0)+r.recalled_bytes
        }
        if (r.masked_secrets) {
          const counts=proxy.masked_secrets??={}
          for (const [name,n] of Object.entries(r.masked_secrets)) counts[name]=(counts[name]??0)+n
        }
        if (r.output_shaper_mode) {
          const modes=proxy.output_shaper_modes??={}
          modes[r.output_shaper_mode]=(modes[r.output_shaper_mode]||0)+1
          if (r.output_shaper_holdout!==undefined)
            proxy.output_shaper_holdouts=(proxy.output_shaper_holdouts||0)+Number(r.output_shaper_holdout)
        }
        // A failed request can include partial transfers or an upstream
        // rejection. Exclude those bytes from completed-request savings.
        if (!r.ok) {
          proxy.errors++
          const counts=proxy.failures??={upstream:0,client:0,local:0,unknown:0}
          if (r.error_kind.startsWith('upstream_')) counts.upstream++
          else if (r.error_kind.startsWith('client_')) counts.client++
          else if (r.error_kind==='proxy' && r.http_status!==undefined) counts.local++
          else counts.unknown++
          return
        }
        if (r.output_shaper_mode && r.output_shaper_mode!=='off' &&
            r.output_shaper_holdout!==undefined && r.output_tokens!==undefined)
          (r.output_shaper_holdout ? holdout : shaped).add(r.output_tokens)
        // The blended rate includes reported inputs even without cache data.
        // Keep the cache denominator limited to paired observations.
        reportedInput+=r.input_tokens??0
        if (r.input_tokens>0 && r.cached_tokens!==undefined) {
          inputTokens+=r.input_tokens
          cachedTokens+=r.cached_tokens
          cacheSamples++
        }
        if (r.ttft_ms!==undefined) {
          const us=r.ttft_ms*1000
          ttft.set(us,(ttft.get(us)||0)+1)
          ttftSamples++
        }
        if (r.cost!==undefined) { cost+=r.cost; costSamples++ }
        // Count tools[] separately from compressed tool outputs.
        if (r.tools_raw_bytes!==undefined) {
          proxy.tools_samples=(proxy.tools_samples??0)+1
          for (const key of ['tools_raw_bytes','tools_sent_bytes','tools_saved_bytes'])
            proxy[key]=(proxy[key]??0)+r[key]
        }
        for (const key of ['input_bytes','output_bytes','cache_hits','replaced']) proxy[key]+=r[key]
        if (r.tool_outputs===null) proxy.tool_outputs=null
        else if (proxy.tool_outputs!==null) proxy.tool_outputs+=r.tool_outputs
        return
      }
      const key = tool+':'+op
      if (!groups.has(key)) groups.set(key,{tool,op,calls:0})
      groups.get(key).calls++
      latency.set(elapsed_us, (latency.get(elapsed_us) || 0)+1)
      totals.calls++
      totals.input_bytes += r.input_bytes
      totals.output_bytes += r.output_bytes
      totals.errors += Number(!r.ok)
      totals.truncated += Number(r.truncated)
      totals.cache_hits += Number(r.cache_hit)
    },
    snapshot() {
      if (cached) return cached
      const {calls,input_bytes,output_bytes} = totals
      const summary = {...totals, compression:output_bytes ? input_bytes/output_bytes : null,
        tokens_saved:Math.round((input_bytes-output_bytes)/4),
        ...timings(latency,calls),
        groups:Array.from(groups.values(), g=>({...g})).sort((a,b)=>b.calls-a.calls)}
      const recent=(ring,n)=>ring.map((_,i)=>ring[(n-1-i)%ring.length])
      cached = {summary,rows:recent(rows,seen),proxyRows:recent(proxyRows,proxy.calls).sort((a,b)=>b.ts_ms-a.ts_ms)}
      if (proxy.calls) cached.proxy={...proxy,...timings(overhead,proxy.calls),
        output_shaper_tokens:{shaped:shaped.snapshot(),holdout:holdout.snapshot()},
        tokens_saved:Math.round((proxy.input_bytes-proxy.output_bytes)/4)}
      for (const key of ['failures','prefix_drift','output_shaper_modes','masked_secrets'])
        if (proxy[key]) cached.proxy[key]={...proxy[key]}
      if (cacheSamples) Object.assign(cached.proxy,{provider_cache_pct:100*cachedTokens/inputTokens,
        cache_samples:cacheSamples,cached_tokens:cachedTokens,input_tokens:inputTokens})
      if (reportedInput) cached.proxy.reported_input_tokens=reportedInput
      if (ttftSamples) Object.assign(cached.proxy,{median_ttft_ms:timings(ttft,ttftSamples).median_ms,ttft_samples:ttftSamples})
      if (costSamples) Object.assign(cached.proxy,{cost,cost_samples:costSamples})
      return cached
    }
  }
}

const tasks = new Map([
  ['pdf','PDF default'],['repo','Repository trace'],['incidents','Incident triage'],
  ['manual','Manual lookup'],['http','Multi-page docs'],['code','Code exploration'],
  ['web','API and docs'],['logs','Log analysis'],['check','Failing tests']
])

function benchmark(id,label,file,armName) {
  let fd
  try {
    fd = openSync(new URL(file,import.meta.url),flags)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 1024*1024) return
    const buf = Buffer.alloc(stat.size)
    if (readSync(fd,buf,0,buf.length,0) !== buf.length) return
    const source = JSON.parse(utf8.decode(buf))
    if (!source?.complete || !Array.isArray(source.runs) || source.runs.length > 2000) return
    const rows = new Map()
    const started = Date.parse(source.started)
    for (const run of source.runs) {
      if (!record(run) || !tasks.has(run.task) || !['cold','warm'].includes(run.mode) ||
          !count(run.round) || !run.round || !['baseline',armName].includes(run.arm)) continue
      const key = [id,run.mode,run.round,run.task].join('-')
      if (!rows.has(key)) rows.set(key,{id:key,mode:'benchmark',transport:id,
        task:run.task, round:run.round, session:run.mode, preview:tasks.get(run.task),
        model:model(source.model),effort:allowed(source.effort,efforts,null),ts_ms:timestamp(started)?started:null})
      const a = arm(run)
      const good = a.calls.filter(c=>c.ok)
      a.vif_calls = good.filter(c=>c.kind==='vif').length
      a.shell_calls = good.filter(c=>c.kind==='shell').length
      a.web_calls = good.filter(c=>c.op==='web' || c.op==='web_query').length
      a.pass = run.pass === true
      rows.get(key)[run.arm === 'baseline' ? 'base' : 'vif'] = a
    }
    for (const row of rows.values()) {
      row.status = 'done'
      if (!summarize([row]).pairs) row.status = 'incomplete'
      row.pass = !!(row.base?.pass && row.vif?.pass)
    }
    return {id,label,...paired([...rows.values()],true)}
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function createState({usagePath, abPath}) {
  // Usage keeps only the last 500 details, so a browser-side filter could
  // lose calls. Keep one extra incremental cursor per recent cutoff, bounded
  // even if clients repeatedly reset their views.
  const readUsage = follow(usagePath,4096,usage), windows=new Map()
  function usageSince(since) {
    if (!since) return readUsage()
    let get=windows.get(since)
    if (!get) get=follow(usagePath,4096,()=>usage(since))
    windows.delete(since)
    windows.set(since,get)
    if (windows.size>2) windows.delete(windows.keys().next().value)
    return get()
  }
  const readLedger = follow(abPath,16*1024,ledger)
  const readSteps = follow(abPath?stepPath(abPath):'',4096,()=>ledger(stepRow,stepTotals,stepWindow))
  // These are separate paired studies with different tasks and baselines.
  const benchmarks = [
    benchmark('cli','CLI · paired','./benchmarks/cli.json','cli'),
    benchmark('mcp','MCP · paired','./benchmarks/mcp.json','mcp')
  ].filter(Boolean)
  return (pendingRows = [], pendingSteps = [], focus={}) => {
    const since=timestamp(focus.since)?focus.since:0
    const a = readLedger(), u = usageSince(since), s = readSteps()
    const target=tab=>focus.tab===tab?focus.id:null
    const liveId=target('live')
    const proxyId=typeof liveId==='string' && liveId.startsWith('u-') ? liveId : null
    const live=a.snapshot(pendingRows,proxyId?null:liveId,since)
    const feed=proxyId ? pin(u.snapshot(),proxyId,id=>{
      const row=olderEvent(usagePath,id)
      return row?.tool==='proxy' ? row : undefined
    },'proxyRows') : pin(u.snapshot(),target('usage'),id=>olderEvent(usagePath,id))
    // Resolve legacy labels from the retained step index, even if the
    // step itself falls outside the page or the current time filter.
    const rows=live.rows.map(row=>{
      if (row.mode!=='rollup' || row.preview!=='Preview unavailable') return row
      const step=row.step_ids.map(id=>s.get(id)).find(r=>r && (!r.turn_id || r.turn_id===row.id))
      return {...row,preview:stepLabel(step,row.step_count,row.cwd_name)}
    })
    return {live:{...live,rows,loading:!!a.loading},
      steps:{...s.snapshot(pendingSteps,target('steps'),since),loading:!!s.loading},
      usage:{...feed,loading:!!u.loading},benchmarks}
  }
}
