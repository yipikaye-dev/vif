// Opt-in only. A model replay duplicates a prompt, never a recorded action.
import {isUtf8} from 'node:buffer'
import {randomUUID} from 'node:crypto'
import {accessSync, closeSync, constants as F, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {efforts, modelLabel, validModel, reasons} from './live_session.mjs'
import {Watcher} from './live_watch.mjs'
import {withClones} from './write_clone.mjs'
import {blockedWrite,Captures} from './write_capture.mjs'
import {Steps} from './live_steps.mjs'
import {stepLabel,stepPath,stepWindow} from './step_data.mjs'
import {matchesPreview,preview,safeFolder,validPromptText} from './live_privacy.mjs'
import {safeCalls, answerMatch} from './live_calls.mjs'
export {preview} from './live_privacy.mjs'
import {runArm} from './live_runner.mjs'
import {renderTable, summarize} from './live_table.mjs'

const help = [
  'node eval/live_ab.mjs --watch [--backfill N] [--step-transport vif1|cli] [--ui [--port 4173] [--open]]',
  'node eval/live_ab.mjs --ui [--port 4173] [--open]  (view only, no model calls)',
  'node eval/live_ab.mjs --prompt "question" [--mode cli|mcp] [--cwd DIR] [--model MODEL] [--effort low]',
  'Watch compares shell reads and vif queries. Local steps use VIF1 with CLI fallback.',
  'Set VIF_STEP_TRANSPORT=cli or --step-transport cli to spawn the CLI for every step.',
  'Live steps also measure generated read-only counterparts, including public GETs, in steps.jsonl.',
  'VIF_AB_LOG overrides ab.jsonl next to VIF_LOG (default ~/.local/state/vif/ab.jsonl).',
  'Use --color or --no-color to override automatic terminal colors in either mode.',
  'Watch and prompt modes spend real Codex tokens. Use only with trusted, non-sensitive prompts.',
  'Local coding turns get two isolated writable copies. Tools are offline. 120 s per arm. Ctrl-C stops.'
].join('\n')

export function ledgerPath(env = process.env) {
  if (env.VIF_AB_LOG) return resolve(env.VIF_AB_LOG)
  const dir = env.VIF_LOG ? dirname(resolve(env.VIF_LOG)) : join(env.HOME || homedir(), '.local/state/vif')
  return join(dir, 'ab.jsonl')
}

function stale() { throw Object.assign(Error('Ledger changed'),{code:'STALE'}) }

function clearable(row) {
  return !row.active && [undefined,'watch','prompt'].includes(row.mode) &&
    ['base','vif'].every(side=>!['running','pending'].includes(row[side]?.status)) &&
    (['unused','incomplete','failed','timeout','error','cancelled'].includes(row.status) ||
      /^skipped(?: \([^)]+\))?$/.test(row.status))
}

// Remember byte boundaries so a cleanup never reserializes other records
// or rewrites corrupted/unknown lines (including non-UTF8 fragments).
function* records(bytes) {
  for (let start=0,end; start<bytes.length; start=end) {
    const nl=bytes.indexOf(10,start)
    end=nl<0 ? bytes.length : nl+1
    const line=bytes.subarray(start,end)
    if (!isUtf8(line)) continue
    let row
    try { row=JSON.parse(line.toString()) } catch { continue }
    if (typeof row?.id==='string' && /^[a-f0-9-]{32,36}$/.test(row.id)) yield {row,start,end}
  }
}

function privateStats(fd) {
  const s=fstatSync(fd)
  if (!s.isFile() || s.nlink!==1 || s.uid!==process.getuid() || (s.mode & 0o077)) throw Error()
  return s
}
function privateFile(path,flags=F.O_CREAT) {
  const fd=openSync(path,F.O_RDWR|F.O_APPEND|F.O_NOFOLLOW|F.O_NONBLOCK|flags,0o600)
  try { privateStats(fd); return fd }
  catch (e) { closeSync(fd); throw e }
}

