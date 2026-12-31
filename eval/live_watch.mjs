import {closeSync, constants as F, fstatSync, lstatSync, openSync, readSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {Session,turnKey} from './live_session.mjs'
import {StepEvents} from './step_events.mjs'

const time = turn => Number.isSafeInteger(turn.ts_ms) ? turn.ts_ms : 0

// Backfill is small. Keep each window in chronological order while scanning,
// retaining at most N prompts and one copy per turn ID across all rollouts.
function retain(window,turn,limit) {
  if (window.length === limit && time(turn) < time(window[0])) return
  const same = window.findIndex(previous => previous.id === turn.id)
  if (same !== -1) {
    if (time(window[same]) > time(turn)) return
    window.splice(same,1)
  }
  let i = window.length
  while (i && time(window[i-1]) > time(turn)) i--
  window.splice(i,0,turn)
  if (window.length > limit) window.shift()
}

// Codex stores rollouts under sessions/YYYY/MM/DD. Never follow a session link.
function* rollouts(dir, depth = 0) {
  let entries
  try { entries = readdirSync(dir, {withFileTypes:true}) } catch { return }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) yield* rollouts(path,depth+1)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path
  }
}

const maxLine = 8 * 1024 * 1024
function consume(fd, cursor, size, onRow) {
  const buffer = Buffer.allocUnsafe(128 * 1024)
  while (cursor.pos < size) {
    const n = readSync(fd,buffer,0,Math.min(buffer.length,size-cursor.pos),cursor.pos)
    if (!n) break
    let start = 0
    while (start < n) {
      const newline = buffer.subarray(0,n).indexOf(10,start)
      const end = newline === -1 ? n : newline
      const bytes = end - start
      if (!cursor.ignore && cursor.length + bytes > maxLine) {
        cursor.session.invalid()
        cursor.ignore = true
      }
      if (!cursor.ignore) {
        cursor.parts.push(Buffer.from(buffer.subarray(start,end)))
        cursor.length += bytes
      }
      if (newline < 0) break
      if (!cursor.ignore && cursor.length) {
        try {
          const text = Buffer.concat(cursor.parts,cursor.length).toString('utf8')
          if (text.includes('\ufffd')) throw Error()
          if (onRow(JSON.parse(text),cursor.pos+newline+1) === false) return
        } catch { cursor.session.invalid() }
      }
      cursor.parts = []
      cursor.length = 0
      cursor.ignore = false
      start = end + 1
    }
    cursor.pos += n
  }
}

// The normal tail is enough for most rollouts. A single active turn can
// outgrow it. Find the last real lifecycle record, never a prompt from a
// previous turn or a marker quoted in tool output. Only run on first append.
function resumeOffset(fd,prior) {
  const tail=Math.max(0,prior-maxLine)
  if (!tail) return 0
  const buffer=Buffer.allocUnsafe(256*1024)
  let end=prior, right=prior
  while (end) {
    const start=Math.max(0,end-buffer.length)
    if (readSync(fd,buffer,0,end-start,start)!==end-start) throw Error('Rollout changed')
    // Walk byte offsets so a UTF-8 character may straddle two chunks. Read
    // split lines just once more, never accumulating a huge output record.
    for (let i=end-start;i>=0;) {
      i=i ? buffer.lastIndexOf(10,i-1) : -1
      if (i<0 && start) break
      const pos=start+i+1, length=right-pos
      right=pos-1
      if (length<=0 || length>maxLine) continue
      let bytes=buffer.subarray(i+1,i+1+length)
      if (pos+length>end) {
        bytes=Buffer.allocUnsafe(length)
        if (readSync(fd,bytes,0,length,pos)!==length) throw Error('Rollout changed')
      }
      if (!bytes.includes('"event_msg"')) continue
      let row
      try { row=JSON.parse(bytes.toString('utf8')) } catch { continue }
      if (row?.type!=='event_msg') continue
      const type=row.payload?.type
      if (/^task_?started$/i.test(type)) return Math.min(tail,pos)
      if (/^(?:task_?(?:complete|failed)|turn_?aborted)$/i.test(type)) return tail
    }
    end=start
  }
  return tail
}

