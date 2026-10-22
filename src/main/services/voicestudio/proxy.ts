// The loopback server the Voice studio's frame loads VoiceStudio from. It plays the part VoiceStudio's Electron
// shell plays for its window (`app://voicestudio`): its web UI served as it ships, `/api/*` forwarded to the backend
// with the prefix taken off (HTTP and WebSockets), so the UI runs exactly as it does in its own app. Two things
// are added to the page, the way a user stylesheet would be: Stitch's theme (`/__stitch/theme.css`, built by the
// renderer from the live tokens) and a small script (`/__stitch/bridge.js`) that keeps that theme last, applies
// theme changes Stitch posts while it's open, and tells Stitch which page it's on.
//
// Only this PC: it listens on 127.0.0.1, answers only Host 127.0.0.1 / localhost on its own port (no DNS
// rebinding), and refuses changes (non-GET) that carry another page's Origin.
import { app } from 'electron'
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { extname, join, normalize, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { stitchApi } from './shared'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm'
}

const HOP = new Set(['host', 'origin', 'referer', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'cookie'])

interface ProxyDeps {
  /** The unpacked release's renderer folder ('' = not installed). */
  root(): string
  /** The backend's port (0 = not running). */
  backend(): number
  /** Someone used it (a request or a socket from the page). */
  used(): void
}

let server: Server | null = null
let port = 0
let deps: ProxyDeps | null = null
let sockets = 0
let themeCss = ''
const themeFile = (): string => join(app.getPath('userData'), 'voicestudio-theme.css')

export const proxyOrigin = (): string => (port ? `http://127.0.0.1:${port}` : '')
export const openSockets = (): number => sockets

/** Is this the Voice studio's frame (for frame navigation, permissions and request rules in main)? */
export function isVoiceStudioOrigin(url: string): boolean {
  if (!port) return false
  try {
    const u = new URL(url)
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === port
  } catch {
    return false
  }
}

export function setThemeCss(css: string): void {
  themeCss = css
  try {
    writeFileSync(themeFile(), css)
  } catch {
    /* read-only profile */
  }
}

function theme(): string {
  if (!themeCss && existsSync(themeFile())) themeCss = readFileSync(themeFile(), 'utf8')
  return themeCss
}

/** The script added to its page (bridge.js: theme upkeep, the page it's on, the speed slider as Stitch's). */
const BRIDGE = Object.values(import.meta.glob('./bridge.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)[0] ?? ''

function hostOk(req: IncomingMessage): boolean {
  const h = req.headers.host ?? ''
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`
}

function originOk(req: IncomingMessage): boolean {
  const o = req.headers.origin
  if (!o || o === 'null') return req.method === 'GET' || req.method === 'HEAD' || !o
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`
}

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const base = deps?.root() ?? ''
  if (!base) return send(res, 503, 'VoiceStudio isn’t installed')
  const root = resolve(base)
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return send(res, 400, 'Bad request')
  }
  if (decoded.includes('\0')) return send(res, 400, 'Bad request')
  const rel = normalize(decoded).replace(/^[/\\]+/, '')
  let file = resolve(root, rel || 'index.html')
  if (file !== root && !file.startsWith(root + sep)) return send(res, 403, 'Forbidden')
  let isFile = existsSync(file) && statSync(file).isFile()
  // The SPA: paths without an extension are its routes.
  if (!isFile && extname(file) === '') {
    file = join(root, 'index.html')
    isFile = existsSync(file)
  }
  if (!isFile) return send(res, 404, 'Not found')
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  if (file === join(root, 'index.html')) {
    // Stitch's theme and bridge go last in <head>: after VoiceStudio's own stylesheet, before its module runs.
    const html = readFileSync(file, 'utf8').replace('</head>', '    <link id="stitch-theme" rel="stylesheet" href="/__stitch/theme.css" />\n    <script src="/__stitch/bridge.js"></script>\n  </head>')
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' })
    res.end(req.method === 'HEAD' ? undefined : html)
    return
  }
  const size = statSync(file).size
  res.writeHead(200, { 'content-type': type, 'content-length': String(size), 'cache-control': 'public, max-age=3600' })
  if (req.method === 'HEAD') return void res.end()
  createReadStream(file).pipe(res)
}