// Steps can arrive by the thousand. Scan backwards by complete lines on
// startup until we have enough distinct IDs, including any late reruns.
function recentRows(fd,capacity) {
  const latest=new Map()
  let end=fstatSync(fd).size,tail=Buffer.alloc(0)
  while (end>0 && latest.size<capacity) {
    const start=Math.max(0,end-65536)
    const buf=Buffer.alloc(end-start)
    if (readSync(fd,buf,0,buf.length,start)!==buf.length) stale()
    const bytes=Buffer.concat([buf,tail])
    const offset=start===0?0:bytes.indexOf(10)+1
    tail=bytes.subarray(0,offset)
    for (const {row} of [...records(bytes.subarray(offset))].reverse()) {
      if (!latest.has(row.id)) latest.set(row.id,row)
      if (latest.size===capacity) break
    }
    end=start
  }
  return new Map([...latest].reverse())
}

export class Ledger {
  constructor(path = ledgerPath(),capacity=Infinity) {
    this.path = resolve(path)
    mkdirSync(dirname(this.path),{recursive:true,mode:0o700})
    this.fd = privateFile(this.path)
    this.capacity=capacity
    this.rows = new Map()
    try {
      if (capacity!==Infinity) this.rows=recentRows(this.fd,capacity)
      else for (const {row} of records(readFileSync(this.fd))) this.rows.set(row.id,row)
    } catch (e) { this.close(); throw e }
  }
  // A separate one-shot process can still hold the old append descriptor
  // during a watcher cleanup. Serialize writers and reopen after rotation.
  #locked(fn) {
    const lock=this.path+'.lock'
    let guard
    for (let n=0; ; n++) {
      try { guard=openSync(lock,'wx',0o600); break }
      catch (e) {
        if (e.code!=='EEXIST') throw e
        if (n>=100) stale()
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5)
      }
    }
    try { return fn() }
    finally { closeSync(guard); unlinkSync(lock) }
  }
  #write(line) {
    this.#locked(()=>{
      const s=fstatSync(this.fd), current=lstatSync(this.path)
      if (s.ino!==current.ino || s.dev!==current.dev) {
        const next=privateFile(this.path,0)
        closeSync(this.fd)
        this.fd=next
      }
      // Leave interrupted records byte-for-byte intact until another row
      // actually needs a separator. This also keeps the backup exact.
      const {size}=privateStats(this.fd)
      if (size) {
        const last=Buffer.alloc(1)
        if (readSync(this.fd,last,0,1,size-1)!==1) stale()
        if (last[0]!==10) line='\n'+line
      }
      if (writeSync(this.fd,line)!==Buffer.byteLength(line)) throw Error()
    })
  }
  append(row) {
    // Keep each pair readable by the native stats tailer (4096 bytes).
    let line = JSON.stringify(row)+'\n'
    while (Buffer.byteLength(line) > 4096) {
      const arm = (row.vif?.calls?.length || 0) > (row.base?.calls?.length || 0) ? row.vif : row.base
      if (!arm?.calls?.length) throw Error('Oversized ledger metadata')
      arm.calls.pop()
      arm.calls_omitted = (arm.calls_omitted || 0) + 1
      line = JSON.stringify(row)+'\n'
    }
    this.#write(line)
    if (this.capacity!==Infinity) this.rows.delete(row.id)
    this.rows.set(row.id,row)
    if (this.rows.size>this.capacity) this.rows.delete(this.rows.keys().next().value)
  }
  clear(ids) {
    this.#locked(()=>{
      const source=fstatSync(this.fd,{bigint:true})
      const unchanged=()=>{
        const s=lstatSync(this.path,{bigint:true})
        if (['dev','ino','size','mtimeNs','ctimeNs'].some(k=>s[k]!==source[k])) stale()
      }
      unchanged()
      const input=privateFile(this.path,0)
      let bytes
      try { bytes=readFileSync(input) } finally { closeSync(input) }
      const dead=[], restored=new Map(), latest=new Map()
      for (const record of records(bytes)) {
        const {row}=record
        latest.set(row.id,row)
        if (!ids.has(row.id)) continue
        if (row.status==='done') restored.set(row.id,record)
        else if (clearable(row)) dead.push(record)
      }
      // Pending jobs only overlay the disk row in memory. Refuse a changed
      // set of final rows from another process, even with the same count.
      let changed=false
      for (const id of ids) {
        if (JSON.stringify(latest.get(id))!==JSON.stringify(this.rows.get(id))) {
          if (latest.has(id)) this.rows.set(id,latest.get(id))
          else this.rows.delete(id)
          changed=true
        }
      }
      for (const [id,row] of latest) {
        if (ids.has(id) || !clearable(row) || ['pending','replaying','observing'].includes(this.rows.get(id)?.status)) continue
        this.rows.set(id,row)
        changed=true
      }
      if (changed) stale()
      const kept=[]
      let offset=0
      for (const {start,end,row} of dead) {
        if (start<(restored.get(row.id)?.end ?? 0)) continue
        kept.push(bytes.subarray(offset,start))
        offset=end
      }
      kept.push(bytes.subarray(offset))
      const prefix=this.path+'.'+randomUUID()
      const temp=prefix+'.tmp'
      const next=privateFile(temp,F.O_CREAT|F.O_EXCL)
      try {
        writeFileSync(next,Buffer.concat(kept))
        fsyncSync(next)
        const backup=privateFile(prefix+'.bak',F.O_CREAT|F.O_EXCL)
        try { writeFileSync(backup,bytes); fsyncSync(backup) } finally { closeSync(backup) }
        unchanged()
        renameSync(temp,this.path)
      } catch (e) { closeSync(next); unlinkSync(temp); throw e }
      const old=this.fd
      this.fd=next
      closeSync(old)
      for (const id of ids) {
        if (restored.has(id)) this.rows.set(id,restored.get(id).row)
        else this.rows.delete(id)
      }
    })
  }
  close() { closeSync(this.fd) }
}

