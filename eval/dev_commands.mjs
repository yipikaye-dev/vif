// Additional *observed* local development commands. Never execute recorded
// text or use these rules to grant a command access to the real workspace.
import {literalStages} from './live_guard.mjs'

const bin = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\//
const shell = /^(?:zsh|sh|bash)$/

// The read-step translator deliberately rejects redirections, globs and ||.
// For clone eligibility only, retain literal file targets for scope checks.
// No variable or command expansion, subshells, heredocs or background jobs.
function devStages(text) {
  const token=/[ \t]+|&&|\|\||[|;\n]|\d*>&[012]|\d*(?:>>?|<)|(?:[\w./:+,@%*=?!-]+|\{[\w.-]+(?:,[\w.-]+){1,31}\}|'[^']*'|"(?:[^"\\$\x60!]|\\["\\])*"|\\ )+/y
  const parts=[]
  let args=[],files=[],redirect=false
  while (token.lastIndex<text.length) {
    const m=token.exec(text)
    if (!m) return null
    const s=m[0]
    if (/^[ \t]/.test(s)) continue
    if (/^[|;&\n]/.test(s)) {
      if (redirect) return null
      if (!args.length && s==='\n') continue
      if (!args.length) return null
      parts.push({args,files,next:s})
      args=[]; files=[]
    } else if (/^\d*[<>]/.test(s)) {
      if (redirect) return null
      redirect=!s.includes('&')
    } else {
      // A single literal basename list, e.g. src/{a,b}.js. Validate every
      // resulting operand. No ranges, nested braces or generated options.
      if (/[{}]/.test(s) && !/['"]/.test(s)) {
        const list=/^([\w./-]*)\{([\w.,-]+)\}([\w.-]*)$/.exec(s)
        if (!list || redirect || !args.length) return null
        for (const leaf of list[2].split(',')) {
          const value=list[1]+leaf+list[3]
          if (value.startsWith('-')) return null
          args.push(value)
        }
        continue
      }
      const word=s.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\ /g,(_,a,b)=>a??b?.replace(/\\(["\\])/g,'$1')??' ')
      if (redirect) { files.push(word); redirect=false }
      else args.push(word)
    }
  }
  if (redirect || (!args.length && ['|','||','&&'].includes(parts.at(-1)?.next))) return null
  if (args.length) parts.push({args,files,next:''})
  return parts
}

export function stages(command,dev=false) {
  const parse=s=>literalStages(s) ?? (dev?devStages(s):null)
  const parts=typeof command==='string' ? parse(command) :
    Array.isArray(command) && command.every(x=>typeof x==='string') ? [{args:command,next:''}] : null
  const a=parts?.[0]?.args
  if (parts?.length===1 && !parts[0].files?.length && a.length===3 &&
      shell.test(a[0].replace(bin,'')) && /^-l?c$/.test(a[1])) return parse(a[2])
  return parts
}

// Only peel wrappers with transparent semantics. Reject environment settings
// which could change a shell, load user code or redirect writes elsewhere.
export function unwrap(args) {
  let i=0
  if (args[i]?.replace(bin,'')==='env') i++
  while (args[i]==='VIF_LOG=' || /^(?:CI|NO_COLOR|FORCE_COLOR|NODE_ENV|LC_ALL|LANG|TZ|PYTHONDONTWRITEBYTECODE|VIF_ENABLE_PDF|VIF_REQUIRE_HTTP2|VIF_JSON_ENGINE)=[\w.-]*$/.test(args[i])) i++
  if (['command','time'].includes(args[i]?.replace(bin,''))) i++
  if (args[i]?.replace(bin,'')==='timeout' && /^\d+[smh]?$/.test(args[i+1])) i+=2
  return [args[i]?.replace(bin,'')??'',...args.slice(i+1)]
}

export function externalCommand(command) {
  const s=Array.isArray(command) ? command.filter(v=>typeof v==='string').join(' ') : typeof command==='string' ? command : ''
  return /(?:^|[\s(;&|/'"])(?:brew\s+(?:install|uninstall|upgrade)|git\s+(?:[^\n;&|]*\s+)?(?:push|pull|fetch|clone|ls-remote)|gh|glab|(?:npm|npx|yarn|pnpm|cargo|docker|podman)\s+(?:[^\n;&|]*\s+)?(?:publish|push|pull|login|logout|deploy|deployments)|ssh|scp|rsync|curl|wget|sftp|nc|http|https|launchctl|osascript|sudo|systemctl|pkill|kill|killall)(?=[\s;&|'"]|$)/i.test(s)
}

// Additional git views beyond the narrow step translator. Never treat branch
// creation/deletion, configuration, output paths or helper flags as reads.
export function gitRead(args,ref) {
  let i=0
  while (args[i]==='--no-pager' || args[i]==='-C') {
    if (args[i++]==='-C') {
      if (!args[i] || args[i].startsWith('-')) return false
      ref(args[i++],'dir')
    }
  }
  const op=args[i++]
  if (!['status','diff','log','show','branch','rev-parse','ls-files'].includes(op)) return false
  let paths=false,list=false
  for (const arg of args.slice(i)) {
    if (op==='branch') {
      if (arg==='--list' || arg==='-l') list=true
      else if (!/^-(?:[arv]+|-(?:all|remotes|show-current|merged|no-merged|no-color|format=.+|sort=.+))$/.test(arg) &&
               !(list && !arg.startsWith('-'))) return false
    }
    if (arg==='--') { paths=true; continue }
    if (!paths && arg.startsWith('-')) {
      if ('--output'.startsWith(arg.split('=',1)[0]) ||
          /^--(?:output|ext-diff|textconv|exec-path|config|paginate|open-files-in-pager|recurse-submodules|local-env-vars|parseopt|pathspec-from-file|git-dir|work-tree|show-signature)|^-O/.test(arg)) return false
    } else if (paths || arg.includes('/') || arg.startsWith('.')) ref(arg.replace(/^[\w.~^-]+:/,''),'read')
  }
  return true
}

// This is a denylist for classifying *past* calls. No shell text or code
// from the session reaches a subprocess. The actual boundary is the Codex
// offline sandbox and each arm's separate filtered project copy.
const host = /(?:^|[\s;|&'"])(?:brew\s+(?:install|upgrade|uninstall)|(?:make|cmake|ninja|cargo|go|swift)\b[^\n;&|]*\s(?:--)?(?:un)?install|(?:npm|pnpm|yarn)\b[^\n;&|]*\s(?:--global|-g|--(?:token|password|auth)(?:=[^\s]+)?))(?=$|[\s;&|'"])/i
const externalScript = /\b(?:fetch|(?:requests|axios|http|https)\.(?:post|put|patch|delete|request)|urlopen)\s*\(|\b(?:git|npm|docker)['"]\s*,\s*['"](?:push|login|publish|pull|fetch)\b/i

export function hostAction(text) {
  return externalCommand(text) || host.test(text) || externalScript.test(text) ||
    /\bgit\s+(?:[^\n;&|]*\s+)?(?:remote|submodule)\s+update\b/i.test(text)
}

// A literal test title can mention an external command. Only remove the
// test-name argument on known runners, leaving every other operand intact.
export function devOperands(name,args) {
  if (!(name==='node' && args.includes('--test') ||
        ['npm','pnpm','yarn'].includes(name) && (args[0]==='test'||args[0]==='run'&&args[1]==='test'))) return args
  const flags=/^--(?:test-name-pattern|test-skip-pattern|testNamePattern|testPathPattern)$/
  return args.filter((arg,i)=>!flags.test(arg.split('=',1)[0]) &&
      !(i>0 && flags.test(args[i-1]) && !arg.startsWith('-')))
}

// Inspect literal path references in scripts, heredocs and inline programs.
// Dynamic expressions are never expanded, evaluated, or sent to a shell.
export function scriptScope(text,ref) {
  if (/[\x00]|(?:^|[\s"'=<>(])(?:~\/|\$(?:HOME|\{HOME\})\/|(?:\.\.\/)+)/m.test(text)) return false
  for (const match of text.matchAll(/(?:^|[ \t("'=,>])((?:\/|\.{1,2}\/)[^ \t\r\n"'();,<>|&]+)/gm)) {
    const path=match[1]
    if (path==='/dev/null' || /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/[\w+-]+$/.test(path)) continue
    ref(path,'dev')
  }
  return true
}

export function localDev(name,args,ref) {
  if (hostAction([name,...args].join(' '))) return false
  if (name==='git' && args.some(a=>a==='-c' || a.startsWith('--config'))) return false
  if (name.startsWith('/') || name.startsWith('../')) ref(name,'dev')
  for (let i=0;i<args.length;i++) {
    const arg=args[i]
    if (!arg || arg==='--' || arg==='/dev/null') continue
    if (arg.includes('\n') || (/^(?:node|python[\d.]*|bash|zsh|sh|perl|ruby|npx)$/.test(name) &&
        /^-\w*[cep]$/.test(args[i-1])) || (name==='sed' && /^[sy]\W/.test(arg))) {
      if (!scriptScope(arg,ref)) return false
      continue
    }
    let path=arg
    if (arg.startsWith('-')) {
      if (arg.includes('=')) path=arg.slice(arg.indexOf('=')+1)
      else if (/^-[BCSfoPtI].+/.test(arg)) path=arg.slice(2)
      else if (arg.includes('/')) return false
      else continue
    } else if (/^[\w.-]+=/.test(arg)) path=arg.slice(arg.indexOf('=')+1)
    if (!path) continue
    if (/[?*]/.test(path)) path=path.slice(0,path.lastIndexOf('/')+1)||'.'
    if (path.startsWith('$')) return false
    if (path.includes('/') || path.startsWith('.') || /^(?:cp|mv|rm|touch|mkdir|tee|rmdir)$/.test(name))
      ref(path,'dev')
  }
  return true
}
