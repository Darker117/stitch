// Main side of a link: one authenticated control WebSocket to the node (requests, hardware and
// service updates), reconnecting on its own, plus local tunnels to the node's ComfyUI / rpc-server.
import { createReadStream, createWriteStream, mkdirSync, renameSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname } from 'node:path'
import { Transform } from 'node:stream'
import { app } from 'electron'
import WebSocket from 'ws'
import type { LinkedNode, NodeService, PcHardware } from '@shared/ipc'
import { nodeToken, touchNode, type StoredNode } from './store'
import { rankAddress } from './discovery'
import { TcpTunnel } from './tunnel'

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

export class NodeLink {
  state: LinkedNode['state'] = 'connecting'
  error?: string
  hw?: PcHardware
  services: NodeService[] = []
  models?: Record<string, string[]>
  version?: string
  /** Address the control socket is connected on. */
  address?: string
  private ws: WebSocket | null = null
  private calls = new Map<number, Pending>()
  private seq = 0
  private retry: NodeJS.Timeout | null = null
  private backoff = 0
  private beat: NodeJS.Timeout | null = null
  private lastHeard = 0
  private closed = false
  private tunnels = new Map<string, TcpTunnel>()

  constructor(
    public rec: StoredNode,
    private readonly hooks: { changed: () => void; online: (link: NodeLink) => void; push?: (link: NodeLink, msg: { t: string; [k: string]: unknown }) => void }
  ) {}

  get id(): string {
    return this.rec.id
  }

