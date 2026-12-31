// Classify observed calls only. Never execute session text, even when it passes.
// The replay still needs an independent read-only sandbox.
const flags = {
  pwd: /^-[LP]$/,
  cat: /^-(?:[benstuvAET]+|-(?:number|number-nonblank|squeeze-blank|show-all|show-ends|show-tabs|show-nonprinting))$/,
  ls: /^-[aA1lhdFRrStUGi]+$/,
  wc: /^-[clmwL]+$/,
  grep: /^-(?:[EFGHILPRabcefhilnoqrsvwx]+|[EFGHIirnv]*[ABCm]\d*)$/,
  rg: /^-(?:[FHILNPSUabcefghilnoqstuvwx]+|[FHINPSUinuv]*[ABCjmM]\d*|t[\w-]+|g.+)$/,
  sort: /^-(?:[bdfghinruVz]+|k(?:\d+[bdfghinr]*(?:,\d+[bdfghinr]*)?)?|t.?|-(?:reverse|unique|numeric-sort|human-numeric-sort|version-sort|ignore-case))$/,
}
flags.head = flags.tail = /^-(?:[nc]|[nc]?[+-]?\d+[kKMG]?|[qv]|-(?:quiet|silent|verbose|(?:lines|bytes)(?:=[+-]?\d+[kKMG]?)?))$/

const read = {type:'read'}
const curl = {type:'read',curl:true}
const common = ['ignore-case','fixed-strings','line-number','count','only-matching','invert-match',
  'word-regexp','files-with-matches','files-without-match','no-filename','with-filename','line-regexp',
  'quiet','line-buffered','text']
const searchOptions = {
  grep: new Set([...common,'extended-regexp','basic-regexp','perl-regexp','recursive','dereference-recursive',
    'silent','no-messages','binary-files=without-match']),
  rg: new Set([...common,'files','hidden','no-heading','heading','case-sensitive','smart-case',
    'count-matches','no-ignore','no-ignore-vcs','no-ignore-parent','no-messages','no-config',
    'multiline','multiline-dotall','column','json','stats','trim','no-line-number','max-columns-preview',
    'no-ignore-global','no-ignore-dot','no-ignore-exclude','no-ignore-files','follow','pcre2'])
}
function searchFlag(name,arg) {
  if (!Object.hasOwn(searchOptions,name) || !arg.startsWith('--')) return false
  const key = arg.slice(2)
  return searchOptions[name].has(key) ||
    /^(?:before-context|after-context|context|max-count|regexp|color)(?:=.+)?$/.test(key) ||
    (name === 'rg' && /^(?:i?glob|type|type-not|max-depth|max-filesize|max-columns|threads|sort|sortr)(?:=.+)?$/.test(key)) ||
    (name === 'grep' && /^(?:exclude|exclude-dir|include)(?:=.+)?$/.test(key))
}
const directory = s => typeof s === 'string' && /^[\w./][\w./ +@,-]*$/.test(s)

// Only literal HTTP(S) GET/HEAD. Reject config files, headers, uploads,
// credentials, output destinations and method overrides at any position.
function curlArgs(args) {
  let urls = 0
  for (let i=0;i<args.length;i++) {
    const arg = args[i]
    if (/^-[qsSfLIg]+$/.test(arg) || /^--(?:silent|show-error|fail|location|head|compressed|globoff)$/.test(arg)) continue
    if (['-m','--max-time','--connect-timeout'].includes(arg) && /^\d+(?:\.\d+)?$/.test(args[i+1])) { i++; continue }
    if (!/^https?:\/\/[^\s@\\{}$\x60]+$/i.test(arg)) return false
    try { if (!new URL(arg).hostname) return false } catch { return false }
    urls++
  }
  return urls > 0
}

