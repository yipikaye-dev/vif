// Only generate fixed argv templates for the other arm. Never execute an
// observed script or send strings to a shell. The executor separately checks
// file descriptors, DNS, resource limits and output bounds at execution time.

const lexical = 'Approximate. rg searches keywords without ranking or graph expansion.'
const search = 'Approximate. Regex, ignore rules and output limits may differ.'
const grepSearch = 'Approximate. grep skips links and device files. File labels, regex, ignore rules and output limits may differ.'
const files = 'Approximate. vif reports file metadata and ignores find depth limits.'
const ranking = 'Approximate. Ordering of ties and output limits may differ.'
const records = 'Approximate. awk handles simple logfmt and flat JSON scalars only.'
const usage = 'Approximate. awk counts tool and op on flat JSONL. Vif also reports latency, byte and token metrics.'
const web = 'Approximate. Only original URLs are fetched. curl returns raw content without projection or caching.'
const projection = 'Approximate. The shell output filter is not repeated.'
const numbered = 'Approximate. cat numbers each line. vif returns plain text.'
export const compactReplay = 'The original vif code_query used JSON. This rerun uses the equivalent text shortcut.'
export const stepNotes = Object.freeze([lexical,search,grepSearch,files,ranking,records,usage,web,projection,numbered,compactReplay])

function check(ok) { if (!ok) throw Error('Unsupported step') }
function keys(obj,fields) {
  check(obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).every(k=>fields.includes(k)))
}
function list(a,max=8) { check(Array.isArray(a) && a.length && a.length<=max); return a }
function integer(n,max=10000,min=1) {
  check(Number.isSafeInteger(n) && n>=min && n<=max)
  return n
}
function decimal(s,max) { check(/^\d+$/.test(s)); return integer(Number(s),max) }
function literal(s,max=2048) {
  check(typeof s==='string' && s.length<=max && !/[\x00-\x1f\x7f\x60]|\$[({]|[<>]\(/.test(s))
  return s
}
function path(s) {
  literal(s,512)
  check(s==='.' || /^(?:\.\/)?[\w][\w .+-]*(?:\/[\w][\w .+-]*)*\/?$/.test(s))
  check(!s.includes('..'))
  return s
}
function glob(s) {
  literal(s,256)
  check(/^!?[\w*?][\w*?./+-]*$/.test(s) && !s.includes('..'))
  return s
}

// Accept literal public query parameters. Decode for inspection only. Never
// reconstruct the query from parsed values, which would change quoting,
// duplicate keys or ordering. Reject nested escapes and credential carriers.
function publicQuery(search) {
  if (!search) return true
  return search.slice(1).split('&').every(field=>{
    const eq=field.indexOf('=')
    const name=decodeURIComponent(eq<0?field:field.slice(0,eq))
    const value=eq<0?'':decodeURIComponent(field.slice(eq+1))
    if (!/^[\w.-]+$/.test(name)) return false
    const key=name.toLowerCase().replace(/[_.-]/g,'')
    if (!key || /(?:key|keyid|token|password|passwd|passphrase|secret|signature|credential|cookie|auth|authorization|sessionid)$/.test(key) ||
        /^(?:sig|pwd|pass|bearer|jwt|session|sid|code|googleaccessid|keypairid)$|^(?:oauth|xamz|xgoog)/.test(key)) return false
    if (/[\x00-\x1f\x7f\\]|%[\da-f]{2}/i.test(value) ||
        /(?:^|[?&;\s])[\w.-]*(?:token|password|secret|key|sig|signature|credential|auth|cookie)=|https?:\/\/[^/]*@/i.test(value)) return false
    return !/^(?:bearer[ +]|basic[ +]|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16}|AIza[\w-]{30}|eyJ[\w-]+\.[\w-]+\.)/i.test(value)
  })
}

export function webURL(value) {
  try {
    literal(value)
    check(/^https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./~+-]*)?(?:\?[\w./~+,:?%&=-]+)?$/i.test(value) &&
      !value.split('?',1)[0].includes('/.'))
    const {hostname,port,search} = new URL(value)
    return !port && publicQuery(search) && /^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(hostname) &&
      !/\.(?:localhost|local|internal|lan|home|intranet|corp|onion|arpa|invalid)$/.test(hostname)
  } catch { return false }
}

const head = n => ['head','-n',String(n)]
const matches = (argv,s) => Array.isArray(argv) && argv.length===s.split(' ').length && argv.join(' ')===s
const rank = n => [['sort'],['uniq','-c'],['sort','-k1,1nr','-k2'],head(n)]
const curl = ['curl','-q','-fsS','--max-time','10','--']
const ripgrep = ['rg','--no-config','--no-follow']
const escape = s => s.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&')
function takeHead(args) {
  const a = args.slice(1)
  let n = 10
  if (a[0]==='-n') { a.shift(); n=decimal(a.shift()) }
  else if (a[0]?.startsWith('-')) {
    const match = /^-(?:n|-lines=)?(\d+)$/.exec(a.shift())
    check(match)
    n = decimal(match[1])
  }
  return {n, paths:a.map(path)}
}

// Mirror basic_pattern in native/route.cpp. Keep the original BRE for the
// stock command. Decline ambiguous escapes instead of changing their meaning.
function basicPattern(pattern) {
  let out=''
  for (let i=0;i<pattern.length;i++) {
    const c=pattern[i]
    if (c==='\\') {
      check(++i<pattern.length && '\\.^$*[]'.includes(pattern[i]))
      out+='\\'+pattern[i]
    } else if (c==='[') {
      let j=i+1
      if (pattern[j]==='^') j++
      if (pattern[j]===']') j++
      for (;j<pattern.length && pattern[j]!==']';j++) {
        check(pattern[j]!=='\\')
        if (pattern[j]!=='[') continue
        check(pattern[j+1]===':')
        j=pattern.indexOf(':]',j+2)
        check(j!==-1)
        j++
      }
      check(j<pattern.length)
      out+=pattern.slice(i,j+1)
      i=j
    } else {
      if ('()+?|{}'.includes(c) || (c==='^' && i) || (c==='$' && i+1!==pattern.length) ||
        (c==='*' && (!i || (i===1 && pattern[0]==='^')))) out+='\\'
      out+=c
    }
  }
  return out
}

