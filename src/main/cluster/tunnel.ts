// TCP to a node's services. ComfyUI and llama.cpp's rpc-server listen on 127.0.0.1 on the node and are never exposed
// to the LAN: the main opens a local listener per service (127.0.0.1:<random>), and each connection to it becomes one
// authenticated connection to the node (token-checked before the upgrade), which the node splices onto its local
// service. One connection per TCP connection keeps backpressure end to end and never blocks one stream behind another.
//
// Nodes from 0.21.4 take a raw byte pipe (`/api/node/pipe`: an HTTP upgrade, then the bytes as they are). Before, every
// byte went in WebSocket frames — masked and unmasked in JavaScript on both PCs' main threads, gigabytes of it when
// llama.cpp streamed a model to a node's GPU, enough to make the window stop answering. An older node answers 404 there
// and gets the WebSocket tunnel (`/api/node/tcp`) as before.
import { request } from 'node:http'
import { createServer, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import WebSocket, { createWebSocketStream } from 'ws'

/** Pipe a TCP socket and a WebSocket both ways; closing either closes both. */
export function splice(sock: Socket, ws: WebSocket): void {
  sock.setNoDelay(true)
  const stream = createWebSocketStream(ws)
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    sock.destroy()
    stream.destroy()
  }
  sock.pipe(stream).pipe(sock)
  sock.on('error', close)
  sock.on('close', close)
  stream.on('error', close)
  stream.on('close', close)
}

/** Pipe two byte streams both ways (`head` = bytes that came with the upgrade); closing either closes both. */
export function pipeBoth(a: Duplex, b: Duplex, head?: Buffer): void {
  for (const s of [a, b]) {
    const n = s as Partial<Socket>
    n.setNoDelay?.(true)
    n.setKeepAlive?.(true, 30_000)
  }
  if (head?.length) b.write(head)
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    a.destroy()
    b.destroy()
  }
  a.pipe(b).pipe(a)
  for (const s of [a, b]) {
    s.on('error', close)
    s.on('close', close)
  }
}

export interface TunnelTarget {
  url: string
  headers: Record<string, string>
}

/** A local listener whose connections are relayed to one service on a node. */
export class TcpTunnel {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  /** The node takes raw pipes (unknown until the first connection; an older node answers 404). */
  private pipes: boolean | undefined
  port = 0

  constructor(
    private readonly target: () => TunnelTarget | null,
    private readonly label: string
  ) {}

  async listen(): Promise<number> {
    if (this.server) return this.port
    const server = createServer((sock) => this.onConnection(sock))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.port = (server.address() as { port: number }).port
    return this.port
  }

  private onConnection(sock: Socket): void {
    const t = this.target()
    if (!t) {
      sock.destroy()
      return
    }
    this.sockets.add(sock)
    sock.on('close', () => this.sockets.delete(sock))
    if (this.pipes === false) return this.viaWebSocket(sock, t)
    this.viaPipe(sock, t)
  }

  /** The raw pipe; a node without it (404) gets the WebSocket tunnel, now and from then on. */
  private viaPipe(sock: Socket, t: TunnelTarget): void {
    const u = new URL(t.url.replace(/^ws/, 'http'))
    u.pathname = u.pathname.replace(/\/api\/node\/tcp$/, '/api/node/pipe')
    const req = request(u, { method: 'GET', headers: { ...t.headers, Connection: 'Upgrade', Upgrade: 'stitch-pipe' }, timeout: 8000 })
    let settled = false
    req.on('upgrade', (_res, upstream, head) => {
      settled = true
      this.pipes = true
      if (sock.destroyed) return upstream.destroy()
      // Bytes the service sent along with the upgrade go first.
      if (head?.length) sock.write(head)
      pipeBoth(sock, upstream)
    })
    req.on('response', (res) => {
      settled = true
      res.resume()
      if (res.statusCode === 404 || res.statusCode === 400) {
        this.pipes = false
        return this.viaWebSocket(sock, t)
      }
      console.warn(`[cluster] ${this.label} tunnel refused (${res.statusCode})`)
      sock.destroy()
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', (err) => {
      if (settled) return
      console.warn(`[cluster] ${this.label} tunnel: ${err.message}`)
      sock.destroy()
    })
    sock.once('close', () => {
      if (!settled) req.destroy()
    })
    req.end()
  }

  private viaWebSocket(sock: Socket, t: TunnelTarget): void {
    const ws = new WebSocket(t.url, { headers: t.headers, perMessageDeflate: false, handshakeTimeout: 8000, maxPayload: 256 * 1024 * 1024 })
    ws.on('unexpected-response', (_req, res) => {
      console.warn(`[cluster] ${this.label} tunnel refused (${res.statusCode})`)
      ws.terminate()
      sock.destroy()
    })
    splice(sock, ws)
  }

  /** Drop live connections (e.g. the node went away) but keep listening. */
  reset(): void {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    // The node may come back on another version.
    this.pipes = undefined
  }

  close(): void {
    this.reset()
    this.server?.close()
    this.server = null
  }
}
