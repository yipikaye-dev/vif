// Capture the working tree at turn start when available, otherwise at replay
// time. This includes dirty and new files without invoking Git or any hooks.
import {createHash} from 'node:crypto'
import {chmodSync,closeSync,constants as F,copyFileSync,fstatSync,lstatSync,mkdirSync,mkdtempSync,
  openSync,opendirSync,readSync,realpathSync,rmSync,unlinkSync,writeSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {setImmediate as yieldIO} from 'node:timers/promises'

const active=new Map()
const inside=(root,path)=>path===root || path.startsWith(root.endsWith(sep)?root:root+sep)
const same=(a,b)=>a.dev===b.dev && a.ino===b.ino
class CloneError extends Error {
  constructor(code) { super(code); this.code=code }
}
function requireSafe(ok,code='clone_failed') { if (!ok) throw new CloneError(code) }

const privateDir=/^(?:\.git|\.svn|\.hg|\.codex|\.agents|\.husky|\.claude|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.config|\.docker|\.local|\.npm|\.vscode|\.idea|\.cursor|\.vif-scratch-.*)$/i
const generated=/^(?:\.build|build(?:[-_](?:release|debug|test|out|dev|\d+))?|cmake-build-.*|node_modules|dist|target|\.cache|\.next|\.venv|venv|__pycache__|\.pytest_cache|coverage|\.turbo)$/i
const sensitive=/^(?:\.env(?:rc|[._-].*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.gitconfig|\.yarnrc(?:\.yml)?|\.DS_Store|id_(?:rsa|dsa|ed25519|ecdsa)(?:\..*)?|auth\.json|\.?(?:keys?|tokens?|secrets?)(?:\.json)?)$|(?:^|[._-])(?:secrets?|credentials?|passwords?|access[_-]?tokens?|api[_-]?keys?|private[_-]?keys?|service[_-]?accounts?)(?:[._-]|$)|\.(?:env|pem|p12|pfx|key|jks|keystore|kdbx|asc|gpg|der|crt|cer|ppk)$/i
// Name filtering cannot detect arbitrarily named credentials. Also omit
// common high-confidence private-key and access-token signatures.
const material=/-----BEGIN (?:[A-Z0-9 ]{0,48})PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{24}|\bAKIA[A-Z0-9]{16}\b/
const excluded=name=>!name || name==='.' || name==='..' || /[\\\x00-\x1f\x7f\ufffd]/.test(name) ||
  privateDir.test(name) || generated.test(name) || sensitive.test(name)

export function cloneExcluded(path) {
  return typeof path!=='string' || path.split('/').some(excluded)
}

const markers=['CMakeLists.txt','Makefile','package.json','pyproject.toml','Cargo.toml','go.mod','go.work',
  'pom.xml','build.gradle','build.gradle.kts','Package.swift','composer.json','Gemfile','deno.json','setup.py']

function canonical(cwd) {
  requireSafe(typeof cwd==='string' && isAbsolute(cwd) && !cwd.split(sep).includes('..'),'unsafe_cwd')
  const path=resolve(cwd)
  // Accept the macOS system aliases only, never a project symlink.
  const direct=process.platform==='darwin'?path.replace(/^\/(tmp|var)(?=\/|$)/,'/private/$1'):path
  requireSafe(realpathSync(path)===direct && lstatSync(direct).isDirectory(),'unsafe_cwd')
  return direct
}

// A scratch task can create its first source file before it has a manifest.
// Consider only the actual cwd, never walk up to a broad container of projects.
function scratch(work,home,temp,allowEmpty) {
  if (!(inside(home,work) || inside(temp,work)) || work===home || work===temp ||
      /^(?:Desktop|Documents|Downloads|Library|Public|Pictures|Music|Movies)$/i.test(relative(home,work)) ||
      work.startsWith(join(home,'Library')+sep) || cloneExcluded(relative(inside(home,work)?home:temp,work))) return false
  const dir=opendirSync(work)
  try {
    for (let i=0;i<512;i++) {
      const entry=dir.readSync()
      if (!entry) return allowEmpty && i===0
      if (entry.isDirectory() && entry.name==='src') return true
      if (entry.isFile() && !excluded(entry.name) &&
          /\.(?:[cm]?[jt]sx?|py|sh|rb|c|cc|cpp|h|hpp|go|rs|java|kt|swift|html|css|php|lua|zig)$/i.test(entry.name)) return true
    }
    return false
  } finally { dir.closeSync() }
}

// A worktree's .git can be a regular file. Never follow it or read its target.
export function projectRoot(cwd,{allowEmpty=false}={}) {
  try {
    const work=canonical(cwd), home=realpathSync(homedir()), temp=realpathSync(tmpdir())
    requireSafe(!work.split(sep).some(n=>privateDir.test(n) || sensitive.test(n)),'unsafe_cwd')
    let fallback
    for (let dir=work;dir!==dirname(dir);dir=dirname(dir)) {
      if (inside(dir,home) || inside(dir,temp) || ['/tmp','/private/tmp','/var','/private/var','/home','/Users'].includes(dir)) break
      const git=lstatSync(join(dir,'.git'),{throwIfNoEntry:false})
      if (git) {
        requireSafe(git.isDirectory() || git.isFile(),'unsafe_cwd')
        fallback=dir
        break
      }
      if (!fallback && markers.some(m=>lstatSync(join(dir,m),{throwIfNoEntry:false})?.isFile())) fallback=dir
    }
    if (!fallback && scratch(work,home,temp,allowEmpty)) fallback=work
    requireSafe(fallback && (fallback===work || !cloneExcluded(relative(fallback,work))),'unsafe_cwd')
    requireSafe(lstatSync(fallback).uid===process.getuid(),'unsafe_cwd')
    return fallback
  } catch { throw new CloneError('unsafe_cwd') }
}

// A matching name in a temporary directory is insufficient. Check the exact
// registered directory, still at its original inode, during this callback.
export function isCloneRoot(path) {
  try {
    const identity=active.get(path)
    return !!identity && canonical(path)===path && same(identity,lstatSync(path,{bigint:true}))
  } catch { return false }
}

const snapshots=new WeakMap()
const maxBytes=256*1024*1024
function checkAbort(signal) { requireSafe(!signal?.aborted,'cancelled') }
function failure(error,signal) {
  if (signal?.aborted || error?.name==='AbortError') return new CloneError('cancelled')
  return error instanceof CloneError ? error : new CloneError('clone_failed')
}

// Limit each I/O phase independently. Time spent waiting for a model or a
// prepared snapshot does not consume the filesystem budget.
function budget(signal,limitBytes) {
  const deadline=performance.now()+15_000
  let entries=0,bytes=0,nextYield=performance.now()+10
  requireSafe(Number.isSafeInteger(limitBytes) && limitBytes>=0 && limitBytes<=maxBytes,'workspace_large')
  return async (size=0,entry=false)=>{
    if (entry) entries++
    bytes+=size
    if (performance.now()>nextYield) {
      await yieldIO()
      nextYield=performance.now()+10
    }
    checkAbort(signal)
    requireSafe(entries<=30_000 && bytes<=limitBytes && performance.now()<deadline,'workspace_large')
  }
}

function unchanged(a,b) {
  return same(a,b) && a.size===b.size && a.mode===b.mode && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs
}

// Pin before reading. copyFile follows its source path, so use it only on
// our private snapshot, never on names in the changing user workspace.
async function fileDigest(path,st,dest,buffer,check) {
  const file=openSync(path,F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK|F.O_NOCTTY)
  let out
  try {
    requireSafe(unchanged(st,fstatSync(file,{bigint:true})))
    const hash=createHash('sha256')
    if (dest) out=openSync(dest,F.O_WRONLY|F.O_CREAT|F.O_EXCL|F.O_NOFOLLOW,0o400)
    let remaining=Number(st.size),tail=''
    while (remaining) {
      await check()
      const n=readSync(file,buffer,0,Math.min(remaining,buffer.length),null)
      requireSafe(n>0)
      if (dest) {
        const text=tail+buffer.toString('latin1',0,n)
        if (material.test(text)) return null
        tail=text.slice(-128)
      }
      hash.update(buffer.subarray(0,n))
      if (dest) {
        let offset=0
        while (offset<n) {
          const written=writeSync(out,buffer,offset,n-offset)
          requireSafe(written>0)
          offset+=written
        }
      }
      remaining-=n
    }
    requireSafe(unchanged(st,fstatSync(file,{bigint:true})))
    return hash.digest('hex')
  } finally {
    closeSync(file)
    if (out!==undefined) closeSync(out)
  }
}

// A manifest contains only relative names, regular-file content digests and
// permissions. It is private to the snapshot, never returned to the ledger.
async function scan(root,check,snapshot) {
  const files=new Map(),dirs=[]
  const buffer=Buffer.allocUnsafe(256*1024)
  const dev=lstatSync(root,{bigint:true}).dev
  async function visit(rel,depth) {
    requireSafe(depth<=64,'workspace_large')
    const path=join(root,rel)
    const before=lstatSync(path,{bigint:true})
    requireSafe(before.isDirectory() && before.dev===dev && realpathSync(path)===path)
    const dir=opendirSync(path)
    try {
      for (let entry;(entry=dir.readSync());) {
        await check(0,true)
        const name=entry.name
        if (!depth && name.startsWith('.vif-scratch-')) continue
        if (snapshot && excluded(name)) continue
        const child=join(rel,name),source=join(root,child)
        const st=lstatSync(source,{bigint:true})
        const regular=st.isFile() && st.nlink===1n && !(st.mode&0o7000n)
        if (st.dev!==dev || !st.isDirectory() && !regular) {
          if (snapshot) continue
          throw new CloneError('clone_failed')
        }
        if (st.isDirectory()) {
          dirs.push(child)
          if (snapshot) mkdirSync(join(snapshot,child),{mode:0o700})
          await visit(child,depth+1)
        } else {
          await check(Number(st.size))
          const dest=snapshot && join(snapshot,child)
          const hash=await fileDigest(source,st,dest,buffer,check)
          if (!hash) { unlinkSync(dest); continue }
          files.set(child,{hash,mode:Number(st.mode&0o777n),copy:dest && lstatSync(dest,{bigint:true})})
        }
      }
    } finally { dir.closeSync() }
    requireSafe(unchanged(before,lstatSync(path,{bigint:true})))
  }
  await visit('',0)
  return {dirs,files}
}

// A failed arm can leave directories non-writable. Never chmod regular
// files or follow links made by a worker, even while cleaning up.
function writableDirs(path,dev) {
  const st=lstatSync(path)
  if (!st.isDirectory()) return
  requireSafe(st.dev===dev)
  if ((st.mode&0o700)!==0o700) chmodSync(path,0o700)
  const dir=opendirSync(path)
  try {
    for (let entry;(entry=dir.readSync());) if (entry.isDirectory()) writableDirs(join(path,entry.name),dev)
  } finally { dir.closeSync() }
}

function cleanup(data) {
  if (!data?.temp || data.busy) return
  try {
    const st=lstatSync(data.temp)
    requireSafe(st.isDirectory() && same(st,data.identity))
    writableDirs(data.temp,st.dev)
    rmSync(data.temp,{recursive:true,force:true,maxRetries:3})
    data.temp=null
    data.files=data.dirs=null
  } catch { throw new CloneError('clone_failed') }
}

// Optional turn-start capture. The watcher owns unused handles and must
// dispose them. withClones consumes a handle exactly once, even on failure.
export async function captureSnapshot(cwd,{signal,limitBytes=maxBytes,allowEmpty=false}={}) {
  const start=performance.now()
  const data={}
  try {
    checkAbort(signal)
    const root=projectRoot(cwd,{allowEmpty})
    data.work=canonical(cwd)
    data.relative=relative(root,data.work)
    const temp=realpathSync(tmpdir())
    for (let dir=temp;dir!==dirname(dir);dir=dirname(dir))
      requireSafe(!lstatSync(join(dir,'.codex'),{throwIfNoEntry:false}),'unsafe_cwd')
    data.temp=mkdtempSync(join(temp,'vif-pair-'))
    data.identity=lstatSync(data.temp)
    data.source=join(data.temp,'source')
    mkdirSync(data.source,{mode:0o700})
    Object.assign(data,await scan(root,budget(signal,limitBytes),data.source))
    requireSafe(!data.relative || data.dirs.includes(data.relative),'unsafe_cwd')
    checkAbort(signal)
    data.ms=performance.now()-start
    const handle=Object.freeze({dispose() {
      snapshots.delete(handle)
      cleanup(data)
    }})
    snapshots.set(handle,data)
    return handle
  } catch (e) {
    cleanup(data)
    throw failure(e,signal)
  }
}

async function materialize(data,name,check) {
  const root=join(data.temp,name)
  mkdirSync(root,{mode:0o700})
  for (const rel of data.dirs) {
    await check()
    mkdirSync(join(root,rel),{mode:0o700})
  }
  for (const [rel,{mode,copy}] of data.files) {
    await check(Number(copy.size))
    const src=join(data.source,rel)
    const dest=join(root,rel)
    requireSafe(unchanged(copy,lstatSync(src,{bigint:true})))
    copyFileSync(src,dest,F.COPYFILE_EXCL|F.COPYFILE_FICLONE)
    requireSafe(unchanged(copy,lstatSync(src,{bigint:true})))
    chmodSync(dest,mode)
  }
  return {root,cwd:join(root,data.relative)}
}

// Compare manifests in memory. A file with both a content and a mode change
// counts only once toward files_changed, but contributes to both categories.
function differences(a,b) {
  let count=0,paths=0,content=0,modes=0
  for (const [path,file] of a) {
    const after=b.get(path)
    if (!after) { paths++; count++; continue }
    if (after.hash===file.hash && after.mode===file.mode) continue
    if (after.hash!==file.hash) content++
    if (after.mode!==file.mode) modes++
    count++
  }
  for (const path of b.keys()) if (!a.has(path)) { paths++; count++ }
  return {count,paths,content,modes}
}

export async function withClones(cwd,callback,{signal,limitBytes=maxBytes,snapshot}={}) {
  const handle=snapshot ?? await captureSnapshot(cwd,{signal,limitBytes})
  const data=snapshots.get(handle)
  requireSafe(data)
  snapshots.delete(handle)
  data.busy=true
  const start=performance.now()
  const roots=[]
  try {
    checkAbort(signal)
    requireSafe(canonical(cwd)===data.work,'unsafe_cwd')
    requireSafe(same(data.identity,lstatSync(data.temp)) && realpathSync(data.source)===data.source)
    const base=await materialize(data,'base',budget(signal,limitBytes))
    const vif=await materialize(data,'vif',budget(signal,limitBytes))
    rmSync(data.source,{recursive:true,force:true})
    roots.push(base.root,vif.root)
    for (const root of roots) active.set(root,lstatSync(root,{bigint:true}))
    const clone_ms=data.ms+performance.now()-start
    const value=await callback({base:{...base},vif:{...vif}})
    checkAbort(signal)
    requireSafe(roots.every(isCloneRoot))
    for (const root of roots) active.delete(root)
    const a=await scan(base.root,budget(signal,limitBytes))
    const b=await scan(vif.root,budget(signal,limitBytes))
    checkAbort(signal)
    const {count,...diff_counts}=differences(a.files,b.files)
    return {value,base:differences(data.files,a.files).count,vif:differences(data.files,b.files).count,
      diff_match:count===0,diff_counts,clone_ms}
  } catch (e) {
    throw failure(e,signal)
  } finally {
    for (const root of roots) active.delete(root)
    data.busy=false
    handle.dispose()
  }
}
