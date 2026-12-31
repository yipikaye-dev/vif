import {captureSnapshot} from './write_clone.mjs'
import {validPromptText} from './live_privacy.mjs'

// Defense in depth for user text, especially the manual form. Automatic
// replay separately validates each *observed* action. This is not a sandbox.
export function blockedWrite(prompt,cwd) {
  if (typeof prompt!=='string') return 'unverified_write'
  // A watched turn can mention its own absolute checkout in a bug report.
  // Only exempt exact path prefixes; relative escapes still match below.
  const path=typeof cwd==='string' && cwd.length>1?cwd.normalize('NFKC'):null
  const text=path?prompt.normalize('NFKC').replaceAll(path+'/', './'):prompt.normalize('NFKC')
  if (/\b(?:ssh|scp|sftp|rsync|send_message_to_thread|codex_app|deploy|publish|upload|webhook)\b|\bgit\b[^\n]{0,80}\b(?:push|fetch|pull|clone)\b|\b(?:gh|glab)\s+(?:pr|mr|issue|api|release|repo)\b|\b(?:docker|podman)\s+push\b|\b(?:push|send)\b.{0,60}\b(?:github|gitlab|origin|remote|thread|slack|email|main)\b|\b(?:create|open|merge|submit)\s+(?:a\s+)?(?:PR|pull request)\b|\bcurl\b[^\n]*(?:-[xX]\s*(?:POST|PUT|PATCH|DELETE)|--request|--data|-d\b|-T\b|--upload)/i.test(text))
    return 'external_action'
  if (/(?:^|[\s"'=])(?:\.\.[/\\]|~[/\\]|[a-z]:[/\\]|\/(?:tmp|var|etc|Users|home|root|private|opt|usr|dev|proc|sys)\/)/i.test(text))
    return 'outside_project'
}

// Capture only live turns that have a text prompt and haven't started using
// tools yet. Don't keep a speculative tree for a long-abandoned conversation.
export class Captures {
  constructor(signal,capture=captureSnapshot) {
    this.signal=signal
    this.capture=capture
    this.active=new Set()
    this.jobs=new Set()
  }
  release(cursor) {
    const slot=cursor.capture
    if (!slot) return
    delete cursor.capture
    clearTimeout(slot.timer)
    this.active.delete(slot)
    slot.controller.abort()
    slot.handle?.dispose()
  }
  record(cursor,row,live,stamp,turn) {
    const event=row?.type==='event_msg'?String(row.payload?.type).replaceAll('_','').toLowerCase():''
    if (event==='taskstarted') {
      this.release(cursor)
      cursor.mayCapture=live
      return
    }
    const t=cursor.session.t
    if (turn || !t) {
      cursor.mayCapture=false
      const slot=cursor.capture
      if (turn?.write && !turn.skip && live && slot?.handle && slot.cwd===turn.cwd) {
        // Transfer ownership to the replay queue only after all guards pass.
        turn.snapshot=slot.handle
        delete slot.handle
      }
      this.release(cursor)
      return
    }
    const item=String(row?.payload?.item?.type).replaceAll('_','').toLowerCase()
    if (t.touched || t.write || t.other || t.local?.candidate || event==='itemstarted' &&
        ['commandexecution','mcptoolcall','filechange','dynamictoolcall'].includes(item)) {
      cursor.mayCapture=false
      const slot=cursor.capture
      if (slot && !slot.verified) {
        if (!slot.ready || !Number.isFinite(stamp) || stamp<=slot.ready) this.release(cursor)
        else slot.verified=true
      }
    }
  }
  consider(cursor) {
    const t=cursor.session?.t
    if (!cursor.mayCapture || !t || !t.cwd || this.signal.aborted) return
    const prompt=t.messages.item ?? t.messages.event ?? t.messages.raw
    if (!prompt) return
    cursor.mayCapture=false
    if (this.active.size>=4 || t.ignore || t.subagent || t.image || t.context ||
        !validPromptText(prompt)) return
    const slot={cwd:t.cwd,cursor,controller:new AbortController()}
    this.active.add(slot)
    cursor.capture=slot
    slot.timer=setTimeout(()=>this.release(cursor),15*60*1000).unref()
    // Capture a new folder before its first edit. The completed turn must
    // still establish a real project before it can schedule either clone.
    const job=this.capture(t.cwd,{signal:slot.controller.signal,allowEmpty:true}).then(handle=>{
      if (cursor.capture!==slot || this.signal.aborted) handle.dispose()
      else { slot.handle=handle; slot.ready=Date.now() }
    }).catch(()=>{
      // Fall back to two copies of the current workspace at replay time.
      if (cursor.capture===slot) this.release(cursor)
    }).finally(()=>this.jobs.delete(job))
    this.jobs.add(job)
  }
  async close() {
    for (const slot of this.active) this.release(slot.cursor)
    await Promise.allSettled(this.jobs)
  }
}
