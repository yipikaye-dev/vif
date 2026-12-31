// The HTTP boundary only accepts a prompt and an existing working folder.
// The monitor chooses the temporary roots. Requests cannot specify one.
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync, realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, join, resolve} from 'node:path'
import {safeWorkdir} from './live_runner.mjs'
import {validPromptText,safeFolder} from './live_privacy.mjs'
import {createState,previewKeys} from './ui_data.mjs'
import {readPreview} from './proxy_preview.mjs'
import {blockedWrite} from './write_capture.mjs'
import {projectRoot} from './write_clone.mjs'

const template = readFileSync(new URL('./ui.html',import.meta.url),'utf8')
const host = '127.0.0.1'
const maxBody = 16384
const random = () => randomBytes(24).toString('hex')

function route(url) {
  // Document navigation always gets the app. Only typed parameters are
  // accepted for lookups, and no query string is interpolated into HTML.
  if (url==='/' || url.startsWith('/?')) return {path:'/'}
  if (url.length>150) return
  const [path,query,extra]=url.split('?')
  if (extra!==undefined || path!=='/api/state') return
  if (!query) return {path}
  const fields=new URLSearchParams(query)
  const start=fields.get('since')
  let since=0
  if(start!==null) {
    if(fields.getAll('since').length!==1 || !/^[1-9]\d{0,15}$/.test(start) || Number(start)>8640000000000000)return
    since=Number(start)
    fields.delete('since')
    if(![...fields].length)return {path,since}
  }
  const tab=fields.get('tab'),id=fields.get('id')?.toLowerCase() ?? null
  if ([...fields].length!==(id===null?1:2) || fields.getAll('tab').length!==1 ||
      [...fields.keys()].some(k=>!['tab','id'].includes(k))) return
  const valid={
    live:/^(?:[a-f0-9]{8,32}|[a-f0-9-]{32,36})$/,steps:/^[a-f0-9]{8,32}$/,
    usage:/^u-[0-9a-z]{1,11}-[a-f0-9]{20}$/,bench:/^(?:cli|mcp)-(?:cold|warm)-\d{1,6}-[a-z]{1,24}$/
  }
  // Proxy requests keep their usage IDs when linked from Live queries.
  if (Object.hasOwn(valid,tab) && (id===null || valid[tab].test(id) || (tab==='live' && valid.usage.test(id))))
    return {path,tab,id,since}
}

function workingFolder(folder, root, auth) {
  if (typeof folder !== 'string' || !folder.trim() || folder.length > 2048 || /[\x00-\x1f\x7f]/.test(folder)) return
  const home = realpathSync(homedir())
  const path = realpathSync(folder.startsWith('~/') ? join(home,folder.slice(2)) : resolve(root,folder))
  return auth && safeWorkdir(path,realpathSync(auth)) ? path : undefined
}

async function readBody(req) {
  const pieces = []
  let size = 0
  for await (const part of req) {
    if ((size += part.length) > maxBody) return null
    pieces.push(part)
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(pieces)))
}

function validPrompt(prompt) {
  return validPromptText(prompt) && prompt.length<=4096
}

function submit(body,root,monitor) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['prompt','cwd','mode','write'].includes(k)) ||
      (body.write !== undefined && typeof body.write!=='boolean') ||
      (body.write && (body.mode==='mcp' || blockedWrite(body.prompt))) ||
      !validPrompt(body.prompt) ||
      !['cli','mcp'].includes(body.mode === undefined ? 'cli' : body.mode)) return
  const cwd = workingFolder(body.cwd === undefined ? '.' : body.cwd,root,monitor.options.auth)
  if (!cwd) return
  if (body.write) projectRoot(cwd)
  return monitor.enqueue({id:randomUUID(),ts_ms:Date.now(),prompt:body.prompt,cwd,
    write:body.write===true,transport:body.mode ?? 'cli',model:'gpt-6-astra',effort:'low'})
}

// The browser can name a row, never provide executable argv, a binary,
// sandbox settings or model options. Ledger IDs are scoped to their kind.
function rerun(body,root,monitor) {
  if(!body || typeof body!=='object' || Array.isArray(body) || typeof body.id!=='string')return
  const {type,id}=body
  const exact=keys=>Object.keys(body).length===keys.length && keys.every(k=>Object.hasOwn(body,k))
  if(type==='step' && /^[a-f0-9]{32}$/.test(id)) {
    const mode=monitor.steps?.rerunMode(id)
    const keys=['type','id']
    if(!mode)return
    if(body.unmatched===true && exact(['type','id','cwd','unmatched'])) {
      const cwd=workingFolder(body.cwd,root,monitor.options.auth)
      if(cwd)return monitor.steps.rerun(id,cwd,false,true)
      return
    }
    if(body.web===true)keys.push('web')
    if(mode==='folder')keys.push('cwd')
    if(!exact(keys))return
    const cwd=mode==='folder'?workingFolder(body.cwd,root,monitor.options.auth):undefined
    if(mode==='folder' && !cwd)return
    return monitor.steps.rerun(id,cwd,body.web===true)
  }
  if(type!=='turn'||!/^[a-f0-9-]{32,36}$/.test(id))return
  if(exact(['type','id']) && monitor.canRerun(id))return monitor.rerun(id)
  if(!exact(['type','id','prompt','cwd']) || !monitor.canReplace(id) || !validPrompt(body.prompt))return
  const cwd=workingFolder(body.cwd,root,monitor.options.auth)
  if(!cwd)return
  if(monitor.ledger.rows.get(id)?.write) {
    if(blockedWrite(body.prompt))return
    projectRoot(cwd)
  }
  return monitor.rerun(id,{cwd,prompt:body.prompt})
}

