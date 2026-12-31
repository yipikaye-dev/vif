// Split observed shell text into candidate reads, never into executable shell
// strings. Every candidate still needs the planner and runner's argv checks.
import {literalStages} from './live_guard.mjs'

const shell=/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)$/
const env=/^(?:\/(?:usr\/)?bin\/)?env$/
const benign=/^(?:VIF_LOG=|VIF_AB_LOG=|VIF_WEB_CACHE=0|NO_COLOR=[01]?|FORCE_COLOR=0|(?:LC_ALL|LC_CTYPE|LANG)=(?:POSIX|C(?:\.(?:UTF|utf)-?8)?)|TZ=UTC)$/
const supported=/^(?:(?:\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/)?(?:cat|head|sed|rg|grep|find|awk|sort|uniq|curl)|(?:.*\/)?vif|cd)$/
const scope=/^(?:cd|pushd|popd|chdir|dirs|source|\.|eval|exec|alias|function|exit|return|if|for|while|until|case|select)$/
const maxParts=64
const invalid=next=>({args:[],next:next??';',invalid:true})

function strip(argv) {
  let i=0
  while (benign.test(argv[i])) i++
  if (env.test(argv[i])) {
    if (argv[++i]==='--') i++
    while (benign.test(argv[i])) i++
  }
  return argv.slice(i)
}

// literalStages deliberately rejects string concatenation. Normalize the
// common empty or quoted assignment syntax only in a leading environment.
function assignments(chunk) {
  const token=/(?:(\w+=)(?:(['"])([\w.-]*)\2|([\w.-]*))|(?:\/usr\/bin\/)?env)[ \t]+/y
  let index=0,prefix=''
  while (index<chunk.length) {
    const m=token.exec(chunk)
    if (!m) break
    index=token.lastIndex
    prefix+=m[1]?m[1]+(m[3]??m[4])+' ':m[0]
  }
  return prefix+chunk.slice(index)
}

function changesScope(args) {
  let i=0
  while (/^(?:command|builtin|time|\w+=.*)$/.test(args[i])) i++
  return scope.test(args[i])
}

// Only accept a pipeline as one unit. A redirect on its last command or an
// unknown consumer must never turn the left side into a standalone read.
function candidate(parts,next,out) {
  const group=parts.map(p=>({args:strip(p.args),next:p.next}))
  if (group.some(p=>changesScope(p.args)) && !(group.length===1 && group[0].args[0]==='cd')) {
    out.push(invalid(next))
    return true
  }
  if (!group.length || group.length>8 || out.length+group.length>maxParts ||
      group.some(p=>!supported.test(p.args[0]))) { out.push(invalid(next)); return false }
  group.at(-1).next=next
  out.push(...group)
  return false
}

// Only unquoted, top-level separators divide statements. Reject an opaque
// construct before interpreting its body or guessing a new working directory.
function split(text) {
  const out=[]
  let start=0,quote='',opaque=false
  function finish(end,next) {
    const chunk=text.slice(start,end).trim()
    if (!chunk) return false
    const parts=opaque?null:literalStages(assignments(chunk))
    opaque=false
    if (!parts || parts.some(p=>p.next && p.next!=='|')) {
      out.push(invalid(next))
      return /(?:^|[\s|&])(?:cd|pushd|popd|chdir|exec|eval|source|alias|if|while|case|for)(?:\s|$)/.test(chunk)
    }
    return candidate(parts,next,out)
  }
  for (let i=0;i<text.length;i++) {
    if (out.length>=maxParts) return out
    const c=text[i],n=text[i+1]
    if (quote==="'") { if (c===quote) quote=''; continue }
    if (c==='\\') { i++; continue }
    if (c==='`' || c==='$' && ['(','{',"'"].includes(n) || (c==='<' || c==='>') && n==='(') {
      // A simple substitution makes only this statement unusable. Stop
      // entirely for anything nested, quoted or otherwise ambiguous.
      const simple=/^(?:`[^`\\'"#<>]*`|[$<>]\([^()'"`\\#<>]*\)|\$\{\w+\})/.exec(text.slice(i))
      if (!simple) return [...out,invalid()]
      opaque=true
      i+=simple[0].length-1
      continue
    }
    if (quote) { if (c===quote) quote=''; continue }
    if (c==="'" || c==='"') { quote=c; continue }
    if (c==='#' && (!i || /[\s;|&]/.test(text[i-1]))) {
      const end=text.indexOf('\n',i)
      if (end>=0 && /\|[ \t]*$/.test(text.slice(start,i))) {
        opaque=true
        i=end
        continue
      }
      if (finish(i,end<0?'':'\n') || end<0) return out
      start=end+1
      i=end
      continue
    }
    if (c==='<' && n==='<') {
      // Skip a simple heredoc including its complete body. Complex or
      // unterminated forms cannot safely supply further statements.
      out.push(invalid())
      const doc=/^<<[ \t]*(['"]?)(\w+)\1[ \t]*\n/.exec(text.slice(i))
      if (!doc || !/^(?:python3?|node|cat|bash|sh|zsh)\b/.test(text.slice(start,i).trim())) return out
      const end=text.indexOf('\n'+doc[2]+'\n',i+doc[0].length-1)
      if (end<0) return out
      start=end+doc[2].length+2
      i=start-1
      continue
    }
    if ('()'.includes(c) || ('{}'.includes(c) && (!i || /[\s;|&]/.test(text[i-1])))) return [...out,invalid()]
    if (c!==';' && c!=='\n' && !(c==='&' && n==='&')) continue
    if (c==='\n' && /\|[ \t]*$/.test(text.slice(start,i))) continue
    const separator=c==='&'?'&&':c
    if (finish(i,separator) || out.length>=maxParts) return out
    start=i+separator.length
    i=start-1
  }
  if (out.length>=maxParts) return out
  if (quote || opaque) out.push(invalid())
  else finish(text.length,'')
  return out
}

export function decodeSteps({tool,args,command}) {
  if (tool) {
    if (!['code_query','web_query'].includes(tool) || !args || typeof args!=='object') return []
    const json=JSON.stringify(args)
    return json.length<=16384 ? [{args:['vif',tool,json],next:''}] : []
  }
  if (Array.isArray(command)) {
    if (!command.length || !command.every(a=>typeof a==='string') || command.join(' ').length>16384) return []
    const argv=strip(command)
    if (!shell.test(argv[0])) {
      const out=[]
      candidate([{args:argv}],'',out)
      return out
    }
    if (argv.length!==3 || !['-lc','-c'].includes(argv[1])) return []
    command=argv[2]
  }
  if (typeof command!=='string' || command.length>16384) return []
  const text=command.trim()
  if (/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s/.test(text)) {
    const wrapper=literalStages(text)
    const argv=wrapper?.[0]?.args
    if (wrapper?.length===1 && argv.length===3 && ['-lc','-c'].includes(argv[1])) return split(argv[2])
  }
  return split(text)
}