function searchQuery([name,...args],input,control) {
  const q = {op:'search'}, globs = [], paths = []
  let fixed=false, end=false, numbers=false, filenames=false, extended=false, recursive=false
  let word=false, binary=false
  for (let i=0;i<args.length;i++) {
    const a = args[i]
    if (end || !a.startsWith('-')) {
      if (q.op==='files' || q.pattern!==undefined) paths.push(path(a))
      else q.pattern = literal(a)
    } else if (a==='--') end = true
    else if (a==='--files' && name==='rg' && !q.pattern) q.op = 'files'
    else if (a==='-e' && !q.pattern) q.pattern = literal(args[++i])
    else if (a==='--ignore-case') q.ignore_case = true
    else if (a==='--fixed-strings') fixed = true
    else if (a==='--word-regexp') word=true
    else if (a==='--with-filename') filenames=true
    else if (name==='grep' && a==='--recursive') recursive=true
    else if (name==='grep' && a==='--extended-regexp') extended=true
    else if (name==='grep' && a.startsWith('--include=')) globs.push(glob(a.slice(10)))
    else if (a==='-g' || a==='--glob' || a==='--include') globs.push(glob(args[++i]))
    else if (name==='rg' && a.startsWith('-g')) globs.push(glob(a.slice(2)))
    else if (a.startsWith('--glob=')) globs.push(glob(a.slice(7)))
    else if (a==='-C' || a==='--context') q.context_lines = decimal(args[++i],10)
    else if (/^-C\d+$/.test(a)) q.context_lines = decimal(a.slice(2),10)
    else if (a.startsWith('--context=')) q.context_lines=decimal(a.slice(10),10)
    else if (a==='-m' || a==='--max-count') q.limit = decimal(args[++i])
    else if (/^-m\d+$/.test(a)) q.limit=decimal(a.slice(2))
    else if (a.startsWith('--max-count=')) q.limit=decimal(a.slice(12))
    else if (a==='--line-number') numbers=true
    else if (['--no-heading','--no-config','--no-follow','--color=never'].includes(a)) continue
    else {
      check((name==='rg' ? /^-[inHFw]+$/ : /^-[inHEFrRIw]+$/).test(a))
      if (a.includes('F')) fixed = true
      if (a.includes('i')) q.ignore_case = true
      if (a.includes('n')) numbers=true
      if (a.includes('H')) filenames=true
      if (a.includes('E')) extended=true
      if (a.includes('w')) word=true
      if (a.includes('I')) binary=true
      if (/[rR]/.test(a)) recursive=true
    }
  }
  const pattern=q.pattern
  if (q.op==='search') {
    q.pattern = fixed && word ? escape(literal(pattern)) : literal(pattern)
    if (fixed && !word) q.fixed_strings=true
    if (name==='grep' && !fixed && !extended) q.pattern=basicPattern(q.pattern)
    if (word) q.pattern='\\b(?:'+q.pattern+')\\b'
  } else check(!fixed && !word && !q.pattern && !q.ignore_case && !q.context_lines && !input.length)
  check(!input.length || !paths.length)
  const rg=name==='rg'
  if (!rg) check(!(fixed && extended) && (recursive ? !input.length : (input.length || paths.length) && !globs.length))
  q.paths = list(input.length ? input : paths.length ? paths : ['.'])
  if (globs.length) q.globs = list(globs)
  if (control) {
    // A max-count option acts per file. Never replay it as a global head,
    // and don't add line numbers unless the original search requested them.
    const argv=rg ? [...ripgrep,q.op==='files'?'--files':numbers?'-n':'--no-heading'] : ['grep']
    // Never forward -R (follows symlinks on GNU grep). The executor adds
    // platform-specific traversal restrictions when it sees this template.
    if (recursive) argv.push('-r','-D','skip')
    if (!rg && numbers) argv.push('-n')
    if (extended) argv.push('-E')
    if (word) argv.push('-w')
    if (binary) argv.push('-I')
    if (filenames) argv.push('-H')
    if (fixed) argv.push('-F')
    if (q.ignore_case) argv.push('-i')
    if (q.context_lines) argv.push('-C',String(q.context_lines))
    if (q.limit) argv.push('-m',String(q.limit))
    for (const g of globs) {
      if (rg) argv.push('-g',g)
      else argv.push('--include='+g)
    }
    argv.push(rg?'--':'-e')
    if (q.op==='search') argv.push(pattern)
    if (!input.length) argv.push(...(q.op==='files'?paths:q.paths))
    control.push(argv)
  }
  return q
}

function findQuery([,...args],control) {
  let name, depth, regular=false, paths=[]
  while (args.length && !args[0].startsWith('-')) paths.push(path(args.shift()))
  while (args.length) {
    const arg=args.shift()
    if (arg==='-type') { check(args.shift()==='f'); regular=true }
    else if (arg==='-name' && !name) name=glob(args.shift())
    else if (arg==='-maxdepth' && !depth) depth=decimal(args.shift())
    else check(arg==='-print')
  }
  paths=list(paths.length?paths:['.'])
  if (control) control.push(['find','-P',...paths,...(depth?['-maxdepth',String(depth)]:[]),
    ...(regular?['-type','f']:[]),...(name?['-name',name]:[]),'-print'])
  return {op:'files',paths,...(name?{globs:[name]}:{})}
}

