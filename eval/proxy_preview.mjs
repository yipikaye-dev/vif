// Only verified row fingerprints select files. Never accept a browser path.
import {createHash} from 'node:crypto'
import {constants,lstatSync,realpathSync,openSync,fstatSync,readSync,closeSync} from 'node:fs'
import {join} from 'node:path'

const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const flags=constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW
const limit=2048
function read(path,max) {
  const fd=openSync(path,flags)
  try {
    const st=fstatSync(fd)
    if (!st.isFile() || st.nlink!==1 || (st.mode&0o777)!==0o600 || st.uid!==process.geteuid() ||
        st.size<1 || st.size>max) throw Error('Unavailable')
    const bytes=Buffer.alloc(st.size)
    if (readSync(fd,bytes)!==st.size) throw Error('Incomplete')
    return bytes
  } finally { closeSync(fd) }
}

// Compare complete JSON values rather than pretty-printing differences.
// A multiset also shows repeated log lines when only one copy survived.
function* values(obj,key='',depth=0) {
  if (depth>64) return
  if (obj!==null && typeof obj==='object') {
    let empty=true
    for (const k in obj) if (Object.hasOwn(obj,k)) {
      empty=false
      yield* values(obj[k],Array.isArray(obj)?'':k,depth+1)
    }
    if (!empty) return
  }
  yield (key?JSON.stringify(key)+': ':'')+JSON.stringify(obj)
}
function payload(str) {
  const i=str.indexOf('\nOutput:\n')
  return JSON.parse(i>=0 && i<512 ? str.slice(i+9) : str)
}
function* lines(str) {
  for (const line of str.matchAll(/[^\n]+/g)) if (line[0].trim()) yield line[0].trim()
}
function omitted(raw,summary) {
  let a,b
  try { a=values(payload(raw)); b=values(payload(summary)) }
  catch { a=lines(raw); b=lines(summary) }
  const seen=new Map()
  for (const value of b) seen.set(value,(seen.get(value)||0)+1)
  let text=''
  for (let value of a) {
    if (seen.get(value)) { seen.set(value,seen.get(value)-1); continue }
    // A long line may have kept excerpts. Skip the shared beginning.
    if (value.length>limit) {
      let i=0
      while (i<value.length && value[i]===summary[i]) ++i
      value=value.slice(i,i+limit)
    }
    text+=(text?'\n':'')+value
    if (text.length>=limit) break
  }
  return text.slice(0,limit)||'No omitted values or lines detected.'
}

export function readPreview(dir,keys) {
  if (!keys || ![keys.raw_sha256,keys.memo_sha256].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s))) return
  try {
    const st=lstatSync(dir)
    if (!st.isDirectory() || st.uid!==process.geteuid() || (st.mode&0o077)) return
    const root=realpathSync(dir)
    const path=join(root,keys.raw_sha256.slice(0,16)+'.txt')
    const memo=read(join(root,keys.memo_sha256+'.memo'),1024*1024+64)
    if (memo.length<=64 || hash(memo.subarray(64))!==memo.toString('utf8',0,64)) return
    const summary=memo.toString('utf8',64)
    const footer=summary.lastIndexOf('\n[vif proxy: ')
    if (footer<1 || !summary.endsWith(' | full: '+path+']')) return
    const bytes=read(path,2*1024*1024)
    if (hash(bytes)!==keys.raw_sha256) return
    const kept=summary.slice(0,footer)
    return {path,kept:kept.length<=limit?kept:kept.slice(0,1400)+'\n…\n'+kept.slice(-640),
      dropped:omitted(bytes.toString('utf8'),kept)}
  } catch { return undefined } // Eviction, rotation or invalid file permissions.
}
