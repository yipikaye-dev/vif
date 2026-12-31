// Inspect evidence of local edits, never execute a recorded command or patch.
// A match only qualifies a prompt for separate runs in isolated project copies.
import {lstatSync} from 'node:fs'
import {isAbsolute,join,relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {commandInfo,fileInputs} from './live_guard.mjs'
import {devOperands,externalCommand,gitRead,hostAction,localDev,scriptScope,stages,unwrap} from './dev_commands.mjs'
import {validPromptText} from './live_privacy.mjs'
import {authenticatedURL,loopbackRead} from './live_context.mjs'
import {cloneExcluded,projectRoot} from './write_clone.mjs'

export {externalCommand}
export const writeReasons = ['external_action','outside_project','unverified_write','unsupported_write']
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const canonical = path => process.platform==='darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/,'/private/$1') : path
const buildDir = /^(?:\.?build|build[-_](?:debug|release|test|dev|out|\d+)|cmake-build-[\w-]+|target|dist|coverage)$/i

function inside(root,base,path,type) {
  if (typeof path !== 'string' || !path.trim() || path.length>4096 || path!==path.trim()) return false
  if (/^file:\/\/(?:localhost)?\//i.test(path) && !/[?#\\]/.test(path)) path=fileURLToPath(path)
  if (/^(?:~|\/\/|[a-z][a-z0-9+.-]*:)|[\\\x00-\x1f\x7f]|\$\{|\$\(/i.test(path) || path.split('/').includes('..')) return false
  const full=canonical(resolve(base,path)), rel=relative(root,full)
  if (!rel) return type!=='edit'
  // Build products are deliberately absent in fresh clones, but can be
  // created/inspected inside the repo. Still check every other component.
  if (rel.split('/').some(n=>cloneExcluded(n) && (type==='edit' || !buildDir.test(n)))) return false
  let current=root
  for (const part of rel.split('/')) {
    current=join(current,part)
    const st=lstatSync(current,{throwIfNoEntry:false})
    // A new, deleted or moved file can be absent after a successful change.
    if (!st) break
    if (current!==full || type==='dir') {
      if (!st.isDirectory()) return false
    } else if (!((type!=='edit' && st.isDirectory()) || (st.isFile() && st.nlink===1))) return false
  }
  return true
}

// Accept one literal argument, never evaluate JS or interpolation.
export function literalPatch(code) {
  const match=/^await\s+tools\.apply_patch\(\s*(.*?)\s*\)$/s.exec(code)
  if (!match) return null
  const arg=match[1]
  if (arg.startsWith('"')) {
    try { return JSON.parse(arg) } catch { return null }
  }
  const raw=/^String\.raw\s*\x60([^\x60]*)\x60$/.exec(arg)
  if (raw) return /\$\{/.test(raw[1]) ? null : raw[1]
  if (!/^'(?:[^'\\\r\n]|\\[\\'nr"])*'$/.test(arg) &&
      !(/^\x60(?:[^\x60\\]|\\[\\'nr"\x60])*\x60$/.test(arg) && !/\$\{/.test(arg))) return null
  return arg.slice(1,-1).replace(/\\(.)/g,(_,c)=>c==='n'?'\n':c==='r'?'\r':c)
}

function targets(patch) {
  if (typeof patch!=='string' || patch.length>2**20) return null
  const lines=patch.trim().split(/\r?\n/)
  if (lines.shift()!=='*** Begin Patch' || lines.pop()!=='*** End Patch') return null
  const paths=[]
  for (let i=0;i<lines.length;) {
    const header=/^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[i++])
    if (!header || paths.length>=512) return null
    paths.push(header[2])
    if (header[1]==='Delete') continue
    let changed=false
    if (header[1]==='Update' && lines[i]?.startsWith('*** Move to: ')) {
      paths.push(lines[i++].slice('*** Move to: '.length))
      changed=true
    }
    for (;i<lines.length && !lines[i].startsWith('*** ');i++) {
      if (lines[i].startsWith('+') || (header[1]==='Update' && lines[i].startsWith('-'))) changed=true
      else if (header[1]!=='Update' || !/^(?: |@@|$)/.test(lines[i])) return null
    }
    if (!changed) return null
    if (header[1]==='Update' && lines[i]==='*** End of File') i++
  }
  return paths.length ? paths : null
}

// Goals, patterns and sed addresses can look like absolute filesystem paths.
// Remove just those data operands before scope checking the actual files.
function readOperands([program,...args]) {
  const name=program.split('/').at(-1)
  if (name==='sed') {
    let i=1
    if (args[i]==='-e') i++
    i++
    while (args[i]==='-e') i+=2
    return args.slice(i)
  }
  if (name!=='rg' && name!=='grep') return args
  const paths=[]
  let pattern=!args.includes('--files'), positional=false
  for(let i=0;i<args.length;i++) {
    const arg=args[i]
    if (!positional && arg.startsWith('-')) {
      if (arg==='--') positional=true
      else if (arg==='-e'||arg==='--regexp') { pattern=false; i++ }
      else if (arg.startsWith('--regexp=')) pattern=false
      else if (arg==='-f') { pattern=false; if(args[i+1])paths.push(args[++i]) }
      else if (/^-(?:[ABCgjtMm]|-(?:context|before-context|after-context|max-count|max-depth|threads|i?glob|include|exclude|exclude-dir|type|type-not|max-filesize|max-columns|sort|sortr|color))$/.test(arg)) i++
    } else if (pattern) pattern=false
    else paths.push(arg)
  }
  return paths
}

function goalFiles(args) {
  let root, list=''
  const paths=[]
  for(let i=0;i<args.length;i++) {
    const arg=args[i]
    if (!arg.startsWith('--')) {
      if (list==='--paths') paths.push(arg)
      continue
    }
    const name=arg.split('=',1)[0]
    list=['--globs','--paths'].includes(name)?name:''
    if (name==='--root') root=arg.includes('=')?arg.slice(7):args[++i]
    if (arg.startsWith('--paths=')) paths.push(arg.slice(8))
  }
  return {root,paths}
}

// Keep paths only until the turn closes. No file contents, diffs or source
// commands are needed to check scope. A veto is sticky across mirrored events.
export class WriteScope {
  candidate=false
  pending=new Set()
  patchIds=new Set()
  refs=[]
  veto(reason='unverified_write') {
    if (!this.reason || reason==='external_action') this.reason=reason
  }
  ref(path,type='edit',dir) {
    if (typeof path!=='string' || path.length>4096) return this.veto()
    // The same input appears in started, completed and legacy events.
    const key=JSON.stringify([path,type,dir])
    this.seen??=new Set()
    if (this.seen.has(key)) return
    if (this.seen.size>=4096) return this.veto()
    this.seen.add(key)
    if (type==='read' && /(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.git-credentials|\.env(?:rc|[.-][\w.-]+)?|auth\.json|[\w.-]+-api-key|id_(?:rsa|ed25519|ecdsa))(?:$|[/\\])|\.(?:pem|p12|pfx|key)$/i.test(path))
      this.protectedInput=true
    this.refs.push({path,type,dir})
  }
  patch(patch,item) {
    this.candidate=true
    if (item.call_id!=null) {
      if (this.patchIds.size>=512) return this.veto()
      this.patchIds.add(item.call_id)
    }
    const paths=targets(patch)
    if (!paths) return this.veto()
    for (const path of paths) this.ref(path,'edit',item.cwd)
  }
  direct(item) {
    if (item.input!==undefined && item.arguments!==undefined) { this.candidate=true; return this.veto() }
    let patch=item.input ?? item.arguments
    if (typeof patch==='string' && !patch.trim().startsWith('***')) {
      try { patch=JSON.parse(patch) } catch {}
    }
    if (object(patch) && Object.keys(patch).length===1) patch=patch.input ?? patch.patch
    this.patch(patch,item)
  }
  change(item,started=false) {
    this.candidate=true
    const id=item.id ?? item.call_id ?? item.callId ?? ''
    if (started && this.pending.size>=512) return this.veto()
    if (started) this.pending.add(id)
    else this.pending.delete(id)
    if (item.success===false || (!started && item.status && !['completed','success','succeeded'].includes(item.status))) return this.veto()
    const changes=item.changes
    // Preserve the historic reason for old rollouts with a bare change marker.
    if (changes==null) {
      if (!started) this.veto('file_change')
      return
    }
    const list=Array.isArray(changes) ? changes.map(c=>[c?.path,c]) :
      object(changes) ? Object.entries(changes) : []
    if (!list.length || list.length>512) return this.veto()
    for (const [path,c] of list) {
      if (!object(c) || (c.path!=null && path!==c.path)) return this.veto()
      const type=c.kind?.type ?? c.kind ?? c.type
      if (!['update','add','delete'].includes(type)) return this.veto()
      if (object(c.kind) && Object.keys(c.kind).some(k=>!['type','movePath','move_path'].includes(k))) return this.veto()
      if (Object.keys(c).some(k=>/path|dest|target|rename|move/i.test(k) && !['path','movePath','move_path'].includes(k))) return this.veto()
      this.ref(path,'edit',item.cwd)
      for (const move of [c.move_path,c.movePath,c.kind?.move_path,c.kind?.movePath]) {
        if (move!=null) {
          if (type!=='update') return this.veto()
          this.ref(move,'edit',item.cwd)
        }
      }
    }
  }
  // Only positively identified reads can run against the real directory.
  // All other local shell activity can qualify a prompt for two offline
  // clones. Never use this decision to authorize a Step or run a script.
  build(command,dir) {
    if (dir!=null && typeof dir!=='string') return false
    if (dir!=null) this.ref(dir,'dir')
    const ref=(path,type)=>this.ref(path,type,dir)
    const parts=stages(command,true)
    if (!parts?.length || parts.length>128) {
      const text=Array.isArray(command)?command.join(' '):command
      if (typeof text!=='string' || !text.trim() || text.length>1048576) return false
      this.candidate=true
      if (hostAction(text)) this.veto('external_action')
      else if (!scriptScope(text,ref)) this.veto('outside_project')
      return true
    }
    let build=false,info,context=false,pipedContext=false
    for (const {args:raw,files=[],next} of parts) {
      const args=unwrap(raw)
      const [name,...rest]=args
      if (!name || !validPromptText([...raw,...files].join(' '))) return false
      if (['npm','npx','pnpm','yarn'].includes(name) && rest.some(s=>/^--(?:token|password|auth)(?:=|$)/.test(s))) return false
      for (const file of files) {
        if (file==='/dev/null') continue
        if (/[?*]/.test(file)) return false
        ref(file,'dev')
        build=true
      }
      if (raw[0]==='command' && /^-[vV]$/.test(name) && rest.length && rest.every(x=>/^[\w.-]+$/.test(x))) {
        info??={type:'read'}
        continue
      }
      if (name==='cd') {
        if (!['&&',';','\n'].includes(next) || !(rest.length===1 || (rest.length===2 && rest[0]==='--'))) return false
        const path=rest.at(-1)
        if (!path || path.startsWith('-')) return false
        ref(path,'dir')
        dir=isAbsolute(path)?path:join(dir??'.',path)
        continue
      }
      const downstream=pipedContext
      pipedContext=downstream && next==='|'
      if (loopbackRead(args)) {
        context=true
        pipedContext=next==='|'
        continue
      }
      if (name==='git' && gitRead(rest,ref)) {
        info??={type:'read'}
        continue
      }
      const read=commandInfo(args)
      if (read) {
        if (read.curl || read.type==='web_query') return false
        this.read(args,read,dir)
        if (!info?.argv && (!downstream || read.argv)) info=read
        continue
      }
      if (['echo','printf','true','false'].includes(name)) { context=true; continue }
      if (['which','stat','file','du','dirname','basename','realpath','cut','tr','nl','tree'].includes(name) ||
          (/(?:^|\/)vif$/.test(name) && rest.length===1 && ['--help','--version','schema'].includes(rest[0]))) {
        if (rest.some(x=>/^(?:-o|--output|--exec|--file=|--files-from)/.test(x))) return false
        for (const path of rest) if (!path.startsWith('-')) ref(path,'read')
        info??={type:'read'}
        continue
      }
      const operands=devOperands(name,rest)
      if (hostAction([name,...operands].join(' '))) {
        this.veto('external_action')
        return false
      }
      if (!localDev(name,operands,ref)) {
        this.veto('outside_project')
        return false
      }
      build=true
    }
    if (build) this.candidate=true
    return build || info || (context && {type:'context'})
  }
  query(q,dir,nested=false) {
    if (!nested && dir!=null) this.ref(dir,'dir')
    if (q==null) return
    if (typeof q==='string') {
      try { q=JSON.parse(q) } catch { return this.veto() }
    }
    if (!object(q) || 'log' in q || 'run_check' in q ||
        (q.op!=null && !['locate','files','read','aggregate','trace','search','batch'].includes(q.op))) return this.veto()
    if (q.root!=null) this.ref(q.root,'dir',dir)
    for (const key of ['paths','ranges','queries']) {
      if (!(key in q)) continue
      if (!Array.isArray(q[key]) || (nested && key==='queries')) return this.veto()
      for (const value of q[key]) {
        if (key==='queries') this.query(value,dir,true)
        else this.ref(key==='ranges'?value?.path:value,'read',dir)
      }
    }
  }
  read(command,info,dir) {
    if (info.curl || info.type==='web_query') {
      if (stages(command)?.some(({args})=>args.some(authenticatedURL))) this.protectedInput=true
      return this.veto('external_action')
    }
    if (dir!=null) this.ref(dir,'dir')
    for (const {args} of stages(command) ?? []) {
      if (args[0]==='cd') {
        this.ref(args.at(-1),'dir',dir)
        const path=args.at(-1)
        dir=isAbsolute(path)?path:join(dir??'.',path)
        continue
      }
      if (/(?:^|\/)vif$/.test(args[0]) && ['read','search','pack','locate'].includes(args[1])) {
        const files=['pack','locate'].includes(args[1])?goalFiles(args.slice(2)):fileInputs(args[1],args.slice(2))
        if (!files || (dir!=null && typeof dir!=='string')) return this.veto()
        const {root,paths}=files
        if (root) this.ref(root,'dir',dir)
        const base=!root ? dir : isAbsolute(root) ? root : join(dir??'.',root)
        for (const path of paths) this.ref(path,'read',base)
        continue
      }
      if (args[1]==='code_query') this.query(args.at(-1),dir)
      for (const arg of readOperands(args)) {
        if (arg.startsWith('-') && !/^--(?:root|paths)=/.test(arg)) continue
        if (arg.startsWith('{') && args[1]==='code_query') continue
        // Include bare filenames to catch symlinks, but avoid confusing
        // patterns, symbols and shell flags with file paths.
        const path=arg.replace(/^--(?:root|paths)=/,'')
        if (/^(?:[.~]|file:)|\/|^[\w-]+(?:\.[\w.+@-]+)*$/.test(path)) this.ref(path,'read',dir)
      }
    }
  }
  confined(root,cwd,readOnly) {
    for (const {path,type,dir} of this.refs) {
      if (readOnly && !['read','dir'].includes(type)) continue
      if (dir!=null && !inside(root,cwd,dir,'dir')) return false
      const base=dir==null ? cwd : /^file:/i.test(dir) ? fileURLToPath(dir) : resolve(cwd,dir)
      if (!inside(root,base,path,type)) return false
    }
    return true
  }
  outsideReads(cwd) {
    if (this.reason==='outside_project') return true
    if (typeof cwd!=='string' || !isAbsolute(cwd)) return false
    try { return !this.confined(canonical(resolve(cwd)),cwd,true) }
    catch { return true }
  }
  verify(cwd) {
    if (this.reason) return this.reason
    if (this.pending.size) return 'unverified_write'
    try {
      if (!this.confined(projectRoot(cwd),cwd,false)) return 'outside_project'
    } catch { return 'outside_project' }
  }
}