// Recognize two awk idioms, never forward the original awk program.
const columnPrint='{print $N}'
const columnCounts='{n[$N]++} END{for(k in n) print n[k], k}'
const orders=['sort -rn','sort -nr','sort -k1,1nr -k2','sort -k1,1nr -k2,2']
function awkQuery([,script,...paths],input,control) {
  check(!(input.length && paths.length))
  const target = list(input.length ? input : paths.map(path))
  const text = script.trim()
  const project = /^\{\s*print\s+\$(\d{1,2})\s*;?\s*\}$/.exec(text)
  const counts = /^\{\s*(\w+)\[\$(\d{1,2})\]\+\+\s*;?\s*\}\s*END\s*\{\s*for\s*\(\s*(\w+)\s+in\s+\1\s*\)\s*print\s+\1\[\3\]\s*,\s*\3\s*;?\s*\}$/.exec(text)
  check(project || counts)
  const column = decimal(project?.[1] ?? counts[2],64)
  control?.push(['awk','-v','N='+column,counts?columnCounts:columnPrint,...paths])
  return {counted:!!counts,query:{op:'aggregate',mode:'rank',paths:target,
    pattern:'^\\s*(?:\\S+\\s+){'+(column-1)+'}(\\S+)', group:1}}
}

function stock(stages,control) {
  const rest = stages.slice()
  let input = [], note, q
  if (rest[0][0]==='cat') {
    const [, ...a] = rest.shift()
    if (a[0]==='-n') { check(!rest.length); note=numbered }
    if (a[0]==='-n' || a[0]==='--') a.shift()
    input=list(a.map(path))
    control?.push(['cat',...input])
  }
  const first = rest.shift()
  let n
  if (rest.at(-1)?.[0]==='head') {
    const last = takeHead(rest.pop())
    check(!last.paths.length)
    n = last.n
  }
  if (!first) q={op:'read',ranges:input.map(path=>({path}))}
  else if (first[0]==='head') {
    const h = takeHead(first)
    check(!input.length || !h.paths.length)
    q={op:'read',ranges:list(input.length ? input : h.paths).map(path=>({path,start:1,end:h.n}))}
  } else if (first[0]==='sed') {
    const [,option,expr,...paths]=first
    check(option==='-n' && (!input.length || !paths.length))
    const m = /^(\d+)(?:,(\d+|\$))?p$/.exec(expr)
    check(m)
    const start=decimal(m[1],2147483647)
    const end=m[2]==='$' ? null : decimal(m[2] ?? m[1],2147483647)
    check(!end || end>=start)
    q={op:'read',ranges:list(input.length ? input : paths.map(path)).map(path=>({path,start,...(end?{end}:{})}))}
  } else if (['rg','grep','find'].includes(first[0])) {
    check(first[0]!=='find' || !input.length)
    q = first[0]==='find' ? findQuery(first,control) : searchQuery(first,input,control)
    note = q.op==='files' ? files : first[0]==='grep' ? grepSearch : search
    if (q.op==='files' && matches(rest[0],'sort')) { rest.shift(); control?.push(['sort']) }
    if (n) q.limit = Math.min(n,q.limit ?? n)
  } else if (first[0]==='curl') {
    check(!input.length)
    const urls=[]
    for (const arg of first.slice(1)) {
      if (/^-[qsfSg]+$/.test(arg) || ['--silent','--show-error','--fail','--compressed'].includes(arg)) continue
      check(webURL(arg))
      urls.push(arg)
    }
    q = {urls:list(urls,1)}
    note = web
  } else {
    let counted = false
    if (first[0]==='awk') {
      const result = awkQuery(first,input,control)
      q = result.query
      counted = result.counted
      if (!counted) { check(matches(rest.shift(),'sort')); control?.push(['sort']) }
    } else {
      check(first[0]==='sort' && (!input.length || first.length===1))
      q={op:'aggregate',mode:'rank',paths:list(input.length ? input : first.slice(1).map(path))}
      control?.push(['sort',...(input.length?[]:q.paths)])
    }
    if (!counted) { check(matches(rest.shift(),'uniq -c')); control?.push(['uniq','-c']) }
    if (rest.length) {
      const byCount=rest.shift()
      const order=orders.find(s=>matches(byCount,s))
      check(order)
      control?.push(order.split(' '))
    }
    q.top_k = n ?? 10000
    note = ranking
  }
  check(!rest.length && (!n || q.op!=='read'))
  if (n) control?.push(head(n))
  const argv=q.op==='read' || q.op==='search' ? compactCommand(q) :
    ['vif',q.op?'code_query':'web_query',JSON.stringify(q)]
  return {observed:'base',pipelines:[[argv]],...(note?{note}:{})}
}

const field = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const numeric = /^-?\d+(?:\.\d+)?$/
const scalar = /^[\w+./-]{1,80}$/
function clauses(where={}) {
  check(where && typeof where==='object' && !Array.isArray(where) && Object.keys(where).length<=16)
  const out=[]
  for (const [k,v] of Object.entries(where)) {
    check(field.test(literal(k)))
    if (Array.isArray(v)) {
      check(v.length===2 && v.every(n=>typeof n==='number' && numeric.test(n)) && v[0]<=v[1])
      out.push(k+':>=:'+v[0],k+':<=:'+v[1])
    } else {
      check(['number','boolean','string'].includes(typeof v))
      if (typeof v==='string') literal(v)
      const cmp = /^(>=?|<=?)(-?\d+(?:\.\d+)?)$/.exec(String(v))
      check(cmp || scalar.test(v))
      out.push(k+':'+(cmp ? cmp[1]+':'+cmp[2] : '=:'+v))
    }
  }
  return out.join(',')
}