  get online(): boolean {
    return this.state === 'online'
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${nodeToken(this.rec.id) ?? ''}` }
  }

  /** Try each known address until the node answers. */
  connect(): void {
    this.closed = false
    if (this.ws || this.retry) return
    const addrs = [...this.rec.addresses].sort((a, b) => rankAddress(a) - rankAddress(b))
    if (!addrs.length || !nodeToken(this.rec.id)) {
      this.state = 'offline'
      this.error = 'No address for this PC yet'
      this.hooks.changed()
      return
    }
    void this.tryAddresses(addrs)
  }

  private async tryAddresses(addrs: string[]): Promise<void> {
    for (const addr of addrs) {
      if (this.closed) return
      const res = await this.open(addr)
      if (res === 'ok' || res === 'revoked') return
    }
    if (!this.closed) {
      if (this.state !== 'revoked') this.state = 'offline'
      this.hooks.changed()
      this.schedule()
    }
  }

  private open(addr: string): Promise<'ok' | 'failed' | 'revoked'> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://${host(addr)}:${this.rec.port}/api/node/ws`, { headers: this.headers(), handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 })
      let settled = false
      const done = (r: 'ok' | 'failed' | 'revoked'): void => {
        if (!settled) {
          settled = true
          resolve(r)
        }
      }
      ws.on('unexpected-response', (_req, res) => {
        ws.terminate()
        if (res.statusCode === 401) {
          this.state = 'revoked'
          this.error = `${this.rec.name} no longer recognises this PC — link it again.`
          this.hooks.changed()
          done('revoked')
        } else {
          this.error = res.statusCode === 403 ? `${this.rec.name} isn't offering itself as a node right now.` : `${this.rec.name} answered ${res.statusCode}`
          done('failed')
        }
      })
      ws.on('error', (err) => {
        if (!settled) this.error = `Can't reach ${this.rec.name} (${err.message})`
        done('failed')
      })
      ws.on('open', () => {
        this.ws = ws
        this.heartbeat(ws)
        this.address = addr
        this.backoff = 0
        done('ok')
      })
      ws.on('message', (data) => {
        this.lastHeard = Date.now()
        this.onMessage(data.toString())
      })
      ws.on('pong', () => (this.lastHeard = Date.now()))
      ws.on('close', (code) => {
        if (this.ws !== ws) return
        this.ws = null
        this.address = undefined
        for (const p of this.calls.values()) {
          clearTimeout(p.timer)
          p.reject(new Error(`${this.rec.name} disconnected`))
        }
        this.calls.clear()
        for (const t of this.tunnels.values()) t.reset()
        if (code === 4003) {
          this.state = 'revoked'
          this.error = `${this.rec.name} unlinked this PC.`
          this.hooks.changed()
          return
        }
        this.state = 'offline'
        this.hooks.changed()
        if (!this.closed) this.schedule()
      })
    })
  }

  /**
   * A node that vanishes without closing the connection (power cut, cable pulled, a hung process) stops
   * answering pings: drop the socket so it shows offline and running copies pause instead of hanging.
   */
  private heartbeat(ws: WebSocket): void {
    if (this.beat) clearInterval(this.beat)
    this.lastHeard = Date.now()
    this.beat = setInterval(() => {
      if (this.ws !== ws) {
        clearInterval(this.beat!)
        this.beat = null
        return
      }
      if (Date.now() - this.lastHeard > 25_000) {
        this.error = `${this.rec.name} stopped answering`
        ws.terminate()
        return
      }
      try {
        ws.ping()
      } catch {
        /* closing */
      }
    }, 8000)
  }

  private schedule(): void {
    if (this.retry || this.closed || this.state === 'revoked') return
    const delay = Math.min(30_000, 3000 * 2 ** this.backoff++)
    this.retry = setTimeout(() => {
      this.retry = null
      this.connect()
    }, delay)
  }

  /** New addresses from discovery: reconnect right away if we were stuck offline. */
  seenAt(addresses: string[], port: number): void {
    const merged = [...new Set([...addresses, ...this.rec.addresses])].sort((a, b) => rankAddress(a) - rankAddress(b)).slice(0, 6)
    const changed = merged.join() !== this.rec.addresses.join() || port !== this.rec.port
    if (changed) {
      this.rec = { ...this.rec, addresses: merged, port }
      touchNode(this.rec.id, { addresses: merged, port })
    }
    if (this.state === 'offline' && this.retry) {
      clearTimeout(this.retry)
      this.retry = null
      this.backoff = 0
      this.connect()
    }
  }

  private onMessage(text: string): void {
    let msg: { t: string; id?: number; ok?: boolean; v?: unknown; e?: string; hw?: PcHardware; services?: NodeService[]; models?: Record<string, string[]>; node?: { name?: string; version?: string } }
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    switch (msg.t) {
      case 'ready':
        this.state = 'online'
        this.error = undefined
        this.version = msg.node?.version
        this.hw = msg.hw
        this.services = msg.services ?? []
        this.models = msg.models
        touchNode(this.rec.id, { name: msg.node?.name ?? this.rec.name, version: msg.node?.version })
        if (msg.node?.name) this.rec = { ...this.rec, name: msg.node.name }
        this.hooks.changed()
        this.hooks.online(this)
        break
      case 'hw':
        this.hw = msg.hw
        touchNode(this.rec.id, {})
        this.hooks.changed()
        break
      case 'svc':
        this.services = msg.services ?? []
        this.hooks.changed()
        break
      case 'models':
        this.models = msg.models
        this.hooks.changed()
        this.hooks.push?.(this, msg)
        break
      case 'dl':
      case 'voice':
      case 'sync':
        this.hooks.push?.(this, msg)
        break
      case 'res': {
        const p = this.calls.get(msg.id ?? -1)
        if (!p) return
        this.calls.delete(msg.id!)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.v)
        else p.reject(new Error(msg.e ?? 'Request failed'))
        break
      }
    }
  }

  call<T = unknown>(op: string, a: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const ws = this.ws
    if (!ws || this.state !== 'online') return Promise.reject(new Error(`${this.rec.name} is offline`))
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id)
        reject(new Error(`${this.rec.name} didn't answer in time`))
      }, timeoutMs)
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      ws.send(JSON.stringify({ t: 'call', id, op, a }))
    })
  }

  /** Local port that relays to the node's ComfyUI or rpc-server on `gpu`. */
  async tunnel(kind: 'comfy' | 'rpc' | 'voice', gpu: number): Promise<number> {
    const key = `${kind}:${gpu}`
    let t = this.tunnels.get(key)
    if (!t) {
      t = new TcpTunnel(() => (this.address ? { url: `ws://${host(this.address)}:${this.rec.port}/api/node/tcp?to=${kind}&gpu=${gpu}`, headers: this.headers() } : null), `${this.rec.name} ${key}`)
      this.tunnels.set(key, t)
    }
    return t.listen()
  }

  closeTunnel(kind: 'comfy' | 'rpc' | 'voice', gpu: number): void {
    const key = `${kind}:${gpu}`
    this.tunnels.get(key)?.close()
    this.tunnels.delete(key)
  }

  service(kind: NodeService['kind'], gpu: number): NodeService | undefined {
    return this.services.find((s) => s.kind === kind && s.gpu === gpu)
  }

  /**
   * Stream a model file to the node's models folder over the LAN, from byte `offset` of it (a resume:
   * the node appends to the part it kept). Resolves when the node has the whole file.
   */
  putModel(f: { path: string; folder: string; name: string; size: number; mtime: number; offset: number }, onSent: (bytes: number) => void): { done: Promise<void>; abort: () => void } {
    const q = new URLSearchParams({ folder: f.folder, name: f.name, size: String(f.size), mtime: String(f.mtime), offset: String(f.offset) })
    return this.upload(`/api/node/model?${q}`, f, onSent)
  }

  /** A llama.cpp release file this PC has, to the node's install folder (it has no internet, or none to spare). */
  putBuild(f: { path: string; tag: string; name: string; size: number; sha256?: string }, onSent: (bytes: number) => void): { done: Promise<void>; abort: () => void } {
    const q = new URLSearchParams({ tag: f.tag, name: f.name, size: String(f.size), ...(f.sha256 ? { sha256: f.sha256 } : {}) })
    return this.upload(`/api/node/llama-file?${q}`, { path: f.path, size: f.size, offset: 0 }, onSent)
  }

  /** A file a synced document points at, to the node (content sync), from byte `offset` (a resume). */
  putSyncFile(f: { token: string; path: string; size: number; offset: number }, onSent: (bytes: number) => void): { done: Promise<void>; abort: () => void } {
    const q = new URLSearchParams({ t: f.token, size: String(f.size), offset: String(f.offset) })
    return this.upload(`/api/node/sync/file?${q}`, f, onSent)
  }

  /**
   * A file a synced document points at, from the node into `dest` (content sync): written to `<dest>.part` and
   * resumed from what that holds, renamed once whole. Resolves with its size.
   */
  getSyncFile(token: string, dest: string, onGot: (bytes: number) => void, signal?: AbortSignal): Promise<number> {
    return this.download(`/api/node/sync/file?${new URLSearchParams({ t: token })}`, dest, onGot, signal)
  }

  /** A model file from the node into `dest` (model sync) — the same way: `<dest>.part`, resumed, renamed once whole. */
  getSyncModel(folder: string, name: string, dest: string, onGot: (bytes: number) => void, signal?: AbortSignal): Promise<number> {
    return this.download(`/api/node/sync/model?${new URLSearchParams({ folder, name })}`, dest, onGot, signal)
  }

  private download(path: string, dest: string, onGot: (bytes: number) => void, signal?: AbortSignal): Promise<number> {
    if (!this.address) return Promise.reject(new Error(`${this.rec.name} is offline`))
    const part = `${dest}.part`
    let offset = 0
    try {
      offset = statSync(part).size
    } catch {
      /* none yet */
    }
    mkdirSync(dirname(dest), { recursive: true })
    return new Promise<number>((resolve, reject) => {
      const req = request({
        host: host(this.address!).replace(/^\[|\]$/g, ''),
        port: this.rec.port,
        method: 'GET',
        path,
        headers: { ...this.headers(), ...(offset > 0 ? { Range: `bytes=${offset}-` } : {}) }
      })
      let lastMoved = Date.now()
      const watch = setInterval(() => {
        if (Date.now() - lastMoved > 30_000) req.destroy(new Error(`${this.rec.name} stopped answering`))
      }, 5000)
      const fail = (err: Error): void => {
        clearInterval(watch)
        reject(err)
      }
      signal?.addEventListener('abort', () => req.destroy(new Error('Canceled')), { once: true })
      req.on('error', fail)
      req.on('response', (res) => {
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          let body = ''
          res.on('data', (c: Buffer) => (body += c.toString()))
          res.on('end', () => {
            let msg = `${this.rec.name} answered ${res.statusCode}`
            try {
              msg = (JSON.parse(body) as { error?: string }).error ?? msg
            } catch {
              /* not json */
            }
            fail(Object.assign(new Error(msg), { status: res.statusCode }))
          })
          return
        }
        const total = Number(res.headers['x-stitch-size'])
        // A whole file sent (no resume there): start the part over.
        const append = res.statusCode === 206 && offset > 0
        const out = createWriteStream(part, { flags: append ? 'a' : 'w' })
        let got = append ? offset : 0
        res.on('data', (chunk: Buffer) => {
          got += chunk.length
          lastMoved = Date.now()
          onGot(chunk.length)
        })
        res.on('error', (err) => {
          out.close()
          fail(err)
        })
        out.on('error', fail)
        out.on('finish', () => {
          clearInterval(watch)
          try {
            const have = statSync(part).size
            if (Number.isFinite(total) && have !== total) return reject(new Error(`The copy of ${basename(dest)} is incomplete (${have} of ${total} bytes)`))
            renameSync(part, dest)
            resolve(have)
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        })
        res.pipe(out)
      })
      req.end()
    })
  }

  private upload(path: string, f: { path: string; size: number; offset: number }, onSent: (bytes: number) => void): { done: Promise<void>; abort: () => void } {
    if (!this.address) throw new Error(`${this.rec.name} is offline`)
    const req = request({
      host: host(this.address).replace(/^\[|\]$/g, ''),
      port: this.rec.port,
      method: 'PUT',
      path,
      headers: { ...this.headers(), 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.size - f.offset) }
    })
    const file = createReadStream(f.path, { start: f.offset, highWaterMark: 1024 * 1024 })
    let sent = 0
    let aborted = false
    let cancel: () => void = () => {}
    // Nothing moved for this long (the node vanished without closing the connection): give up; the next attempt resumes.
    let lastMoved = Date.now()
    let watch: NodeJS.Timeout | null = null
    let settled = false
    const done = new Promise<void>((resolve, reject) => {
      const fail = (err: Error & { status?: number; restart?: boolean }): void => {
        if (watch) clearInterval(watch)
        file.destroy()
        req.destroy()
        if (!settled) reject(err)
        settled = true
      }
      watch = setInterval(() => {
        if (Date.now() - lastMoved > 30_000) fail(new Error(`${this.rec.name} stopped answering`))
      }, 5000)
      cancel = () => fail(Object.assign(new Error('Canceled'), { canceled: true }))
      req.on('response', (res) => {
        let body = ''
        lastMoved = Date.now()
        res.on('data', (c: Buffer) => (body += c.toString()))
        res.on('end', () => {
          if (res.statusCode === 200) {
            if (watch) clearInterval(watch)
            settled = true
            return resolve()
          }
          let msg = `${this.rec.name} answered ${res.statusCode}`
          let restart = false
          try {
            const j = JSON.parse(body) as { error?: string; restart?: boolean }
            msg = j.error ?? msg
            restart = !!j.restart
          } catch {
            /* not json */
          }
          fail(Object.assign(new Error(msg), { status: res.statusCode, restart }))
        })
        res.on('error', (err) => fail(err))
      })
      req.on('error', (err) => fail(aborted ? Object.assign(new Error('Canceled'), { canceled: true }) : err))
      file.on('error', (err) => fail(err))
    })
    let source: NodeJS.ReadableStream = file
    // Dev builds: STITCH_CLUSTER_COPY_BPS slows copies down to test interrupted transfers.
    const bps = !app.isPackaged ? Number(process.env.STITCH_CLUSTER_COPY_BPS) : 0
    if (bps > 0) source = file.pipe(throttle(bps))
    source.on('data', (chunk: Buffer) => {
      if (settled) return
      sent += chunk.length
      lastMoved = Date.now()
      onSent(sent)
    })
    source.pipe(req)
    return {
      done,
      abort: () => {
        aborted = true
        cancel()
      }
    }
  }

  close(): void {
    this.closed = true
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    if (this.beat) clearInterval(this.beat)
    this.beat = null
    for (const t of this.tunnels.values()) t.close()
    this.tunnels.clear()
    const ws = this.ws
    this.ws = null
    ws?.close(1000, 'Main closed the link')
    for (const p of this.calls.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('Link closed'))
    }
    this.calls.clear()
    this.state = 'offline'
  }

  view(): LinkedNode {
    return {
      id: this.rec.id,
      name: this.rec.name,
      address: this.address ?? this.rec.addresses[0],
      port: this.rec.port,
      state: this.state,
      error: this.state === 'online' ? undefined : this.error,
      version: this.version ?? this.rec.version,
      hardware: this.hw,
      services: this.services,
      lastSeenAt: this.rec.lastSeenAt
    }
  }
}

/** A stream that passes bytes on at most `bps` bytes per second (dev tests only). */
function throttle(bps: number): Transform {
  const started = Date.now()
  let passed = 0
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      passed += chunk.length
      const due = started + (passed / bps) * 1000
      setTimeout(() => cb(null, chunk), Math.max(0, due - Date.now()))
    }
  })
}

/** IPv6 literals need brackets in URLs. */
function host(addr: string): string {
  return addr.includes(':') && !addr.startsWith('[') ? `[${addr}]` : addr
}