function forward(req: IncomingMessage, res: ServerResponse, path: string): void {
  const bp = deps?.backend() ?? 0
  if (!bp) return send(res, 503, JSON.stringify({ detail: '[starting] VoiceStudio is starting in Stitch — one moment.' }), 'application/json; charset=utf-8')
  const headers: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k) && !k.startsWith('sec-') && !k.startsWith('proxy-')) headers[k] = v
  headers.host = `127.0.0.1:${bp}`
  const up = httpRequest({ host: '127.0.0.1', port: bp, method: req.method, path, headers }, (r) => {
    const out: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && k !== 'connection' && k !== 'keep-alive') out[k] = v
    res.writeHead(r.statusCode ?? 502, out)
    r.pipe(res)
  })
  up.on('error', (err) => {
    if (!res.headersSent) send(res, 502, JSON.stringify({ detail: `VoiceStudio didn’t answer (${err.message})` }), 'application/json; charset=utf-8')
    else res.destroy()
  })
  req.on('aborted', () => up.destroy())
  res.on('close', () => up.destroy())
  req.pipe(up)
}

function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = req.url ?? '/'
  const bp = deps?.backend() ?? 0
  if (!hostOk(req) || !originOk(req) || !url.startsWith('/api/') || !bp) return void socket.destroy()
  deps?.used()
  const path = url.slice(4) || '/'
  const up = connect(bp, '127.0.0.1', () => {
    const lines = [`${req.method ?? 'GET'} ${path} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      const lk = k.toLowerCase()
      if (lk === 'host' || lk === 'origin' || lk === 'cookie') continue
      lines.push(`${k}: ${req.rawHeaders[i + 1]}`)
    }
    lines.push(`Host: 127.0.0.1:${bp}`)
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) up.write(head)
    socket.pipe(up)
    up.pipe(socket)
  })
  sockets++
  let done = false
  const close = (): void => {
    if (done) return
    done = true
    sockets--
    deps?.used()
    up.destroy()
    socket.destroy()
  }
  up.on('error', close)
  up.on('close', close)
  socket.on('error', close)
  socket.on('close', close)
}

export async function startProxy(d: ProxyDeps): Promise<string> {
  deps = d
  if (server) return proxyOrigin()
  const s = createServer((req, res) => {
    if (!hostOk(req)) return send(res, 421, 'Misdirected request')
    if (!originOk(req)) return send(res, 403, 'Forbidden')
    const u = new URL(req.url ?? '/', 'http://x')
    const p = u.pathname
    if (p === '/__stitch/theme.css') return send(res, 200, theme(), 'text/css; charset=utf-8')
    if (p === '/__stitch/bridge.js') return send(res, 200, BRIDGE, 'text/javascript; charset=utf-8')
    // What Stitch shares with it (speech-to-text): OpenAI-compatible routes its backend is pointed at.
    if (p.startsWith('/__stitch/v1')) return void stitchApi(req, res, p).catch((err: unknown) => send(res, 500, JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }), 'application/json; charset=utf-8'))
    if (p === '/api' || p.startsWith('/api/')) {
      deps?.used()
      return forward(req, res, (p.slice(4) || '/') + u.search)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed')
    serveStatic(req, res, p)
  })
  s.on('upgrade', upgrade)
  // The page streams progress over long requests; never cut them.
  s.requestTimeout = 0
  s.headersTimeout = 60_000
  // The same port every run: the page's origin is where VoiceStudio keeps its own state (setup done, layout,
  // preferences in localStorage), so a new port would be a fresh VoiceStudio each time.
  const portFile = join(app.getPath('userData'), 'voicestudio-proxy.json')
  let want = 3960
  try {
    want = (JSON.parse(readFileSync(portFile, 'utf8')) as { port?: number }).port || want
  } catch {
    /* first run */
  }
  const listen = (p: number): Promise<boolean> =>
    new Promise((res) => {
      const onErr = (): void => res(false)
      s.once('error', onErr)
      s.listen(p, '127.0.0.1', () => {
        s.off('error', onErr)
        res(true)
      })
    })
  let ok = await listen(want)
  for (let p = 3961; !ok && p < 3990; p++) ok = await listen(p)
  if (!ok) ok = await listen(0)
  if (!ok) throw new Error('No free port for VoiceStudio’s page')
  const addr = s.address()
  port = typeof addr === 'object' && addr ? addr.port : 0
  if (port !== want) {
    try {
      writeFileSync(portFile, JSON.stringify({ port }))
    } catch {
      /* read-only profile */
    }
  }
  server = s
  return proxyOrigin()
}

export function stopProxy(): void {
  server?.close()
  server = null
  port = 0
}