// -v operands are strictly encoded data. No interpolation into awk source,
// user regex evaluation, redirection, system(), or externally named files.
const selectRecords = [
  'BEGIN{n=split(W,t,",")}',
  '{for(k in f)delete f[k]; s=$0;',
  'if(s~/^[ ]*[{]/){gsub(/[{}",]/," ",s);gsub(/ *: */,"=",s)}',
  'm=split(s,a,/[[:space:]]+/);',
  'for(i=1;i<=m;i++){j=index(a[i],"=");if(j>1)f[substr(a[i],1,j-1)]=substr(a[i],j+1)}',
  'for(i=1;i<=n;i++){split(t[i],p,":");if(!(p[1] in f))next;',
  'v=f[p[1]];c=p[2];x=p[3];if(c=="="){if("x" v != "x" x)next;continue}',
  'if(v!~/^-?[0-9]+([.][0-9]+)?$/)next;',
  'if((c==">="&&v+0<x+0)||(c=="<="&&v+0>x+0)||(c==">"&&v+0<=x+0)||(c=="<"&&v+0>=x+0))next}',
  'if(G!=""&&!(G in f))next;if(U!=""&&(f[U]==""||seen[f[U]]++))next;',
  'if(G=="")print $0;else print f[G]}'
].join(' ')

function aggregate(q) {
  const paths = list(q.paths).map(path)
  const group = q.group_by ?? '', unique = q.unique_by ?? '', where = clauses(q.where)
  if (q.group_by!==undefined) check(field.test(literal(group)))
  if (q.unique_by!==undefined) check(field.test(literal(unique)))
  const mode=q.mode ?? 'rank'
  check(['rank','count','filter'].includes(mode))
  const stages=[]
  if (group || where || unique) {
    stages.push(['awk','-v','G='+group,'-v','U='+unique,'-v','W='+where,selectRecords,...paths])
  } else if (mode!=='rank') stages.push(['cat',...paths])
  if (mode==='rank') {
    stages.push(...rank(integer(q.top_k ?? 10)))
    if (stages.length===4) stages[0].push(...paths)
  } else if (mode==='count') stages.push(['wc','-l'])
  else stages.push(head(integer(q.limit ?? 100)))
  return {pipelines:[stages],note:group || where || unique ? records : ranking}
}

function queryOptions(q,fields) {
  keys(q,['op','max_bytes','max_tokens',...fields])
  if (q.max_bytes!==undefined) integer(q.max_bytes,131072,256)
  if (q.max_tokens!==undefined) integer(q.max_tokens,131072,64)
}
function ranges(q,max=8) {
  if (q.ranges===undefined) {
    queryOptions(q,['paths'])
    return list(q.paths).map(p=>({path:path(p)}))
  }
  queryOptions(q,['ranges'])
  return list(q.ranges,max).map(r=>{
    keys(r,['path','start','end'])
    path(r.path)
    if (r.start!==undefined) integer(r.start,2147483647)
    if (r.end!==undefined) integer(r.end,2147483647,r.start ?? 1)
    return r
  })
}

function keywords(query) {
  const words = literal(query).match(/[a-zA-Z_][a-zA-Z_0-9]{1,79}/g) ?? []
  const terms = words.filter(w=>!/^(where|how|is|does|the|can|we|which|what|when|in|on|with|and|for|to|defined?|are|find|this|that|implemented)$/i.test(w))
  check(terms.length)
  return [...new Set(terms)].slice(0,8).join('|')
}

function code(q, nested=false, lineCap) {
  if (q.op==='batch') {
    check(!nested)
    queryOptions(q,['queries','context_lines'])
    if (q.context_lines!==undefined) integer(q.context_lines,10,0)
    const parts=list(q.queries).map(item=>code(item.op==='search' ? {context_lines:q.context_lines,...item} : item,true))
    return {pipelines:list(parts.flatMap(p=>p.pipelines)),note:parts.find(p=>p.note)?.note}
  }
  if (q.op==='read') {
    const rs = ranges(q)
    if (rs.every(r=>!r.start && !r.end)) return {pipelines:[[['cat',...rs.map(r=>r.path)]]]}
    return {pipelines:rs.map(r=>{
      if (!r.end && !r.start) return [['cat',r.path]]
      if ((r.start ?? 1)===1 && r.end && r.end<=10000) return [[...head(r.end),r.path]]
      return [['sed','-n',(r.start ?? 1)+','+(r.end ?? '$')+'p',r.path]]
    })}
  }
  if (q.op==='aggregate') {
    queryOptions(q,['paths','where','group_by','unique_by','top_k','mode','limit'])
    return aggregate(q)
  }
  const op=q.op
  check(['files','locate','trace','search'].includes(op))
  const graph=op==='locate' || op==='trace'
  queryOptions(q,['paths','globs','limit','respect_gitignore',
    ...(op==='files'?[]:op==='locate'?['query']:['pattern','ignore_case','context_lines']),
    ...(op==='search'?['fixed_strings']:[]),...(graph?['depth','include_tests']:[])])
  for (const key of ['respect_gitignore','ignore_case','include_tests','fixed_strings']) {
    if (q[key]!==undefined) check(typeof q[key]==='boolean')
  }
  if (q.depth!==undefined) integer(q.depth,4)
  const args=[...ripgrep,op==='files'?'--files':'-n']
  if (q.respect_gitignore===false) args.push('--no-ignore')
  if (q.fixed_strings) args.push('-F')
  if (op==='locate' || q.ignore_case) args.push('-i')
  const context=integer(q.context_lines ?? (graph && q.limit!==1?2:0),10,0)
  if (context) args.push('-C',String(context))
  if (q.globs!==undefined) for (const g of list(q.globs)) args.push('-g',glob(g))
  args.push('--')
  if (op!=='files') args.push(op==='locate'?keywords(q.query):literal(q.pattern))
  args.push(...list(q.paths ?? ['.']).map(path))
  const pipeline=[args]
  // A shell head caps output lines, including context. Preserve that process
  // on both sides, even for a single file. rg -m would cap matches per file.
  if (lineCap!==undefined) pipeline.push(head(Math.min(lineCap,integer(q.limit ?? lineCap))))
  else if (q.limit!==undefined || graph) pipeline.push(head(integer(q.limit ?? 8)))
  return {pipelines:[pipeline],note:graph?lexical:op==='files'?files:search}
}

