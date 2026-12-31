// A live observation can name one *explicit* home file or subtree outside
// the project. Bind the comparison to that object. The capability is never
// reconstructed from a ledger row, an HTTP request or a user-supplied cwd.
import {lstatSync,opendirSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path'

const grants=new WeakSet()
const protectedName=/(?:^\.|^auth\.json$|^[\w.-]+-api-key$|^id_(?:rsa|dsa|ed25519|ecdsa)|^(?:credentials?|secrets?|tokens?)(?:[.-]|$)|\.(?:pem|key|p12|pfx)$)/i
export const homeDir=()=>realpathSync(homedir())

export function homeRead(value,auth) {
  if (!isAbsolute(value) || value.split(sep).includes('..')) return
  const home=homeDir(),target=resolve(value)
  if (!target.startsWith(home+sep)) return
  const parts=target.slice(home.length+1).split(sep)
  // Only a concrete descendant of .codex can be selected, never .codex
  // itself, another hidden directory or any credential file.
  if (parts[0]==='.codex') parts.shift()
  if (!parts.length || parts.some(p=>protectedName.test(p)) ||
      target===auth || auth?.startsWith(target+sep) || realpathSync(target)!==target) return
  const st=lstatSync(target)
  if (!st.isDirectory() && !(st.isFile() && st.nlink===1)) return
  const cwd=st.isDirectory()?target:dirname(target)
  const path=st.isDirectory()?'.':basename(target)
  const scope=Object.freeze({cwd,path,target,dev:st.dev,ino:st.ino})
  grants.add(scope)
  return scope
}

export function permitsHome(scope,cwd) {
  if (!grants.has(scope) || cwd!==scope.cwd || realpathSync(scope.target)!==scope.target) return false
  const st=lstatSync(scope.target)
  return st.ino===scope.ino && st.dev===scope.dev &&
    (scope.path==='.'?st.isDirectory():st.isFile() && st.nlink===1)
}

// The two regenerated argv lists must both name the original target, even
// when it lives directly in HOME or .codex. No implicit directory search.
export function exactHomeInput(scope,plans) {
  if (!grants.has(scope) || plans.length!==1) return false
  const paths=plans[0].flatMap(stage=>stage.paths)
  return paths.length===1 && paths[0]===scope.path && plans[0].every(s=>!s.url)
}

// A subtree might itself hold credentials. Inspect names and types only,
// with bounded work. Do not follow links or let grep open devices.
export function safeHomeTree(scope) {
  if (scope.path!=='.') return true
  const pending=[scope.target]
  let left=4096
  while (pending.length) {
    const path=pending.pop()
    if (realpathSync(path)!==path) return false
    const dir=opendirSync(path)
    try {
      for (let entry; (entry=dir.readSync());) {
        if (!left--) return false
        if (entry.name==='.git' && entry.isDirectory()) continue
        if (entry.name!=='.gitignore' && protectedName.test(entry.name)) return false
        const child=join(path,entry.name)
        if (entry.isDirectory()) pending.push(child)
        else if (!entry.isFile() || lstatSync(child).nlink!==1) return false
      }
    } finally { dir.closeSync() }
  }
  return true
}