// Without backfill the initial snapshot records EOF only. On first append,
// reconstruct the active turn without emitting old completions.
export class Watcher {
  constructor(dir, backfill = 0, started = Date.now(), onStep, captures) {
    this.dir = dir
    this.started = started
    this.backfill = backfill
    this.cursors = new Map()
    this.initial = true
    this.onStep = onStep
    this.captures = captures
  }
  // Return transient previews only. Final scope depends on every action,
  // so only completed turns can enter the replay queue.
  activity() {
    const active = []
    for (const c of this.cursors.values()) {
      if (!c.changed || !c.session?.t) continue
      const snapshot=c.session.activity(c.changed)
      if (snapshot) active.push(snapshot)
    }
    return active
  }
  poll() {
    const results = []
    const recent = this.initial && this.backfill > 0 ? [] : null
    const files = new Set()
    for (const path of rollouts(this.dir)) {
      let fd
      try {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.uid !== process.getuid()) continue
        files.add(path)
        let c = this.cursors.get(path)
        if (!c || c.ino !== stat.ino || c.dev !== stat.dev || c.pos > stat.size) {
          if (c) this.captures?.release(c)
          c = {ino:stat.ino,dev:stat.dev,pos:this.initial && !this.backfill ? stat.size : 0}
          this.cursors.set(path,c)
        }
        if (stat.size === c.pos) continue
        fd = openSync(path,F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK)
        const actual = fstatSync(fd)
        if (!actual.isFile() || actual.ino !== c.ino || actual.dev !== c.dev) continue
        const prior = c.pos
        if (!c.session) {
          c.pos = resumeOffset(fd,prior)
          c.session = new Session(path,c.pos > 0)
          if (this.onStep) c.steps = new StepEvents(event=>{
            if (c.session.t) event.turn_id=turnKey(c.session.t,path)
            this.onStep(event)
          },path)
          if (c.pos > 0) {
            // The tail may start far beyond session_meta, including the
            // subagent flag. Read just the header, never emit old turns.
            const header = {pos:0,parts:[],length:0,session:c.session}
            consume(fd,header,Math.min(prior,maxLine+1),row => {
              if (row?.type === 'session_meta') {
                c.session.accept(row)
                c.steps?.accept(row,false)
              }
              return false
            })
            const previous = Buffer.alloc(1)
            readSync(fd,previous,0,1,c.pos-1)
            c.ignore = previous[0] !== 10
          }
          c.parts = []
          c.length = 0
        }
        consume(fd,c,stat.size,(row,end) => {
          // Recover context from the tail, but only compare NEW completions.
          // Even explicit whole-turn backfill cannot issue historical GETs.
          const live = !this.initial && end>prior
          const stamp = typeof row?.timestamp === 'number' ?
            row.timestamp * (row.timestamp < 1e11 ? 1000 : 1) : Date.parse(row?.timestamp)
          const fresh = live && (prior>0 || stamp>=this.started)
          c.steps?.accept(row,fresh)
          const turn = c.session.accept(row)
          this.captures?.record(c,row,fresh,stamp,turn)
          if (live) c.changed=Date.now()
          if (!turn || end <= prior) return
          if (turn.write && !fresh) return
          // An append to an existing file is new even if the client rounded
          // its timestamp down. For newly discovered files exclude history.
          if (!this.initial && !prior && turn.ts_ms < this.started) return
          if (!Number.isSafeInteger(turn.ts_ms)) turn.ts_ms=Date.now()
          if (!recent) { results.push(turn); return }
          // Show recent skipped rows, but never charge them to the replay
          // count. The monitor independently deduplicates against its ledger.
          retain(recent,turn,this.backfill)
          if (!turn.skip) retain(results,turn,this.backfill)
        })
        if (!this.initial) this.captures?.consider(c)
        // Leave only EOF and file identity for historical sessions. Recover
        // partial lines and in-flight turns on first append, as in live mode.
        if (recent) this.cursors.set(path,{ino:c.ino,dev:c.dev,pos:c.pos})
      } catch {
        // Rotation, a disappearing file or an unreadable log must not crash the watch.
        const c=this.cursors.get(path)
        if (c) this.captures?.release(c)
        this.cursors.delete(path)
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    }
    for (const [path,c] of this.cursors) if (!files.has(path)) {
      this.captures?.release(c)
      this.cursors.delete(path)
    }
    this.initial = false
    if (recent) {
      const distinct = new Map([...results,...recent].map(turn=>[turn.id,turn]))
      return [...distinct.values()].sort((a,b)=>time(a)-time(b))
    }
    return results.sort((a,b) => a.ts_ms-b.ts_ms)
  }
}