function urlsOf(q,observed=false) {
  const allowed=['selector','path','format','query','filter','first_match','include_chrome','columns']
  const validate = r=>{
    for (const k of allowed) {
      if (r[k]===undefined) continue
      if (k==='columns') list(r[k]).forEach(c=>literal(c))
      else if (k==='first_match'||k==='include_chrome') check(typeof r[k]==='boolean')
      else literal(r[k])
    }
  }
  queryOptions(q,['urls','requests',...allowed,...(observed?['follow_links']:[])])
  if (q.follow_links!==undefined) {
    keys(q.follow_links,['selector','pattern','max_pages'])
    for (const k of ['selector','pattern']) if (q.follow_links[k]!==undefined) literal(q.follow_links[k])
    if (q.follow_links.max_pages!==undefined) integer(q.follow_links.max_pages,16)
  }
  check(!Object.hasOwn(q,'op') && (q.urls===undefined)!==(q.requests===undefined))
  validate(q)
  const urls = q.urls!==undefined ? list(q.urls) : list(q.requests).map(r=>{
    keys(r,['url',...allowed])
    validate(r)
    return r.url
  })
  check(urls.every(webURL))
  return urls
}

function readSpec(spec) {
  const [file,lines,...extra]=spec.split(':')
  check(!extra.length)
  const r={path:path(file)}
  if (lines!==undefined) {
    const match=/^(\d+)(?:-(\d*))?$/.exec(lines)
    check(match)
    r.start=decimal(match[1],2147483647)
    if (match[2]!=='') r.end=decimal(match[2]??match[1],2147483647)
    check(!r.end || r.end>=r.start)
  }
  return r
}

function shortcut(command,args) {
  // Both graph queries map to the same approximate stock keyword search.
  if (command==='pack') command='locate'
  check(['web','locate','agg','read','search'].includes(command))
  const q = command==='web' ? {urls:[]} : command==='agg' ? {op:'aggregate',paths:[]} :
    command==='read' ? {op:'read',ranges:[]} : {op:command}
  let positional=false
  for (let i=0;i<args.length;i++) {
    const a=args[i]
    if (command==='read') {
      if (positional || !a.startsWith('-')) {q.ranges.push(readSpec(a));continue}
      if (a==='--') {positional=true;continue}
      if (a==='--no-headers') {check(!args.includes('--json'));continue}
    }
    if (command==='search') {
      if (positional || !a.startsWith('-')) {
        if (q.pattern===undefined) q.pattern=literal(a)
        else (q.paths??=[]).push(path(a))
        continue
      }
      if (a==='--') {positional=true;continue}
      if (a==='-n') continue
      if (a==='-F' || a==='--fixed-strings') {check(!q.fixed_strings);q.fixed_strings=true;continue}
      if (a==='-i' || a==='--ignore-case') {check(!q.ignore_case);q.ignore_case=true;continue}
      if (a.startsWith('-C') || a==='--context' || a.startsWith('--context=')) {
        const n=a.startsWith('--context=')?a.slice(10):a.startsWith('-C') && a.length>2?a.slice(2):args[++i]
        check(q.context_lines===undefined && /^\d+$/.test(n))
        q.context_lines=integer(Number(n),10,0)
        continue
      }
    }
    if (a==='--json') continue
    if (a==='--no-tests' && command==='locate') { q.include_tests=false; continue }
    if (a==='--first-match' && command==='web') { q.first_match=true; continue }
    if ((a==='--follow' || a.startsWith('--follow=')) && command==='web') {
      check(!q.follow_links)
      const n = a.includes('=') ? a.slice(9) : /^\d+$/.test(args[i+1]) ? args[++i] : '8'
      q.follow_links={max_pages:decimal(n,16)}
      continue
    }
    if (!a.startsWith('-')) {
      if (command==='locate') { check(!q.query); q.query=a }
      else (q.urls ?? q.paths).push(a)
      continue
    }
    check(/^--[a-z-]+(?:=.+)?$/.test(a))
    let key=a.split('=')[0].slice(2).replaceAll('-','_')
    const value=a.includes('=') ? a.slice(a.indexOf('=')+1) : args[++i]
    check(value && !value.startsWith('--'))
    if (command==='agg' && ['unique','dedupe'].includes(key)) key='unique_by'
    if (key==='root' && command!=='web' && value==='.') continue
    check(['max_bytes','max_tokens'].includes(key) ||
      (command==='web' && ['query','selector','filter','path','format'].includes(key)) ||
      (command==='locate' && ['paths','globs','depth','limit'].includes(key)) ||
      (command==='search' && ['globs','limit'].includes(key)) ||
      (command==='agg' && ['group_by','unique_by','where','top','mode'].includes(key)))
    if (key==='paths' || key==='globs') {
      const dest = q[key] ??= []
      dest.push(value)
      while (args[i+1] && !args[i+1].startsWith('-')) dest.push(args[++i])
    } else if (key==='where' && command==='agg') {
      q.where ??= Object.create(null)
      for (const predicate of value.split(',')) {
        const m = /^([A-Za-z_]\w*)(=|>=?|<=?)([\w+./-]+)$/.exec(predicate.trim())
        check(m && !Object.hasOwn(q.where,m[1]))
        const range=/^(-?\d+)\.\.(-?\d+)$/.exec(m[3])
        q.where[m[1]]=m[2]!=='=' ? m[2]+m[3] : range ? [Number(range[1]),Number(range[2])] : m[3]
      }
    } else {
      if (key==='top') key='top_k'
      check(!Object.hasOwn(q,key))
      if (['depth','limit','top_k','max_bytes','max_tokens'].includes(key)) q[key]=decimal(value,131072)
      else q[key]=value
    }
  }
  return q
}

