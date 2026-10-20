// Stitch's ComfyUI for other apps (Settings → GPUs → ComfyUI → Let other apps use it; `ComfyExposeSettings`): one
// address — 127.0.0.1:8188 by default, the port apps expect ComfyUI on, or this PC's network address — in front of the
// ComfyUI Stitch runs (the one picked, else the first running on this PC; per-GPU instances sit on 8190+ and come and
// go). HTTP and WebSocket pass through unchanged, with the Host / Origin rewritten so ComfyUI's own same-origin check
// passes for requests this proxy let through: no Origin (an app, a script), a page served through this address
// (ComfyUI's own UI), or an origin the CORS setting allows (then the CORS headers are added and preflights answered
// here). On the network only private / Tailscale / link-local addresses are served — ComfyUI has no sign-in.
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { networkInterfaces } from 'node:os'
import { COMFY_EXPOSE_PORT, isPrivateAddress, type ComfyExposeStatus } from '@shared/comfy-engine'
import { getSettings, onSettingsChanged } from '../../settings'
import type { Instance } from './jobs'

interface Config {
  on: boolean
  host: 'local' | 'lan'
  port: number
  cors: string
  target?: string
}

let server: Server | null = null
let running: { key: string; port: number; host: 'local' | 'lan' } | null = null
let error: string | undefined
let instancesOf: () => Instance[] = () => []
let notify: () => void = () => {}

function config(): Config {
  const e = getSettings().comfyEngine?.expose
  const port = Number(e?.port)
  return { on: !!e?.on, host: e?.host === 'lan' ? 'lan' : 'local', port: Number.isInteger(port) && port > 0 && port < 65536 ? port : COMFY_EXPOSE_PORT, cors: (e?.cors ?? '').trim(), target: e?.target }
}

/** The ComfyUI that answers now. */
function target(): Instance | undefined {
  const all = instancesOf().filter((i) => !i.connector.node && i.connector.enabled)
  const want = config().target
  return (want ? all.find((i) => i.connector.id === want && i.online) : undefined) ?? all.find((i) => i.online && i.connector.managed) ?? all.find((i) => i.online)
}

function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address)) out.push(a.address)
  return out
}

export function exposeStatus(): ComfyExposeStatus {
  const c = config()
  const t = target()
  const urls = running ? [`http://127.0.0.1:${running.port}`, ...(running.host === 'lan' ? lanAddresses().map((a) => `http://${a}:${running!.port}`) : [])] : []
  return { on: c.on, urls, ...(t ? { target: { id: t.connector.id, name: t.connector.name, url: t.connector.url } } : {}), ...(error ? { error } : {}) }
}

/** May this request through? An app (no Origin), ComfyUI's own page through this address, or an origin the CORS setting lists. */
function originOf(req: IncomingMessage): { ok: boolean; cross?: string } {
  const origin = req.headers.origin
  if (!origin) return { ok: true }
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return { ok: false }
  }
  if (req.headers.host && o.host === req.headers.host) return { ok: true }
  const cors = config().cors
  if (cors === '*') return { ok: true, cross: origin }
  const allowed = cors
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  return allowed.includes(o.origin) ? { ok: true, cross: origin } : { ok: false }
}

function corsHeaders(origin: string, req: IncomingMessage): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': String(req.headers['access-control-request-headers'] ?? 'Content-Type, Authorization, Comfy-User'),
    'access-control-max-age': '600',
    vary: 'Origin'
  }
}

function deny(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: message }))
}

/** 'local' listens on 127.0.0.1 only; on the network, only private addresses (a forwarded port never reaches ComfyUI). */
function allowedPeer(req: IncomingMessage): boolean {
  return running?.host !== 'lan' || isPrivateAddress(req.socket.remoteAddress ?? '')
}

function onRequest(req: IncomingMessage, res: ServerResponse): void {
  if (!allowedPeer(req)) return deny(res, 403, 'Only devices on this network can use this ComfyUI')
  const o = originOf(req)
  if (!o.ok) return deny(res, 403, "This web page isn't allowed to use Stitch's ComfyUI (Settings → GPUs → ComfyUI → Web pages allowed)")
  if (req.method === 'OPTIONS' && o.cross) {
    res.writeHead(204, corsHeaders(o.cross, req))
    return void res.end()
  }
  const t = target()
  if (!t) return deny(res, 503, "Stitch's ComfyUI isn't running right now")
  const url = new URL(t.connector.url)
  const headers = { ...req.headers, host: url.host }
  if (headers.origin) headers.origin = url.origin
  const up = request({ host: url.hostname, port: url.port || 80, method: req.method, path: req.url, headers }, (r) => {
    const out: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !k.startsWith('access-control-')) out[k] = v
    if (o.cross) Object.assign(out, corsHeaders(o.cross, req))
    res.writeHead(r.statusCode ?? 502, out)
    r.pipe(res)
  })
  up.on('error', () => {
    if (!res.headersSent) deny(res, 502, "Stitch's ComfyUI didn't answer")
    else res.destroy()
  })
  req.pipe(up)
}

function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const t = target()
  const o = originOf(req)
  if (!allowedPeer(req) || !o.ok || !t) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const url = new URL(t.connector.url)
  const up = connect(Number(url.port || 80), url.hostname)
  up.on('connect', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      const lk = k.toLowerCase()
      const v = lk === 'host' ? url.host : lk === 'origin' ? url.origin : req.rawHeaders[i + 1]
      lines.push(`${k}: ${v}`)
    }
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) up.write(head)
    socket.pipe(up).pipe(socket)
  })
  const close = (): void => {
    socket.destroy()
    up.destroy()
  }
  up.on('error', close)
  socket.on('error', close)
  socket.on('close', () => up.destroy())
  up.on('close', () => socket.destroy())
}

function stop(): void {
  server?.close()
  server?.closeAllConnections?.()
  server = null
  running = null
}

function apply(): void {
  const c = config()
  const key = c.on ? `${c.host}:${c.port}` : ''
  if ((running?.key ?? '') === key && (key === '' || server)) return
  stop()
  error = undefined
  if (!c.on) return notify()
  const s = createServer(onRequest)
  s.on('upgrade', onUpgrade)
  s.on('error', (err: NodeJS.ErrnoException) => {
    error = err.code === 'EADDRINUSE' ? `Port ${c.port} is in use — another ComfyUI or app has it. Pick another port.` : err.message
    if (server === s) {
      server = null
      running = null
    }
    notify()
  })
  s.listen(c.port, c.host === 'lan' ? '0.0.0.0' : '127.0.0.1', () => {
    running = { key, port: c.port, host: c.host }
    notify()
  })
  server = s
}

export function initExpose(instances: () => Instance[], changed: () => void): void {
  instancesOf = instances
  notify = changed
  apply()
  onSettingsChanged(() => apply())
}

export function shutdownExpose(): void {
  stop()
}
