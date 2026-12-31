// Persistent VIF1 client. The only subprocesses are discovery and CLI fallback.
import {execFile} from 'node:child_process'
import {lstat} from 'node:fs/promises'
import {createConnection} from 'node:net'
import {dirname, isAbsolute, resolve} from 'node:path'

const limit = 2 << 20
const commands = new Set(['read', 'search', 'pack', 'locate', 'agg', 'code_query', 'stats', 'blob'])

function request(argv, cwd, env) {
  if (cwd.includes('\0') || !Array.isArray(argv) || !argv.every(s => typeof s === 'string' && !s.includes('\0')))
    throw new TypeError('Expected an array of NUL-free strings')
  const cmd = argv[0]
  if (!commands.has(cmd) || (cmd === 'stats' && argv.includes('--watch')) ||
      (cmd === 'blob' && argv.includes('--gc')) ||
      (cmd === 'code_query' && !argv.some(s => s.trimStart().startsWith('{'))))
    throw new TypeError('Expected a read-only vif query with inline arguments')
  const fields = [cwd, '0', env.HOME, env.VIF_LOG, env.VIF_REQUIRE_COMPLETE, env.VIF_BLOB_DIR,
    env.VIF_AB_LOG, env.NO_COLOR == null ? '' : '1', ...argv]
  const body = fields.map(s => (s ?? '').replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D')).join('\n')
  const size = Buffer.byteLength(body)
  if (size > limit || argv.length >= 8192) throw new RangeError('VIF1 request too large')
  return 'VIF1' + String(size).padStart(8, '0') + body
}

function run(bin, argv, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, argv, {encoding: 'buffer', maxBuffer: argv[0] === 'blob' ? 32 << 20 : limit, timeout: 60000, ...options},
      (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) reject(error)
        else resolve({status: error?.code ?? 0, stdout, stderr})
      })
    child.stdin?.end()
  })
}

function exchange(socket, frame, signal) {
  return new Promise((resolve, reject) => {
    let data = Buffer.allocUnsafe(23), offset = 0, status, split
    const cancel = () => socket.destroy()
    function finish(result) {
      signal?.removeEventListener('abort', cancel)
      socket.off('data', receive).off('close', disconnect).unref()
      if (result) resolve(result)
      else reject(new Error('Incomplete VIF1 response'))
    }
    function disconnect() { finish() }
    function receive(chunk) {
      const n = chunk.copy(data, offset)
      offset += n
      if (offset < data.length) return
      if (status === undefined) {
        const header = data.toString('latin1')
        if (!/^VIF1[0-9]{19}$/.test(header)) return disconnect()
        status = Number(header.slice(4, 7))
        split = Number(header.slice(7, 15))
        const total = split + Number(header.slice(15))
        if (status > 255 || total > limit) return disconnect()
        data = Buffer.allocUnsafe(total)
        offset = 0
        return receive(chunk.subarray(n))
      }
      if (n !== chunk.length) return disconnect()
      finish({status, stdout: data.subarray(0, split), stderr: data.subarray(split)})
    }
    socket.ref().once('close', disconnect).on('data', receive)
    signal?.addEventListener('abort', cancel, {once:true})
    socket.write(frame)
  })
}

export class VifClient {
  #bin
  #env
  #path
  #socket
  #pending = Promise.resolve()

  constructor({bin = process.env.VIF_BIN || 'vif', env = process.env} = {}) {
    this.#bin = bin.includes('/') ? resolve(bin) : bin
    this.#env = env
  }

  async #connect(signal) {
    if (!this.#path) {
      const result = await run(this.#bin, ['daemon', 'start'], {env:this.#env, signal})
      const path = result.stdout.toString().replace(/\n$/, '')
      if (result.status || !isAbsolute(path)) throw new Error('Cannot start vifd')
      this.#path = path
    }
    // Node has no public getpeereid. Require the launcher's private directory.
    const dir = await lstat(dirname(this.#path)), sock = await lstat(this.#path)
    if (!dir.isDirectory() || (dir.mode & 0o077) || !sock.isSocket() ||
        dir.uid !== process.geteuid() || sock.uid !== dir.uid)
      throw new Error('Unsafe vifd endpoint')
    signal?.throwIfAborted()
    const socket = createConnection(this.#path)
    socket.on('error', () => socket.destroy()).setTimeout(60000, () => socket.destroy())
    return socket
  }

  async #query(argv, cwd, frame, signal, fallback) {
    signal?.throwIfAborted()
    if (process.env.VIF_NO_DAEMON !== '1' && process.env.CODEX_SANDBOX == null &&
        this.#env.VIF_NO_DAEMON !== '1' && this.#env.CODEX_SANDBOX == null &&
        process.getuid() === process.geteuid() && process.getgid() === process.getegid()) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!this.#socket || this.#socket.destroyed) this.#socket = await this.#connect(signal)
          signal?.throwIfAborted()
          return await exchange(this.#socket, frame, signal)
        } catch {
          this.#socket?.destroy()
          this.#path = undefined
          signal?.throwIfAborted()
        }
      }
    }
    if (!fallback) throw new Error('VIF1 unavailable')
    return run(this.#bin, argv, {cwd, signal, env: {...this.#env, VIF_NO_DAEMON: '1'}})
  }

  // Serialize concurrent calls because VIF1 correlates responses by order.
  // Set fallback:false if the caller needs to account for CLI execution itself.
  async exec(argv, {cwd = process.cwd(), signal, fallback = true} = {}) {
    cwd = resolve(cwd)
    const frame = request(argv, cwd, this.#env)
    const args = [...argv]
    const result = this.#pending.then(() => this.#query(args, cwd, frame, signal, fallback))
    this.#pending = result.then(() => {}, () => {})
    return result
  }

  #shortcut(cmd, args) {
    const options = args.at(-1)?.constructor === Object ? args.pop() : {}
    return this.exec([cmd, ...args], options)
  }

  read(...args) { return this.#shortcut('read', args) }
  search(...args) { return this.#shortcut('search', args) }
  pack(...args) { return this.#shortcut('pack', args) }
  close() { return this.#pending.then(() => { this.#socket?.destroy() }) }
}