function queryArg(command, args) {
  if (!['code_query','web_query'].includes(command)) return shortcut(command,args)
  check(args.length===1)
  const q = JSON.parse(args[0])
  check(q && typeof q==='object' && !Array.isArray(q))
  return q
}
function bounded(argv) {
  list(argv,argv[0]==='vif' && argv[1]==='read'?136:96)
  for (const a of argv) check(typeof a==='string' && a.length<=16384 && !/[\x00-\x1f\x7f]/.test(a))
}

function searchInputs(argv) {
  const rg=argv[0]==='rg'
  const recursive=!rg && argv[1]==='-r'
  if (recursive) check(argv[2]==='-D' && argv[3]==='skip')
  if (rg) check(argv[1]==='--no-config' && argv[2]==='--no-follow' && ['-n','--files','--no-heading'].includes(argv[3]))
  let i=rg || recursive ? 4 : 1
  while (argv[i]!== (rg?'--':'-e')) {
    const a=argv[i++]
    if (a==='-C') decimal(argv[i++],10)
    else if (a==='-m') decimal(argv[i++])
    else if (rg && a==='-g') glob(argv[i++])
    else if (recursive && a?.startsWith('--include=')) glob(a.slice(10))
    else check((rg?['-i','-F','-H','-w','--no-ignore']:['-n','-i','-F','-E','-H','-I','-w']).includes(a))
  }
  i++
  if (!rg || argv[3]!=='--files') literal(argv[i++])
  check(argv.length-i<=8 && (!recursive || i<argv.length))
  return argv.slice(i).map(path)
}

// Only explicit project files. A bare blob ID searches private caches and
// non-JSON stats can open a second, implicit ab.jsonl beside the input.
const usageCounts = '{t=o="";for(i=2;i<=NF-2;i+=2)if($(i+1)~/^ *: *$/){if($i=="tool")t=$(i+2);if($i=="op")o=$(i+2)}if(t!="")n[t ":" o]++}END{for(k in n)print n[k],k}'
function report(command,args) {
  if (command==='stats') {
    const file=path(args.find(a=>!a.startsWith('-')))
    check(file.endsWith('.jsonl') && args.includes('--json') && new Set(args).size===args.length &&
      args.every(a=>a===file || a==='--json' || a==='--by-cmd'))
    return {file,pipelines:[[['awk','-F','"',usageCounts,file]]],note:usage}
  }
  check(command==='blob' && (args.length===1 || args.length===3))
  const [target,option,value]=args
  const r=readSpec(target)
  check(/(?:^|\/)[a-f0-9]{16}\.txt$/.test(r.path))
  if (option!==undefined) {
    check(!r.start && ['--head','--lines'].includes(option))
    if (option==='--head') r.end=decimal(value)
    else Object.assign(r,readSpec(target+':'+value))
  }
  check(!r.start || r.end<=100000000)
  return {file:r.path,...code({op:'read',ranges:[r]})}
}

function awkPaths(a) {
  if (a.length===5 && a[1]==='-F' && a[2]==='"' && a[3]===usageCounts && a[4].endsWith('.jsonl'))
    return [path(a[4])]
  if (a[1]==='-v' && [columnPrint,columnCounts].includes(a[3])) {
    check(/^N=\d+$/.test(a[2]) && a.length<=12)
    decimal(a[2].slice(2),64)
    return a.slice(4).map(path)
  }
  check(a[1]==='-v' && a[3]==='-v' && a[5]==='-v' && a[7]===selectRecords)
  for (const [i,prefix] of [[2,'G='],[4,'U=']])
    check(a[i].startsWith(prefix) && (a[i]===prefix || field.test(a[i].slice(2))))
  check(a[6].startsWith('W='))
  if (a[6]!=='W=') for (const part of list(a[6].slice(2).split(','),32)) {
    const bits=part.split(':')
    check(bits.length===3 && field.test(bits[0]) && /^(=|>=?|<=?)$/.test(bits[1]) && scalar.test(bits[2]))
  }
  return list(a.slice(8)).map(path)
}

