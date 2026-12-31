// Data that can cross the live dashboard / ledger boundary. Never store argv,
// paths, URLs, result text, server names or a free-form tool name in a call.
import {createHash} from 'node:crypto'
import {commandInfo} from './live_guard.mjs'

export const maxCalls = 64
const codeOps = new Set(['locate','files','search','trace','read','batch','aggregate'])
const vifOps = new Set([...codeOps,'pack','check','agg','web','code_query','web_query','run_check','help','schema','stats'])
const shellOps = new Set(['awk','bash','cat','cd','cut','curl','diff','du','echo','env','fd','file','find',
  'git','grep','head','jq','ls','make','node','perl','printf','pwd','python','python3','rg','sed',
  'cmake','ctest','npm','cargo','pytest','go','ninja','apply_patch',
  'sh','sort','stat','tail','tr','tree','uniq','wc','which','xargs','zsh'])
const count = n => Number.isSafeInteger(n) && n >= 0
const elapsed = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER
const byteCount = s => typeof s === 'string' ? Buffer.byteLength(s) : null

function summary(kind,op,ms,bytes,ok) {
  const known = kind === 'vif' ? vifOps.has(op) : kind === 'shell' ? shellOps.has(op) :
    kind === 'other' && ['web_search','file_change'].includes(op)
  return {kind,...(known ? {op} : {}),ms:elapsed(ms)?ms:null,bytes:count(bytes)?bytes:null,
    ok:typeof ok === 'boolean'?ok:null}
}

function codeOp(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return 'code_query' }
  }
  return codeOps.has(args?.op) ? args.op : 'code_query'
}

function toolName(name,args) {
  if (name === 'code_query') return ['vif',codeOp(args)]
  if (name === 'web_query' || name === 'run_check') return ['vif',name]
  if (name === 'curl') return ['shell','curl']
  return ['mcp']
}

export function safeCalls(calls) {
  if (!Array.isArray(calls)) return []
  return calls.slice(0,maxCalls).filter(c=>c && typeof c==='object' && !Array.isArray(c)).map(c=>{
    let {kind,op} = c
    if (kind == null) {
      // Archived shell evidence recorded only vif and curl command names.
      if (c.tool === 'shell') {
        if (vifOps.has(c.cli)) [kind,op] = ['vif',c.cli]
        else [kind,op] = ['shell',c.curl === true ? 'curl' : op]
      } else if (['code_query','web_query','run_check','curl'].includes(c.tool)) {
        [kind,op] = toolName(c.tool,c)
      }
    }
    return summary(['vif','shell','mcp'].includes(kind) ? kind : 'other',op,c.ms,c.bytes,c.ok)
  })
}

function duration(item) {
  const ms = item.durationMs ?? item.duration_ms
  if (elapsed(ms)) return ms
  const d = item.duration
  if (count(d?.secs) && count(d.nanos) && d.nanos < 1e9) return d.secs*1000+d.nanos/1e6
  return null
}

function status(item) {
  const exit = item.exitCode ?? item.exit_code
  if (Number.isInteger(exit)) return exit === 0
  const result = item.result?.Ok ?? item.result
  if (item.error || item.result?.Err || result?.isError || result?.is_error ||
      ['failed','cancelled','canceled','declined'].includes(item.status)) return false
  return item.status === 'completed' || item.result?.Ok != null || item.result?.isError === false ? true : null
}

function contentBytes(content) {
  if (typeof content === 'string') return byteCount(content)
  if (!Array.isArray(content) || !content.every(part=>typeof part?.text === 'string')) return null
  return content.reduce((sum,part)=>sum+byteCount(part.text),0)
}

// Display the first recognisable executable. This heuristic never grants
// replay permission. The watcher checks every command independently.
function executable(command) {
  let text = Array.isArray(command) ? command.join(' ') : command
  if (typeof text !== 'string') return
  text = text.trimStart().replace(/^(?:\/\S*\/)?(?:bash|zsh|sh)\s+-l?c\s+['"]?\s*/, '')
  text = text.replace(/^cd\s+(?:--\s+)?(?:'[^']+'|"[^"]+"|[\w./@,+-]+)\s*&&\s*/, '')
  const match = /^['"]?(?:[^\s'"]*\/)?([\w-]+)(?=['"\s|;]|$)/.exec(text)
  if (match?.[1] === 'vif-run-check') return {kind:'vif',op:'run_check'}
  if (match?.[1] !== 'vif') return {kind:'shell',op:match?.[1]}
  const sub = /^['"]?\s+([\w-]+)(?=['"\s|;]|$)/.exec(text.slice(match[0].length))?.[1]
  return {kind:'vif',op:['--help','-h'].includes(sub)?'help':sub}
}

export function commandCall(item,command=item.command,info=commandInfo(command)) {
  const argv = info?.argv
  // Label failed flag attempts and help calls, without treating them as a
  // successful retrieval or granting them permission to trigger a replay.
  const {kind,op} = argv ? {kind:'vif',op:argv[0]==='code_query'?codeOp(argv.at(-1)):argv[0]} :
    info?.curl ? {kind:'shell',op:'curl'} : executable(command) ?? {kind:'shell'}
  let bytes = byteCount(item.aggregatedOutput ?? item.aggregated_output)
  if (bytes == null && (typeof item.stdout === 'string' || typeof item.stderr === 'string'))
    bytes = (byteCount(item.stdout) ?? 0) + (byteCount(item.stderr) ?? 0)
  return summary(kind,op, duration(item),bytes,status(item))
}

export function toolCall(item,name,args=item.arguments) {
  const [kind,op] = toolName(name,args)
  const result = item.result?.Ok ?? item.result
  return summary(kind,op,duration(item),contentBytes(result?.content),status(item))
}

export const webSearchCall = item => summary('other','web_search',duration(item),null,status(item))

// Rollouts sometimes retain the raw tool result without an item/completed.
// Count only the payload of a recognised envelope, never guess from timestamps.
export function rawResult(output) {
  if (typeof output === 'string') {
    const match = /^(?:Chunk ID: [^\n]*\n)?Wall time: (\d+(?:\.\d+)?) seconds\n(?:Process exited with code (-?\d+)\n)?(?:Original token count: \d+\n)?Output:\n/.exec(output)
    if (match) return {ms:Number(match[1])*1000,bytes:byteCount(output.slice(match[0].length)),
      ok:match[2] == null ? null : Number(match[2]) === 0}
    try { output = JSON.parse(output) } catch { return {} }
  }
  if (typeof output?.output === 'string' && output.metadata) {
    const seconds = output.metadata.duration_seconds
    return {ms:elapsed(seconds)?seconds*1000:null,bytes:byteCount(output.output),ok:status(output.metadata)}
  }
  return {bytes:contentBytes(Array.isArray(output)?output:output?.content)}
}

// Compare the exact trimmed final answers while both original arm objects are
// alive. Neither the answers nor their hashes are properties of those objects.
const answers = new WeakMap()
export function rememberAnswer(arm,text) {
  if (typeof text === 'string' && text.trim())
    answers.set(arm,createHash('sha256').update(text.trim()).digest('hex'))
  return arm
}

export function answerMatch(left,right) {
  return answers.has(left) && answers.has(right) ? answers.get(left) === answers.get(right) : null
}