const statuses = new Set(['completed','missing_usage','invalid_config','unsafe_cwd','cancelled',
  'timeout','runner_failed','cleanup_failed','no_completion','turn_failed','spawn_failed',
  'rpc_failed','interactive_request','model_mismatch','sandbox_mismatch'])
function metrics(arm) {
  const result = {status:statuses.has(arm?.status) ? arm.status : 'runner_failed'}
  if (arm?.model) result.model=modelLabel(arm.model)
  for (const field of ['reason','fallback_reason']) if (reasons.includes(arm?.[field])) result[field]=arm[field]
  for (const key of ['wall_ms','llm_turns','input_tokens','cached_input_tokens','uncached_input_tokens',
    'output_tokens','vif_calls','shell_calls','web_calls','calls_omitted','edits']) {
    if (Number.isSafeInteger(arm?.[key]) && arm[key] >= 0) result[key] = arm[key]
  }
  if (Array.isArray(arm?.calls)) {
    result.calls = safeCalls(arm.calls)
    if (arm.calls.length > result.calls.length)
      result.calls_omitted = (result.calls_omitted || 0) + arm.calls.length-result.calls.length
  }
  return result
}

function outcome(row) {
  const states = [row.base?.status,row.vif?.status]
  if (states.includes('cancelled')) return 'cancelled'
  if (states.includes('timeout')) return 'timeout'
  if (states.some(s => s !== 'completed')) return 'error'
  // The shell sandbox has no network. Never count web access or a no-op
  // model answer as a comparable local retrieval.
  if (row.base.web_calls || row.vif.web_calls) return 'incomplete'
  if (!row.vif.vif_calls) return 'unused'
  if (!(row.base.shell_calls || row.write && (row.base.files_changed || row.base.edits))) return 'incomplete'
  if (row.write && row.base.model && row.vif.model && row.base.model!==row.vif.model) return 'incomplete'
  return summarize([{...row,status:'done'}]).pairs ? 'done' : 'incomplete'
}

// An older ledger can contain partial rows, unsupported models or blocked
// turns. A replacement prompt cannot turn one of those into an eligible job.
function rerunnable(row) {
  return row && /^[a-f0-9-]{32,36}$/.test(row.id) &&
    ['prompt','watch'].includes(row.mode) && ['done','unused','incomplete','timeout','error','cancelled'].includes(row.status) &&
    !row.active && !row.reason && Number.isSafeInteger(row.ts_ms) && row.ts_ms>=0 &&
    modelLabel(row.model)!=='other' && efforts.includes(row.effort) &&
    ['cli','mcp','mixed'].includes(row.transport) && (row.write===undefined || typeof row.write==='boolean') &&
    (!row.write || row.transport==='cli') && validPromptText(row.preview) && preview(row.preview)===row.preview &&
    ![row.base,row.vif].some(a=>['running','unsafe_cwd','sandbox_mismatch','invalid_config',
      'cleanup_failed','interactive_request'].includes(a?.status))
}