function vifInputs([,name,...args],paired) {
  if (name==='blob' || name==='stats') return {paths:[report(name,args).file],urls:[]}
  check(['code_query','web_query','locate','pack','agg','web','read','search'].includes(name))
  const q=queryArg(name,args)
  if (name==='web_query') return {paths:[],urls:urlsOf(q)}
  if (name==='web') {
    const canonical=localWeb(q,args.includes('--json'))
    check(JSON.stringify(canonical.slice(2))===JSON.stringify(args))
    return {paths:[],urls:q.urls}
  }
  if (['locate','pack','agg','read','search'].includes(name)) {
    // Accept exactly the generated shortcut form at the process boundary.
    const canonical=localShortcut(name,q,args.includes('--json'),args.includes('--no-headers'))
    check(JSON.stringify(canonical.slice(2))===JSON.stringify(args))
    // The stock comparison reads the full ranges. Match that scope for a
    // local pair only, after validating the original command. Keep explicit
    // match counts (including grep | head) distinct from our safety ceiling.
    if (paired && !args.includes('--json') && (name==='read' || name==='search')) {
      const timed={...q,max_bytes:131072,max_tokens:32768}
      if (name==='search') timed.limit??=10000
      const argv=localShortcut(name,timed,false,name==='read' && q.ranges.length>1)
      return {paths:name==='read'?q.ranges.map(r=>r.path):(q.paths??['.']).map(path),urls:[],
        timedArgs:argv.slice(2),matchBudget:q.limit?timed.max_bytes:undefined}
    }
    if (name==='read') return {paths:q.ranges.map(r=>r.path),urls:[]}
    if (name==='search' && q.limit && !args.includes('--json'))
      return {paths:(q.paths??['.']).map(path),urls:[],matchBudget:Math.min(q.max_bytes??32768,(q.max_tokens??8192)*4)}
    return {paths:(q.paths??['.']).map(path),urls:[]}
  }
  if (q.op==='read') return {paths:ranges(q,128).map(r=>r.path),urls:[]}
  if (q.op==='batch') {
    code(q) // Also rejects nested batches and non-code operations.
    const paths=q.queries.flatMap(part=>part.op==='read'?ranges(part).map(r=>r.path):part.paths??['.'])
    return {paths,urls:[]}
  }
  if (q.op==='aggregate' && (q.pattern!==undefined || q.group!==undefined)) {
    queryOptions(q,['mode','paths','top_k','pattern','group'])
    check(q.mode==='rank')
    integer(q.top_k)
    if (q.group!==undefined || q.pattern!==undefined) {
      check(q.group===1)
      literal(q.pattern)
    }
  } else {
    check(['files','search','locate','trace','aggregate'].includes(q.op))
    code(q)
  }
  return {paths:list(q.paths ?? ['.']).map(path),urls:[]}
}

// Only an explicit rerun can request this recipe. The executor pins the GET
// and substitutes its single-use loopback address before starting vif.
function localWeb(q,json) {
  const urls=urlsOf(q)
  check(urls.length===1 && q.urls)
  const out=['vif','web',urls[0]]
  for (const k of ['query','selector','filter','path','format','max_bytes','max_tokens'])
    if (q[k]!==undefined) out.push('--'+k.replace('_','-'),String(q[k]))
  if (q.first_match) out.push('--first-match')
  if (json) out.push('--json')
  return out
}

function localShortcut(name,q,json,noHeaders=false) {
  const out=['vif',name]
  let trailing=[]
  if (name==='read') {
    for (const r of ranges(q,128)) {
      const start=r.start??1
      const lines=r.end===start?String(start):start+'-'+(r.end??'')
      out.push(r.path+(r.start || r.end?':'+lines:''))
    }
    if (noHeaders) out.push('--no-headers')
  } else {
    code(q) // Require the same strict option and path checks as the translation.
    if (name==='search') {
      check(q.respect_gitignore===undefined && !['--json','--no-headers'].includes(q.pattern))
      if (q.fixed_strings) out.push('-F')
      const operands=[q.pattern,...(q.paths??[])]
      if (q.pattern.startsWith('-')) trailing=['--',...operands]
      else out.push(...operands)
      if (q.ignore_case) out.push('-i')
      if (q.context_lines!==undefined) out.push('-C',String(q.context_lines))
    } else out.push(...(name==='locate' || name==='pack'?[q.query]:q.paths))
  }
  if ((name==='locate' || name==='pack') && q.paths) out.push('--paths',...q.paths)
  if (q.globs) out.push('--globs',...q.globs)
  if (q.include_tests===false) out.push('--no-tests')
  for (const [key,value] of Object.entries(q.where??{})) {
    const cond=Array.isArray(value)?'='+value.join('..'):/^[<>]/.test(value)?value:'='+value
    out.push('--where',key+cond)
  }
  for (const k of ['depth','limit','top_k','mode','group_by','unique_by','max_bytes','max_tokens'])
    if (q[k]!==undefined) out.push(k==='top_k'?'--top':'--'+k.replace('_','-'),String(q[k]))
  if (json) out.push('--json')
  out.push(...trailing)
  check(!out.some(a=>/^--(?:root|log|cache-dir|allow-exec)(=|$)/.test(a)))
  return out
}

// The shell already concatenates multiple reads. Suppress headers only for
// that comparison. Observed vif commands retain their own output options.
export function compactCommand(q) {
  check(['read','search'].includes(q.op))
  if (q.op==='search') return localShortcut('search',q,false)
  const rs=ranges(q,128)
  if (rs.length===1) return localShortcut('read',q,false)
  return localShortcut('read',{max_bytes:131072,max_tokens:32768,...q},false,true)
}

// Merge only adjacent generated read recipes. Keep each range, including
// repeated paths, in order. Each search maps directly to one invocation.
// Combining patterns would lose repeated matches, ordering and per-query limits.
export function batchReads(pipelines) {
  const out=[]
  let pending=[]
  function flush() {
    if (pending.length===1) out.push(pending[0].pipeline)
    if (pending.length>1) {
      const ranges=pending.flatMap(p=>p.ranges)
      const argv=compactCommand({op:'read',ranges})
      check(stepInputs(argv))
      out.push([argv])
    }
    pending=[]
  }
  for (const pipeline of pipelines) {
    const [name,command,...args]=pipeline[0]
    if (pipeline.length===1 && name==='vif' && command==='read') {
      check(stepInputs(pipeline[0]))
      pending.push({pipeline,ranges:ranges(queryArg(command,args),128)})
      continue
    }
    flush()
    out.push(pipeline)
  }
  flush()
  return out
}