function gitRead(args) {
  let i = 0
  if (args[i] === '--no-pager') i++
  if (args[i] === '-C' && directory(args[i+1])) i += 2
  const command = args[i++]
  // No -c, pager, hooks, external diff/textconv, output or arbitrary subcommands.
  if (command !== 'ls-files' && command !== 'diff') return false
  const option = command === 'ls-files'
    ? /^-(?:[cdikmostuvz]+|-(?:cached|deleted|modified|others|ignored|stage|unmerged|exclude-standard|full-name|eol|deduplicate|sparse|error-unmatch))$/
    : /^-(?:[Rbpquwz]+|U\d*|-(?:cached|staged|name-only|name-status|stat|shortstat|numstat|summary|check|patch|no-patch|no-color|no-ext-diff|no-textconv|no-renames|exit-code|quiet|ignore-all-space|ignore-space-change|unified=\d+|diff-filter=[ACDMRTUXBacdmrtuxb]+))$/
  return args.slice(i).every(arg=>!arg.startsWith('-') || arg === '--' || option.test(arg))
}

function findRead(args) {
  // Only static paths and tests. Never accept arbitrary actions (-exec,
  // -delete, -fprint, -ok, etc.) or interpret a predicate as an operand.
  let i = 0
  while (i < args.length && !args[i].startsWith('-')) i++
  while (i < args.length) {
    const flag = args[i++]
    if (/^-(?:a|o|and|or|not|empty|print|print0|prune|xdev)$/.test(flag)) continue
    const value = args[i++]
    if (!value) return false
    if (/^-(?:name|iname|path|ipath|regex|iregex)$/.test(flag) && !value.startsWith('-')) continue
    if (/^-(?:min|max)depth$/.test(flag) && /^\d+$/.test(value)) continue
    if (/^-(?:mmin|mtime|size)$/.test(flag) && /^[+-]?\d+[ckMG]?$/.test(value)) continue
    if (flag === '-type' && /^[bcdflps]$/.test(value)) continue
    return false
  }
  return true
}

function uniqRead(args) {
  // uniq [options] [input [output]]. Even a dash-prefixed argument after
  // the input can be an output filename on BSD.
  for (let i=0;i<args.length;i++) {
    const arg = args[i]
    if (arg === '--') return args.length-i <= 2
    if (arg === '-' || !arg.startsWith('-')) return i === args.length-1
    if (/^-(?:[cdiuz]+|[fsw]\d+|-(?:count|repeated|unique|ignore-case))$/.test(arg)) continue
    if (/^-[fsw]$/.test(arg) && /^\d+$/.test(args[++i])) continue
    return false
  }
  return true
}

// Only explicit print addresses (and an optional numeric early quit).
// No substitutions, script files, in-place editing or arbitrary sed programs.
const address = String.raw`(?:\d+|\$|/[^/;\\\r\n]+/)`
const print = new RegExp('^'+address+'(?:[ \\t]*,[ \\t]*'+address+')?[ \\t]*p$')
function sedRead(args) {
  if (!['-n','-ne','--quiet','--silent'].includes(args[0])) return false
  let i = 1, printed = false
  const explicit = args[0] === '-ne' || args[i] === '-e'
  do {
    if (args[i] === '-e') i++
    if (!args[i]) return false
    const commands = args[i++].trim().replace(/;$/,'').split(';')
    for (const cmd of commands) {
      if (cmd.trim() === 'p' || print.test(cmd.trim())) printed = true
      else if (!printed || !/^\d+q$/.test(cmd.trim())) return false
    }
  } while (explicit && args[i] === '-e')
  if (args[i] === '--') i++
  return printed && args.slice(i).every(arg=>arg === '-' || !arg.startsWith('-'))
}

const options = {
  pack:['--root','--paths','--globs','--depth','--limit','--no-tests'],
  locate:['--root','--paths','--globs','--depth','--limit','--no-tests'],
  agg:['--root','--where','--group-by','--unique-by','--top','--mode'],
  web:['--query','--selector','--path','--filter','--format']
}

function safeQuery(query, nested = false) {
  if (!query || typeof query !== 'object' || 'log' in query || 'run_check' in query) return false
  if (query.op === 'batch') return !nested && Array.isArray(query.queries) && query.queries.length > 0 &&
    query.queries.every(q => safeQuery(q,true))
  return ['locate','read','files','search','trace','aggregate'].includes(query.op)
}