function replayInput(row,prompt,cwd) {
  return typeof cwd==='string' && cwd.length<=4096 && isAbsolute(cwd) && !/[\x00-\x1f\x7f]/.test(cwd) &&
    (!row.cwd_name || safeFolder(basename(cwd))===row.cwd_name) &&
    typeof prompt==='string' && !/^\s*(?:\.{3}|…)\s*$/.test(prompt) &&
    matchesPreview(prompt,row.preview) && (!row.write || !blockedWrite(prompt))
}

// One FIFO for both modes. Rows store bounded prompt previews and call metadata.
export class Monitor {
  // Keep only the last 64 eligible inputs in this process. Never retain
  // rollouts, answers, snapshots or the prior arm's measurements here.
  #prompts = new Map()
  constructor(ledger, options, draw = () => {}, run = runArm) {
    this.ledger = ledger
    this.options = options
    this.draw = draw
    this.run = run
    this.queue = []
    this.observing = []
    this.oneShots = [...ledger.rows.values()].filter(r => r.mode === 'prompt').length
    this.writePairs = [...ledger.rows.values()].filter(r=>r.write && r.order).length
    options.signal?.addEventListener('abort',()=>this.#prompts.clear(),{once:true})
  }
  clearableCount() {
    let count=0
    for (const row of this.ledger.rows.values()) if (clearable(row)) count++
    return count
  }
  clearSkipped(expectedCount) {
    const ids=new Set()
    for (const row of this.ledger.rows.values()) if (clearable(row)) ids.add(row.id)
    if (ids.size!==expectedCount || this.options.signal?.aborted) stale()
    if (!ids.size) return 0
    this.ledger.clear(ids)
    for (const id of ids) this.#prompts.delete(id)
    this.draw()
    return ids.size
  }
  #remember(row,{prompt,cwd,watch,provider}) {
    this.#prompts.delete(row.id)
    if (this.options.signal?.aborted || !rerunnable(row) || !replayInput(row,prompt,cwd)) return
    this.#prompts.set(row.id,{prompt,cwd,watch,provider:provider==='openai'?'openai':'other'})
    if (this.#prompts.size>64) this.#prompts.delete(this.#prompts.keys().next().value)
  }
  canRerun(id) {
    return !this.options.signal?.aborted && this.#prompts.has(id) && !!rerunnable(this.ledger.rows.get(id))
  }
  canReplace(id) {
    return !this.options.signal?.aborted && !this.#prompts.has(id) && !!rerunnable(this.ledger.rows.get(id))
  }
  rerun(id,replacement) {
    if (this.queue.length>=8 || !(replacement===undefined ? this.canRerun(id) : this.canReplace(id))) return
    const prior = this.ledger.rows.get(id)
    const cached = this.#prompts.get(id)
    if (!cached && (!replacement || typeof replacement!=='object' || Array.isArray(replacement) ||
        Object.keys(replacement).length!==2 || !Object.hasOwn(replacement,'cwd') || !Object.hasOwn(replacement,'prompt') ||
        typeof replacement.prompt!=='string' ||
        (replacement.prompt===prior.preview && /(?:\.{3}|…)$/.test(replacement.prompt)))) return
    const {prompt,cwd}=cached ?? replacement
    if (!replayInput(prior,prompt,cwd)) return
    const fallback=[prior.base,prior.vif].map(a=>a?.fallback_reason).filter(reason=>reasons.includes(reason))
    const external=fallback.includes('provider_unsupported')
    const watch=cached?.watch ?? (prior.mode==='watch' || fallback.length>0)
    const provider=cached?.provider ?? (external?'other':'openai')
    // No observed side or turn-start snapshot is reusable. Two cold arms
    // measure the same current tree, using CLI for a mixed observation.
    return this.#schedule({id,ts_ms:prior.ts_ms,prompt,cwd,model:prior.model,effort:prior.effort,
      transport:prior.transport==='mixed'?'cli':prior.transport,write:prior.write},
      {prior,watch,provider,replacement:!cached || prior.replacement===true})
  }
  observingLabel(t) {
    const label=preview(t.prompt ?? t.openingPreview)
    if (label!=='Preview unavailable') return label
    const reads=new Map()
    if (this.steps) {
      for (const rows of [this.steps.ledger.rows,this.steps.pending]) {
        for (const step of rows.values()) {
          if (step.turn_id===t.id && ['pending','replaying','done'].includes(step.status))
            reads.set(step.id,step)
        }
      }
    }
    const call=safeCalls(t[t.observed]?.calls).find(c=>c.op)
    const fallback=call ? (call.kind==='vif'?'vif ':'')+call.op : 'Active turn'
    return stepLabel(reads.values().next().value,reads.size,t.cwd && basename(t.cwd),fallback)
  }
  observe(turns) {
    this.observing = turns.filter(t=>!this.ledger.rows.has(t.id) &&
      (t.write || t[t.observed]?.calls?.length)).map(t=>({
      id:t.id, ts_ms:t.ts_ms, preview:this.observingLabel(t), status:'observing', mode:'watch',
      model:modelLabel(t.model), effort:efforts.includes(t.effort)?t.effort:null,
      observed:t.observed,transport:t.transport,...(t.write?{write:true}:{}),
      [t.observed]:{status:'running',started_ms:t.started_ms,calls:safeCalls(t[t.observed]?.calls)}
    }))
  }
  // A remote action must never become an offline replay of the whole prompt.
  // Wait for just the reads already queued at turn completion. Multiple active
  // sessions can interleave, so join by the hashed turn ID, never by time.
  finishSteps(row) {
    const {steps,ledger}=this
    if (!steps) return
    const finish=()=>{
      if (ledger.rows.has(row.id)) return
      const base={ms:0,bytes:0},vif={ms:0,bytes:0},step_ids=[]
      const transports=new Set()
      let step_count=0
      for (const step of steps.ledger.rows.values()) {
        if (step.turn_id!==row.id || step.status!=='done') continue
        if (!['vif','base'].every(k=>Number.isFinite(step[k]?.ms) && step[k].ms>0 &&
            Number.isSafeInteger(step[k].bytes) && step[k].bytes>=0)) continue
        for (const [k,total] of Object.entries({base,vif})) {
          total.ms+=step[k].ms
          total.bytes+=step[k].bytes
        }
        step_count++
        transports.add(step.transport)
        if (step_ids.length<16) step_ids.push(step.id)
      }
      if (!step_count) return
      const label=row.preview==='Preview unavailable'
        ? stepLabel(steps.ledger.rows.get(step_ids[0]),step_count,row.cwd_name) : row.preview
      // Freeze the transport with these timings, even if a step is rerun later.
      const transport=transports.size>1?'mixed':([...transports][0]??row.transport)
      ledger.append({id:row.id,ts_ms:row.ts_ms,mode:'rollup',status:'done',preview:label,
        transport,reason:row.reason,step_count,step_ids,base,vif})
      this.draw()
    }
    if (steps.pending.size) steps.idle=steps.idle.then(finish).catch(()=>{
      console.error('Could not record a step summary.')
    })
    else finish()
  }
  enqueue(turn) {
    const previous = this.ledger.rows.get(turn.id)
    // Old watcher builds could record a skipped shell-only turn. An explicit
    // backfill can now pair it. Never rerun an already attempted pair.
    if (previous && !(turn.base && previous.mode === 'watch' && !previous.base &&
       previous.status === 'skipped (no vif)')) {
      turn.snapshot?.dispose()
      return
    }
    return this.#schedule(turn)
  }
  #schedule(turn,rerun) {
    const {id,ts_ms,prompt,cwd,model,effort,vif,base,skip} = turn
    const write=turn.write===true
    // The session guard has examined every action of a watched turn. Its
    // prompt can mention a remote command as a warning or a test fixture.
    // A manual request has no audited action stream, so check the text.
    const blocked=write && !turn.observed && blockedWrite(prompt,cwd)
    const label = preview(prompt ?? turn.openingPreview)
    const invalid=!validPromptText(prompt)
    const status = skip || (invalid ? 'skipped (context)' : blocked?'skipped (write)':'pending')
    const watched=!!(base || vif || turn.observed)
    const observed = write ? undefined : base ? 'base' : vif ? 'vif' : undefined
    const transport = write || base ? 'cli' : ['cli','mcp','mixed'].includes(turn.transport) ? turn.transport : 'mcp'
    const row = {id,ts_ms,preview:label,status,mode:watched ? 'watch' : 'prompt',transport,observed,
      cwd_name:cwd ? safeFolder(basename(cwd)) : undefined,
      model:modelLabel(model),
      effort:efforts.includes(effort) ? effort : null}
    if (rerun) {
      row.rerun_ms=Date.now()
      if (rerun.replacement) row.replacement=true
    }
    if (reasons.includes(turn.reason)) row.reason=turn.reason
    if (invalid && !skip) row.reason='missing_prompt'
    if (write) {
      row.write=true
      if (blocked && !skip && !invalid) row.reason=blocked
      if (status==='pending') {
        // A slow model must not accumulate unbounded private snapshots.
        if (turn.snapshot && this.queue.filter(job=>job.snapshot).length>=4) {
          turn.snapshot.dispose()
          delete turn.snapshot
        }
        row.snapshot=turn.snapshot?'turn_start':'current'
        row.order=this.writePairs++ % 2 ? 'vif-first':'baseline-first'
      }
    } else if (observed) row[observed] = metrics(turn[observed])
    else row.order = this.oneShots++ % 2 ? 'vif-first' : 'baseline-first'
    if (watched && (status!=='pending' || (!write && (base||vif)?.web_calls))) {
      turn.snapshot?.dispose()
      if (!row.reason && status==='pending') row.reason='web_offline'
      this.finishSteps(row)
      return
    }
    if (status === 'pending') {
      this.ledger.rows.set(id,row)
      this.queue.push({row,original:write?{}:{vif,base},snapshot:turn.snapshot,prior:rerun?.prior,
        params:{prompt,cwd,model,effort,transport,offline:true,
          ...(watched || rerun?.watch ? {watch:true,provider:rerun?.provider ?? turn.provider ?? 'openai'} : {})}})
    } else {
      turn.snapshot?.dispose()
      this.ledger.append(row)
    }
    this.draw()
    return row
  }
  async compare({row,original,params},copies) {
    const arms = row.observed ? [row.observed === 'vif' ? 'baseline' : 'vif'] :
      row.order === 'vif-first' ? ['vif','baseline'] : ['baseline','vif']
    for (const arm of arms) {
      if (this.options.signal?.aborted) break
      const side = arm === 'vif' ? 'vif' : 'base'
      row.status = 'replaying'
      row.active = side
      row[side] = {status:'running',started_ms:Date.now(),calls:[]}
      this.draw()
      const onProgress = ({calls,model,fallback_reason}) => {
        if (row.active !== side) return
        if (calls) row[side].calls = safeCalls(calls)
        if (model) row[side].model=modelLabel(model)
        if (reasons.includes(fallback_reason)) row[side].fallback_reason=fallback_reason
      }
      // Never supply the original project directory to a write worker.
      const session=row.write ? {...params,cwd:copies[side].cwd,writeRoot:copies[side].root} : params
      original[side] = await this.run({...this.options,...session,arm,onProgress})
      row[side] = metrics(original[side])
      delete row.active
      this.draw()
      if (row.write && row[side].status!=='completed') break
    }
    const same = answerMatch(original.vif,original.base)
    if (same !== null && row.vif?.status === 'completed' && row.base?.status === 'completed')
      row.answer_match = same
  }
  async drain() {
    while (this.queue.length) {
      const job=this.queue.shift()
      const {row,params,snapshot}=job
      const {signal}=this.options
      try {
        if (signal?.aborted) row.status='cancelled'
        else if (row.write) {
          row.status='replaying'
          const diff=await withClones(params.cwd,copies=>this.compare(job,copies),{signal,snapshot})
          row.clone_ms=diff.clone_ms
          for (const key of ['base','vif']) if (row[key]) row[key].files_changed=diff[key]
          if (row.base?.status==='completed' && row.vif?.status==='completed') {
            row.diff_match=diff.diff_match
            if (!row.diff_match) row.diff_counts=diff.diff_counts
          }
        } else await this.compare(job)
        row.status=signal?.aborted ? 'cancelled' : outcome(row)
      } catch (error) {
        delete row.active
        if (signal?.aborted || error.code==='cancelled') row.status='cancelled'
        else if (row.write && ['workspace_large','unsafe_cwd'].includes(error.code)) {
          row.status='skipped (write)'
          row.reason=error.code
        } else {
          row.status='error'
          if (row.write) row.reason=error.code==='cleanup_failed'?'cleanup_failed':'clone_failed'
        }
      } finally { snapshot?.dispose() }
      if (!job.prior && row.mode==='watch' && row.status==='skipped (write)') {
        this.ledger.rows.delete(row.id)
        this.finishSteps(row)
        continue
      }
      // Pending replay state overlays the previous result only in memory.
      // A completed append supersedes its ID on disk and on reload.
      try { this.ledger.append(row) }
      catch (error) {
        if (job.prior) this.ledger.rows.set(row.id,job.prior)
        throw error
      }
      this.#remember(row,params)
      this.draw()
    }
  }
}