function openBrowser(url) {
  const child = spawn(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open',[url],
    {stdio:'ignore',detached:true})
  child.once('error',()=>console.error('Open the printed URL in a local browser.'))
  child.unref()
}

export async function startUI({port=4173,open=false,monitor,usagePath,abPath,cwd=process.cwd(),
                               blobDir=process.env.VIF_PROXY_BLOB_DIR||join(homedir(),'.cache/vif/openrouter-blobs')}) {
  const snapshot = createState({usagePath,abPath})
  const token = random(), previewToken = random()
  const folder = safeFolder(basename(cwd))
  let address, url
  async function serve(req,res) {
    const headers = req.headers
    const json = (status,data) => {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
      res.end(JSON.stringify(data))
    }
    const reject = (status,error) => json(status,{error})
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('X-Frame-Options','DENY')
    // Reject DNS rebinding, cross-site traffic and absolute-form requests.
    if (req.socket.remoteAddress !== host || headers.host !== address ||
        req.headersDistinct.host?.length !== 1 || !req.url.startsWith('/') ||
        (headers.origin !== undefined && headers.origin !== url) ||
        (headers['sec-fetch-site'] && !['same-origin','none'].includes(headers['sec-fetch-site'])))
      return reject(403,'Local requests only')
    const page = req.method==='GET' && route(req.url)
    if (page?.path === '/') {
      const nonce = random()
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':
        "default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+
        "'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
      return res.end(template.replaceAll('__NONCE__',nonce).replace('__VIF_PREVIEW_TOKEN__',previewToken).replace('__VIF_TOKEN__',monitor ? token : ''))
    }
    if (page?.path === '/api/state') {
      const pending = monitor ? [...monitor.ledger.rows.values()].filter(r =>
        r.status === 'pending' || r.status === 'replaying') : []
      if (monitor) pending.push(...monitor.observing)
      const data=snapshot(pending,monitor?.steps?.pending.values(),page)
      if(monitor) {
        // Clearing skipped jobs acts on the full ledger. A filtered view
        // must never suggest that it can clear only the visible rows.
        data.live.summary={...data.live.summary,clearable:page.since?0:monitor.clearableCount()}
        data.live.rows=data.live.rows.map(row=>({...row,rerun:monitor.canRerun(row.id)?'ready':
          monitor.canReplace(row.id)?'prompt':undefined}))
        if(monitor.steps)data.steps.rows=data.steps.rows.map(row=>({...row,rerun:monitor.steps.rerunMode(row.id)}))
      }
      return json(200,{canRun:!!monitor,folder,...data})
    }
    const repeat=req.url==='/api/rerun'
    const clear=req.url==='/api/clear-skipped'
    const preview=req.url==='/api/preview'
    if (!preview && !repeat && !clear && req.url !== '/api/run') return reject(404,'Unknown route')
    if (req.method !== 'POST') return reject(405,'POST required')
    if (!preview && (!monitor || monitor.options.signal?.aborted)) return reject(403,'View only')
    if (headers.origin !== url || headers['x-vif-token'] !== (preview?previewToken:token)) return reject(403,'Reload this local page')
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type']||'') ||
        headers['content-encoding']) return reject(415,'Send UTF-8 JSON')
    if (Number(headers['content-length']) > maxBody) return reject(413,'Body too large')
    let body
    try { body = await readBody(req) } catch { return reject(400,'Invalid JSON') }
    if (!body) return reject(400,'Invalid request body')
    if (preview) {
      if (Object.keys(body).length!==1 || typeof body.id!=='string') return reject(400,'Expected a row ID')
      const result=readPreview(blobDir,previewKeys(usagePath,body.id))
      return result ? json(200,result) : reject(404,'Preview unavailable')
    }
    if (clear) {
      if (!Number.isSafeInteger(body.count) || body.count<1 || Object.keys(body).length!==1)
        return reject(400,'Confirm the number of skipped turns')
      if (monitor.options.signal?.aborted) return reject(403,'View only')
      try {
        return json(200,{removed:monitor.clearSkipped(body.count)})
      } catch (error) {
        if (error.code==='STALE') return reject(409,'History changed. Refresh and confirm again.')
        return reject(500,'Unable to safely back up and clear history')
      }
    }
    const queued=repeat && body.type==='step' ? monitor.steps?.pending.size : monitor.queue.length
    if (monitor.options.signal?.aborted || queued >= 8) return reject(429,'Queue full. Try again shortly.')
    let row
    try { row = (repeat?rerun:submit)(body,cwd,monitor) } catch { /* Do not echo private paths or prompts. */ }
    if(!row && repeat)return reject(400,body.type==='step'?
      'Cannot safely reconstruct both reads. Check the original folder, files and supported options.':
      'This turn requires the original prompt and folder, or is no longer eligible. Refresh and try again.')
    if (!row) return reject(400,body.write===true?
      'Choose a local project and a CLI-only task without external actions or outside writes.':
      'Check the project folder and enter a prompt of up to 4096 characters.')
    return json(202,{id:row.id,status:row.status,...(repeat?{rerun_ms:row.rerun_ms}:{})})
  }
  const server = createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},(req,res)=>{
    serve(req,res).catch(()=>{
      if (res.headersSent) return res.destroy()
      res.writeHead(500,{'Content-Type':'application/json'})
      res.end('{"error":"Monitor unavailable"}')
    })
  })
  server.listen({host,port})
  await once(server,'listening')
  address = host+':'+server.address().port
  url = 'http://'+address
  if (open) openBrowser(url)
  return {url, close:()=>new Promise(resolve=>{
    server.close(resolve)
    server.closeAllConnections()
  })}
}