// Preserve the actual number and kind of stock processes. A sed starting at
// line 1 must still time sed, and cat | head must still launch both tools.
function readControl(stages,q) {
  const rs=ranges(q)
  const cat=stages[0][0]==='cat'
  const last=stages.at(-1)[0]
  const pipeline=[]
  if (cat) {
    pipeline.push(['cat',...(stages[0][1]==='-n'?['-n']:[]),...rs.map(r=>r.path)])
  }
  if (last!=='cat') {
    // Multiple operands change header and line-number semantics.
    check(rs.length===1 && (last==='head' || last==='sed'))
    const {path,start,end}=rs[0]
    const argv=last==='head' ? head(end) : ['sed','-n',start+','+(end ?? '$')+'p']
    if (!cat) argv.push(path)
    pipeline.push(argv)
  }
  return [pipeline]
}

// Rebuild each operation to time both sides on the same clock. A second
// public GET is never part of automatic observation or clock correction.
export function localTimingPlan(stages,plan,{allowWeb=false}={}) {
  try {
    check(plan)
    const [[exe,command,...args]]=stages
    let control
    if (exe==='curl' || (exe==='vif' && ['web','web_query'].includes(command))) {
      check(allowWeb===true && stages.length===1)
      if (exe==='curl') {
        const q=JSON.parse(stock(stages).pipelines[0][0][2])
        control=[[[...curl,urlsOf(q)[0]]]]
      } else {
        const q=queryArg(command,args)
        check(urlsOf(q).length===1)
        control=[[command==='web'?localWeb(q,args.includes('--json')):['vif','web_query',JSON.stringify(q)]]]
      }
    } else if (exe==='vif' && ['blob','stats'].includes(command)) {
      check(stages.length===1)
      control=[stages]
    } else if (exe==='vif') {
      check(['locate','pack','agg','code_query','read','search'].includes(command))
      const q=queryArg(command,args)
      const argv=command==='code_query'?['vif','code_query',JSON.stringify(q)]:
        localShortcut(command,q,args.includes('--json'),args.includes('--no-headers'))
      control=[[argv]]
      if (stages.length>1) {
        check(stages.length===2 && stages[1][0]==='head')
        const {n,paths}=takeHead(stages[1])
        check(!paths.length)
        control[0].push(head(n))
      }
    } else {
      const [,name,...args]=plan.pipelines[0][0]
      check(['code_query','read','search'].includes(name))
      const q=queryArg(name,args)
      if (q.op==='read') control=readControl(stages,q)
      else {
        const pipeline=[]
        stock(stages,pipeline)
        control=[pipeline]
      }
      check(control.length===1 && control[0].length===stages.length &&
        control[0].every((argv,i)=>argv[0]===stages[i][0]))
    }
    for (const pipeline of control) for (const argv of pipeline) {
      const spec=stepInputs(argv)
      check(spec && (!spec.urls.length || allowWeb===true))
    }
    return control
  } catch { return null }
}

// Revalidate generated stages at the execution boundary. For stock tools
// paths are terminal arguments except in find's exact, non-following template.
export function stepInputs(argv,{paired=false}={}) {
  try {
    bounded(argv)
    const [name,...args]=argv
    let paths=[]
    if (name==='vif') return vifInputs(argv,paired)
    if (name==='curl') {
      check(argv.length===curl.length+1 && curl.every((arg,i)=>arg===argv[i]) && webURL(argv.at(-1)))
      return {paths:[],urls:[argv.at(-1)]}
    }
    if (name==='rg' || name==='grep') paths=searchInputs(argv)
    else if (name==='find') {
      const control=[]
      paths=findQuery(['find',...args.slice(1)],control).paths
      check(JSON.stringify(argv)===JSON.stringify(control[0]))
    }
    else if (name==='cat') paths=list(args[0]==='-n'?args.slice(1):args).map(path)
    else if (name==='sed') {
      check((args.length===2 || args.length===3) && args[0]==='-n' && /^\d+,(\d+|\$)p$/.test(args[1]))
      paths=args.slice(2).map(path)
    } else if (name==='head') {
      check(args[0]==='-n')
      decimal(args[1])
      paths=args.slice(2).map(path)
    } else if (name==='awk') paths=awkPaths(argv)
    else if (name==='sort') {
      if (!orders.some(order=>matches(argv,order))) paths=args.map(path)
    } else check((name==='uniq' && args.length===1 && args[0]==='-c') ||
      (name==='wc' && args.length===1 && args[0]==='-l'))
    return {paths,urls:[]}
  } catch { return null }
}

export function planStep(stages) {
  try {
    list(stages,8).forEach(bounded)
    for (const a of stages.flat()) literal(a,16384)
    const [[exe,command,...args],...tail] = stages
    let result
    if (exe==='vif' && ['blob','stats'].includes(command)) {
      check(!tail.length)
      const {pipelines,note}=report(command,args)
      result={observed:'vif',pipelines,note}
    } else if (exe==='vif') {
      const q = queryArg(command,args)
      let lineCap
      if (tail.length) {
        check(tail.length===1 && tail[0][0]==='head')
        const {n,paths}=takeHead(tail[0])
        check(!paths.length)
        if (['read','search','locate','pack'].includes(command) && !args.includes('--json')) lineCap=n
      }
      const out = command==='web' || command==='web_query'
        ? {pipelines:urlsOf(q,true).map(url=>[[...curl,url]]),note:web} : code(q,false,lineCap)
      // A single stock read pipeline can use exactly the same output cap.
      // Separate ranges need a shared cap, not one head per range.
      if (command==='read' && lineCap && out.pipelines.length===1)
        out.pipelines[0].push(head(lineCap))
      else if (tail.length) out.note ??= projection
      result={observed:'vif',...out}
    } else result=stock(stages)
    for (const pipeline of list(result.pipelines)) for (const argv of list(pipeline)) check(stepInputs(argv))
    return result
  } catch { return null }
}