// Return file operands separately from patterns, ranges and globs so a
// turn that also made edits can verify the real paths against its project.
export function fileInputs(command,args) {
  const search=command==='search'
  if (!search && command!=='read') return null
  const seen=new Set(), inputs=[]
  let root, positional=false
  for (let i=0;i<args.length;i++) {
    const arg=args[i]
    if (positional || !arg.startsWith('-')) { inputs.push(arg); continue }
    if (arg==='--') { positional=true; continue }
    const short=/^-C(\d+)$/.exec(arg)
    const name=arg.split('=',1)[0]
    const flag=short || arg==='-C' ? '--context' : name==='-i' ? '--ignore-case' : name
    if (flag!=='--globs' && seen.has(flag)) return null
    seen.add(flag)
    if (arg==='--json' || (search ? arg==='-i'||arg==='--ignore-case' : arg==='--no-headers')) continue
    const value=short ? short[1] : arg.includes('=') ? arg.slice(name.length+1) : args[++i]
    if (!value || value.startsWith('-')) return null
    if (flag==='--root') root=value
    else if (search && flag==='--globs') {
      while (i+1<args.length && !args[i+1].startsWith('-')) i++
    } else if (search && flag==='--context') {
      if (!/^\d+$/.test(value) || Number(value)>10) return null
    } else if (flag==='--max-bytes' || flag==='--max-tokens' || (search && flag==='--limit')) {
      if (!/^\d+$/.test(value)) return null
    } else return null
  }
  if (!inputs.length || inputs.some(s=>!s) || (seen.has('--no-headers') && seen.has('--json'))) return null
  return {root,paths:search ? inputs.slice(1) : inputs.map(p=>p.replace(/:\d+(?:-\d*)?$/,''))}
}