function executable(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!isAbsolute(dir)) continue
    const file = join(dir,name)
    try { accessSync(file,F.X_OK); return file } catch {}
  }
  throw Error()
}

async function watch(monitor, watcher, signal) {
  // Continue following sessions and rendering pending rows during inference.
  let running, failed = false
  do {
    for (const turn of watcher.poll()) monitor.enqueue(turn)
    monitor.observe(watcher.activity())
    if (!running && monitor.queue.length) {
      running = monitor.drain().catch(() => { failed = true }).finally(() => { running = null })
    }
    monitor.draw()
    try { await sleep(600,undefined,{signal}) } catch { break }
  } while (!signal.aborted && !failed)
  await running
  if (failed) throw Error()
}

// Read only top-level defaults. Do not import third-party endpoints, tokens,
// hooks or permission settings into the private replay configuration.
export function replayDefault(home) {
  try {
    const settings=readFileSync(join(home,'config.toml'),'utf8').split(/^\s*\[/m,1)[0]
    const provider=/^\s*model_provider\s*=\s*["']([^"']+)["']/m.exec(settings)?.[1]
    const model=/^\s*model\s*=\s*["']([^"']+)["']/m.exec(settings)?.[1]
    if ((!provider || provider==='openai') && validModel(model) && /^(?:gpt-|o\d|codex-)/i.test(model)) return model
  } catch { /* No configured OpenAI model. Use the monitor's one-shot default. */ }
  return 'gpt-6-astra'
}

export function parseOptions(args, tty = process.stdout.isTTY, env = process.env) {
  const {values:v,tokens} = parseArgs({args, tokens:true, options:{
    color:{type:'boolean'},'no-color':{type:'boolean'},
    ui:{type:'boolean'},port:{type:'string'},open:{type:'boolean'},
    help:{type:'boolean',short:'h'},watch:{type:'boolean'},backfill:{type:'string'},
    'step-transport':{type:'string'},
    prompt:{type:'string'},mode:{type:'string'},cwd:{type:'string'},model:{type:'string'},effort:{type:'string'}
  }})
  if (v.help) return v
  let color = Boolean(tty) && !Object.hasOwn(env,'NO_COLOR')
  for (const t of tokens) {
    if (t.name === 'color' || t.name === 'no-color') color = t.name === 'color'
  }
  if (!v.ui && (v.open || v.port !== undefined)) throw Error()
  if (!v.watch && v['step-transport']!==undefined) throw Error()
  if (v.ui || v.watch) {
    if (v.prompt !== undefined || v.mode !== undefined || v.cwd !== undefined || v.model !== undefined || v.effort !== undefined ||
        !/^(?:0|[1-9]\d?|100)$/.test(v.backfill ?? '0')) throw Error()
    if (!v.watch && v.backfill !== undefined) throw Error()
    const out = {watch:!!v.watch,backfill:Number(v.backfill ?? 0),color}
    if (v.watch) {
      out.stepTransport=v['step-transport'] ?? env.VIF_STEP_TRANSPORT ?? 'vif1'
      if (!['vif1','cli'].includes(out.stepTransport)) throw Error()
    }
    if (v.ui) {
      if (!/^(?:0|[1-9]\d{0,4})$/.test(v.port ?? '4173') || Number(v.port) > 65535) throw Error()
      Object.assign(out,{ui:true,port:Number(v.port ?? 4173),open:!!v.open})
    }
    return out
  }
  if (!validPromptText(v.prompt) || v.backfill !== undefined || !['cli','mcp'].includes(v.mode ?? 'mcp') ||
      !validModel(v.model ?? 'gpt-6-astra') || !efforts.includes(v.effort ?? 'low')) throw Error()
  return {prompt:v.prompt,transport:v.mode ?? 'mcp',cwd:resolve(v.cwd ?? '.'),model:v.model ?? 'gpt-6-astra',effort:v.effort ?? 'low',color}
}

async function launchUI(args,monitor) {
  const {startUI} = await import('./ui.mjs')
  const usagePath = resolve(process.env.VIF_LOG || join(homedir(),'.local/state/vif/usage.jsonl'))
  const ui = await startUI({port:args.port, open:args.open, monitor, usagePath, abPath:ledgerPath()})
  console.log('Standard Codex vs Vif  ·  '+ui.url+'  ·  '+(monitor ?
    'Watching Codex. Replays spend model tokens. Edits use disposable copies.' : 'View only. No model calls.')+'  ·  Ctrl-C to stop')
  return ui
}

async function main() {
  let args
  try { args = parseOptions(process.argv.slice(2)) } catch {
    console.error(help)
    process.exitCode = 2
    return
  }
  if (args.help) return console.log(help)
  if (args.ui && !args.watch) {
    // Do not touch authentication, the writable ledger or Codex sessions.
    const ui = await launchUI(args)
    const stop = () => ui.close()
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
    return
  }
  const home = resolve(process.env.CODEX_HOME || join(homedir(),'.codex'))
  const auth = join(home,'auth.json')
  const codex = executable('codex')
  const binary = process.env.VIF_BIN ? resolve(process.env.VIF_BIN) : executable('vif')
  accessSync(auth,F.R_OK)
  if (binary) accessSync(binary,F.X_OK)
  const ledger = new Ledger()
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.on('SIGINT',interrupt)
  process.on('SIGTERM',interrupt)
  let previous, ui, steps, captures, monitor
  const display = () => {
    const screen = args.watch && process.stdout.isTTY
    const height = screen && process.stdout.rows ? Math.max(1,process.stdout.rows-1) : Infinity
    const view = renderTable([...ledger.rows.values()], {
      width:process.stdout.columns ? Math.max(1,process.stdout.columns - Number(!!screen && args.color)) : 120,
      height, recent:Number.isFinite(height) ? height : 12,
      color:args.color, watch:args.watch
    })
    if (view === previous) return
    // Write a complete frame without an intervening blank screen. A pipe
    // never gets cursor movement, even with explicitly forced colors.
    const frame = screen && args.color ? '\x1b[H' + view.replaceAll('\n','\x1b[K\n') + '\x1b[J' : view
    process.stdout.write(frame + '\n')
    previous = view
  }
  try {
    monitor = new Monitor(ledger,{codex,binary,auth,signal:controller.signal,
      ...(args.watch?{fallbackModel:replayDefault(home),stepTransport:args.stepTransport}:{})},args.watch && !args.ui ? display : undefined)
    if (args.watch) {
      // Establish the no-history boundary before advertising a ready endpoint.
      steps = monitor.steps = new Steps(new Ledger(stepPath(ledgerPath()),stepWindow),monitor.options)
      captures=new Captures(controller.signal)
      const watcher = new Watcher(join(home,'sessions'),args.backfill,Date.now(),event=>steps.accept(event),captures)
      for (const turn of watcher.poll()) monitor.enqueue(turn)
      if (args.ui) ui = await launchUI(args,monitor)
      await watch(monitor,watcher,controller.signal)
    } else {
      const row = monitor.enqueue({...args,id:randomUUID(),ts_ms:Date.now()})
      await monitor.drain()
      display()
      if (row.status !== 'done') {
        process.exitCode = 1
        console.error('Baseline ' + (row.base?.status || '—') + ' · vif ' + (row.vif?.status || '—'))
      }
    }
  } finally {
    controller.abort()
    await captures?.close()
    for (const job of monitor?.queue??[]) job.snapshot?.dispose()
    await steps?.close()
    steps?.ledger.close()
    await ui?.close()
    process.off('SIGINT',interrupt)
    process.off('SIGTERM',interrupt)
    ledger.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main() } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? 'Dashboard port in use. Choose a different --port.' :
      'Monitor unavailable. Check Codex login, PATH, VIF_BIN and private access to VIF_AB_LOG.')
    process.exitCode = 1
  }
}