function vifRead([command,...args]) {
  if (!args.length || args.some(s => /(?:\$\{|\$\(|\x60|^--(?:cache-dir|log|allow-exec)(?:=|$))/.test(s))) return null
  if (command === 'code_query' || command === 'web_query') {
    const json = args.length === 3 && args[0] === '--root' ? args[2] : args.length === 1 ? args[0] : null
    let value
    try { value = JSON.parse(json) } catch { return null }
    if (command === 'code_query' ? !safeQuery(value) : !value || typeof value !== 'object' ||
        'cache_dir' in value || 'log' in value || 'op' in value ||
        !(Array.isArray(value.urls) || Array.isArray(value.requests))) return null
  } else if (command==='read' || command==='search') {
    if (!fileInputs(command,args)) return null
  } else {
    if (!Object.hasOwn(options,command)) return null
    let inputs = 0
    const seen = new Set()
    for (let i=0;i<args.length;i++) {
      const arg = args[i]
      if (!arg.startsWith('-')) { inputs++; continue }
      const name = arg.split('=',1)[0]
      const flag = command==='agg' && ['--unique','--dedupe'].includes(name) ? '--unique-by' : name
      if (flag==='--unique-by' && arg.endsWith('=')) return null
      if (!['--paths','--globs','--where'].includes(flag) && seen.has(flag)) return null
      seen.add(flag)
      if (arg === '--json' || (command === 'web' && arg === '--first-match')) continue
      if (flag === '--no-tests' && arg !== flag) return null
      if (command === 'web' && flag === '--follow') {
        const value = arg.includes('=') ? arg.slice(flag.length+1) :
          /^\d+$/.test(args[i+1]) ? args[++i] : null
        if (value !== null && !/^(?:[1-9]|1[0-6])$/.test(value)) return null
        continue
      }
      if (!options[command].includes(flag) && !['--max-tokens','--max-bytes'].includes(flag)) return null
      if (flag !== '--no-tests' && !arg.includes('=') && (!args[++i] || args[i].startsWith('--'))) return null
    }
    if (!inputs) return null
  }
  return {type:command === 'web' || command === 'web_query' ? 'web_query' : 'code_query',
    argv:[command,...args]}
}

function allowed([program, ...args], wrapper) {
  if (!program) return null
  const name = program.replace(/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\//, '')
  if (wrapper && ['bash', 'sh', 'zsh'].includes(name)) {
    return args.length === 2 && ['-c', '-lc'].includes(args[0]) ? pipeline(args[1], false) : null
  }
  if (args.some(s=>/[\r\n\x60]|\$[({]|[<>]\(|^(?:\d+|&)?[<>]/.test(s))) return null
  if (/^(?:[A-Za-z0-9_ .+~@/-]+\/)?vif$/.test(program)) return vifRead(args)
  if (name === 'curl') return curlArgs(args) ? curl : null
  if (name === 'sed') return sedRead(args) ? read : null
  if (name === 'git') return gitRead(args) ? read : null
  if (name === 'find') return findRead(args) ? read : null
  if (name === 'uniq') return uniqRead(args) ? read : null
  return Object.hasOwn(flags, name) && args.every(arg =>
    !arg.startsWith('-') || arg === '-' || arg === '--' || flags[name].test(arg) || searchFlag(name,arg)) ? read : null
}

// Validate each stage before attributing the shell invocation. A command
// with both local and web retrievals must retain its network marker.
function pipeline(text, wrapper) {
  const parts = literalStages(text)
  if (!parts) return null
  let previous = '', result = null, hasCurl = false
  for (const {args,next} of parts) {
    if (args[0] === 'cd') {
      if (next !== '&&' || previous === '|' || previous === '&&' ||
          !(args.length === 2 || (args.length === 3 && args[1] === '--')) || !directory(args.at(-1))) return null
    } else if (args[0] === 'echo') {
      if (!args.slice(1).every(s=>/^[ =.:_|*—-]*$/.test(s))) return null
    } else {
      const stage = allowed(args, wrapper && !previous && !next)
      if (!stage) return null
      if (stage.curl) hasCurl = true
      if (!result || !result.argv || (result.type === 'code_query' && stage.type === 'web_query')) result = stage
    }
    previous = next
  }
  if (hasCurl) return result.argv ? {type:'web_query',argv:result.argv} : curl
  return result
}

// Tokenization only. Each consumer has a separate allowlist. Neither accepts
// shell expansion, redirection, substitution, arbitrary escapes or comments.
export function literalStages(text) {
  // Codex may shell-quote an already quoted argv when rendering -lc.
  // Only decode the two exact literal quote joins, never general concatenation.
  const word = /([a-zA-Z0-9_./:+,@%-][a-zA-Z0-9_./:+,@%=-]*(?:~\d+)?)|'((?:[^']|'\\''|'"'"')*)'|"((?:[^"\\$\x60!]|\\["\\])*)"/y
  const literalOption = /(?:--(?:i?glob|exclude|exclude-dir|include|regexp|where|globs|paths|query|selector|path|filter|root)=|-g)(?=['"])/y
  const separator = /&&|[|;\n]/y
  const parts = []
  let args = []
  function finish(next) {
    if (!args.length) return false
    parts.push({args,next})
    args = []
    return true
  }
  for (let i = 0; i < text.length;) {
    if (text[i] === ' ' || text[i] === '\t') { i++; continue }
    separator.lastIndex = i
    const op = separator.exec(text)?.[0]
    if (op) {
      // Blank lines and continuations after | or && are whitespace.
      if ((op !== '\n' || args.length) && !finish(op)) return null
      i += op.length
      continue
    }
    literalOption.lastIndex = i
    const prefix = literalOption.exec(text)?.[0] || ''
    word.lastIndex = i + prefix.length
    const match = word.exec(text)
    if (!match) return null
    args.push(prefix + (match[1] ?? match[2]?.replace(/'\\''|'"'"'/g,"'") ?? match[3].replace(/\\(["\\])/g,'$1')))
    i = word.lastIndex
    separator.lastIndex = i
    if (i < text.length && text[i] !== ' ' && text[i] !== '\t' && !separator.test(text)) return null
  }
  if (args.length && !finish('')) return null
  return ['|','&&'].includes(parts.at(-1)?.next) ? null : parts
}

export function commandInfo(command) {
  const valid = value => typeof value === 'string' && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)
  if (Array.isArray(command)) return [...command].every(valid) ? allowed(command, true) : null
  return valid(command) ? pipeline(command, true) : null
}

export const classifyCommand = command => commandInfo(command)?.type ?? null
export const readOnlyCommand = command => classifyCommand(command) !== null
export const curlRead = command => commandInfo(command)?.curl === true
