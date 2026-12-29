// LAN server for the Stitch phone app: pairing, a WebSocket that carries every IPC channel and
// event, and HTTP media endpoints (range files, thumbnails, wallpapers, uploads).
//
//   GET  /api/hello                         → who is this (no auth)
//   POST /api/pair       {code|secret, …}   → { token, deviceId, … } (pairing window only)
//   WS   /api/ws                            → first message { t:'auth', token }, then RPC
//   WS   /api/voice                         → first message { t:'auth', token }, then relayed to the voice chat server
//   GET  /api/f/<mediaKey>/<abs path>       → a file (Range)
//   GET  /api/t/<mediaKey>/<size>/<path>    → JPEG thumbnail (falls back to the file)
//   GET  /api/wp/<mediaKey>/<id>/<rel>      → Wallpaper Engine web wallpaper files
//   POST /api/upload?name=…  (x-stitch-token) → { path } on the PC
import { app } from 'electron'
import { randomBytes, randomInt } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocket as WebSocketClient, WebSocketServer, type RawData, type WebSocket } from 'ws'
import type { EventChannel, PairingInfo, RemoteHost } from '@shared/ipc'
import { fetchPatterns, type SkillFetchRequest } from '@shared/skills'
import { invokeHandler, onEmit } from '../ipc'
import { log } from '../log'
import { db } from '../store'
import { realtimeUpstream } from '../services/voice/realtime'
import { decode, encode, hasUndefinedMarks, restoreUndefined, WIRE_CAPS } from './codec'
import { addDevice, deviceForMediaKey, deviceForToken, pcId, removeDevice, rendezvous, touchDevice, type StoredDevice } from './devices'
import { mindThoughtsSince, onMindThought } from '../services/mind'
import { Session } from './sessions'
import { serveR1 } from './r1'
import { inExports, mayServe, notFound, phoneMayRead, receiveUpload, sendFile, sendWallpaperFile, thumbnail } from './files'
import { clientIp, Limiter } from './limiter'

/** Channels a phone may not call: PC-side dialogs, pairing management and files by PC path. */
const BLOCKED = new Set<string>([
  // Windows Firewall: a permission prompt on the PC.
  'firewall:allow',
  // A folder on the PC.
  'backup:openFolder',
  // Strata: installs (big downloads), folders and its web app are the PC's.
  'strata:install',
  'strata:update',
  'strata:useFolder',
  'strata:openApp',
  'strata:openFolder',
  'strata:guessFiles',
  // The ComfyUI page's canvas lives in the PC's window.
  'comfy:canvasRead',
  'comfy:canvasLoad',
  'comfy:canvasEdit',
  'comfy:canvasRun',
  'comfy:canvasOpen',
  'sys:backdrop',
  'app:busy',
  'app:openLogs',
  // VoiceStudio's page runs in the PC's window; installing / removing it is done there.
  'voicestudio:install',
  'voicestudio:cancel',
  'voicestudio:remove',
  'voicestudio:openFolder',
  'voicestudio:theme',
  // Stitch's ComfyUI: setting it up, updating and removing it happen on the PC.
  'codex:signIn',
  'codex:updateCli',
  'comfyEngine:install',
  'comfyEngine:cancel',
  'comfyEngine:update',
  'comfyEngine:rollback',
  'comfyEngine:updateTorch',
  'comfyEngine:rollbackTorch',
  'comfyEngine:checkCard',
  'comfyEngine:remove',
  'comfyEngine:places',
  'comfyEngine:openFolder',
  'setup:folders',
  'agents:install',
  'agents:signIn',
  'agents:externalToken',
  'sys:pickFiles',
  'sys:pickFolder',
  'models:addDir',
  'sys:saveDialog',
  // Phones download onto themselves (answered on the phone); never a save dialog on the PC.
  'sys:download',
  'remote:setEnabled',
  'remote:pairStart',
  'remote:pairCancel',
  'remote:r1Pair',
  'serve:newKey',
  'serve:dropKey',
  // Devices lending their hardware are paired and removed on the PC.
  'pool:pair',
  'pool:pairCancel',
  'pool:remove',
  'remote:revoke',
  'update:install',
  'update:setChannel',
  'update:setDevToken',
  // Music tools that read or write PC file paths.
  'music:writeFile',
  'music:convert',
  'music:exportProject',
  'music:importProject',
  // Chub / Tavern card files at PC paths.
  'chub:readFile',
  'chub:importFile',
  'chub:exportFile',
  // App tool calls from agent harnesses run in the PC's window only.
  'agent:tools',
  'agent:toolResult',
  'agent:toolProgress',
  'agent:screenshot',
  // Opens Explorer / VS Code on the PC.
  'agents:open',
  // Open (run), read or write any path on the PC: the phone opens files itself (`mobile/src/bridge/system.ts`), and
  // reads / writes only inside its own folders there (PHONE_READ, EXPORT_DEST).
  'sys:openPath',
  'sys:readText',
  'sys:writeText',
  'assets:copyTo',
  'skills:export',
  'editor:export'
])

/**
 * Blocked file writers a phone may still use to write into the PC's exports folder — where its save dialog points
 * (`remote:savePath`); the phone then saves the file onto itself. Value: the index of the destination argument.
 */
const EXPORT_DEST: Record<string, number> = {
  'music:convert': 2,
  'music:writeFile': 0,
  'music:exportProject': 1,
  'sys:writeText': 0,
  'assets:copyTo': 1,
  'skills:export': 1,
  'editor:export': 1
}
/** …which may also leave the destination to Stitch (its library). */
const OWN_DEST = new Set(['editor:export'])

/** Blocked file readers a phone may still use on what it uploaded and the library (`files.ts phoneMayRead`). Value: the path's index. */
const PHONE_READ: Record<string, number> = { 'sys:readText': 0 }

/** May a phone make this blocked call after all — a writer aimed at the exports folder, a reader at its own files? */
function phonePathOk(ch: string, args: unknown[]): boolean {
  if (ch in PHONE_READ) return phoneMayRead(args[PHONE_READ[ch]])
  if (!(ch in EXPORT_DEST)) return false
  const dest = args[EXPORT_DEST[ch]]
  return inExports(dest) || (OWN_DEST.has(ch) && !dest)
}

interface Client {
  ws: WebSocket
  device: StoredDevice
  alive: boolean
  /** The phone's link session (phones that name one — `sessions.ts`). */
  session?: Session<Client>
  /** Only these events (a Rabbit R1 names the few it uses — `@shared/r1 R1_EVENTS`); unset = every event. */
  wants?: Set<string>
}

/** This run of Stitch: a phone whose calls were sent to another run can't count on them being answered once. */
const EPOCH = randomBytes(6).toString('hex')

export interface RemoteHooks {
  /** Pairing or connection state changed (Settings → Phone refreshes). */
  changed: () => void
  paired: (device: StoredDevice) => void
  /** Public address (Access from anywhere), if one is up. */
  publicUrl: () => string | undefined
  /** Phones may pair and connect (the server also runs for a node PC with phones off). */
  phonesAllowed: () => boolean
  /** Linked-PC endpoints under /api/node/ (src/main/cluster/node.ts). They have their own tokens. */
  node: () => NodeEndpoints | null
  /** Devices lending their hardware, under /api/worker/ (src/main/services/pool). Their own tokens too. */
  worker: () => NodeEndpoints | null
  /** A phone was unpaired (its lending goes too). */
  revoked?: (deviceId: string) => void
  /** This PC's own Wi-Fi network for phones (`direct.ts`), when it hosts one: sent only to paired phones. */
  direct: () => { ssid: string; pass: string } | undefined
}

export interface NodeEndpoints {
  http: (req: IncomingMessage, res: ServerResponse, ctx: { ip: string; limiter: Limiter }) => Promise<boolean>
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, ctx: { ip: string; limiter: Limiter }) => boolean
  /** Extra fields for /api/hello. */
  hello: () => Record<string, unknown>
}

export { clientIp, Limiter }

// ─── Addresses ───────────────────────────────────────────────────────────────

function isTailscale(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

function isPrivate(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

/** How a phone at `ip` reached this PC, in words (the log). */
function routeWords(req: IncomingMessage, ip: string): string {
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''
  // Through a tunnel on this PC: the address is the phone's own on the internet.
  if (peer !== ip) return 'the internet'
  const [a, b, c] = ip.split('.').map(Number)
  // Windows gives clients of a network it hosts 192.168.137.x.
  if (a === 192 && b === 168 && c === 137) return 'this PC’s own Wi-Fi'
  if (isTailscale(ip)) return 'Tailscale'
  return isPrivate(ip) || ip === '127.0.0.1' ? 'the local network' : 'the internet'
}

let hostsAt = 0
let hostsKept: RemoteHost[] = []

/** IPv4 addresses a phone can reach, LAN first. */
export function localHosts(): RemoteHost[] {
  // Asked on every sign-in, status read and timer; Windows can take seconds to list its adapters while one changes.
  if (Date.now() - hostsAt < 2000) return hostsKept.map((h) => ({ ...h }))
  const out: RemoteHost[] = []
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue
      // Skip virtual adapters (Hyper-V, WSL, VirtualBox, VMware) — phones can't reach them.
      if (/vEthernet|WSL|VirtualBox|VMware|Hyper-V|Loopback/i.test(name) && !isTailscale(a.address)) continue
      out.push({ address: a.address, label: isTailscale(a.address) ? 'Tailscale' : isPrivate(a.address) ? 'LAN' : 'Other' })
    }
  }
  const rank = (h: RemoteHost): number => (h.label === 'LAN' ? 0 : h.label === 'Tailscale' ? 1 : 2)
  hostsKept = out.sort((x, y) => rank(x) - rank(y))
  hostsAt = Date.now()
  return hostsKept.map((h) => ({ ...h }))
}

let nameAt = 0
let nameKept = ''

export function pcName(): string {
  if (!nameKept || Date.now() - nameAt > 60_000) {
    nameKept = hostname().replace(/\.local$/i, '')
    nameAt = Date.now()
  }
  return nameKept
}

// ─── Server ──────────────────────────────────────────────────────────────────

export class RemoteServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private clients = new Set<Client>()
  /** Phones' link sessions by `<deviceId>:<session id>` — kept RESUME_MS after their socket drops. */
  private sessions = new Map<string, Session<Client>>()
  /** Phone voice-chat relays (/api/voice), by device. */
  private voices = new Set<{ ws: WebSocket; deviceId: string }>()
  /** Every TCP connection of the server, upgraded ones included (stop() cuts what's left). */
  private sockets = new Set<Socket>()
  private offEmit: (() => void) | null = null
  private heartbeat: NodeJS.Timeout | null = null
  private pairing: { code: string; secret: string; expiresAt: number; failures: number } | null = null
  /** Coalesce rapid job progress (live previews) per job so phones get ~6 updates/s. */
  private throttled = new Map<string, { timer: NodeJS.Timeout; payload: unknown; event: EventChannel }>()
  /**
   * Model replies stream to the phone that asked (`llm:stream` request id → its device): every token of every reply,
   * the PC's own chats included, used to go to every phone, which parsed and dropped it. By device, so a phone that
   * reconnects mid-reply still gets the rest.
   */
  private streams = new Map<string, string>()
  port = 0
  error?: string
  private limiter = new Limiter()

  constructor(private readonly hooks: RemoteHooks) {}

  /** Every base URL a phone can try, best first: LAN, Tailscale, then the public address. */
  endpoints(): string[] {
    const list = localHosts().map((h) => `http://${h.address}:${this.port}`)
    const pub = this.hooks.publicUrl()
    if (pub) list.push(pub)
    return list
  }

  /** Tell connected phones about new addresses (e.g. the public tunnel changed). */
  announceEndpoints(): void {
    const text = encode({ t: 'endpoints', endpoints: this.endpoints(), rendezvous: rendezvous(), direct: this.hooks.direct() })
    for (const c of this.clients) if (c.ws.readyState === c.ws.OPEN) c.ws.send(text)
  }

  get running(): boolean {
    return !!this.server?.listening
  }

  onlineDeviceIds(): Set<string> {
    return new Set([...this.clients].map((c) => c.device.id))
  }

  async start(port: number): Promise<void> {
    await this.stop()
    this.error = undefined
    const server = createServer((req, res) => void this.onHttp(req, res))
    server.on('connection', (sock) => {
      this.sockets.add(sock)
      sock.on('close', () => this.sockets.delete(sock))
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: { threshold: 8192 } })
    server.on('upgrade', (req, socket, head) => {
      const node = this.hooks.node()
      if (req.url?.startsWith('/api/node/')) {
        if (!node?.upgrade(req, socket, head, { ip: clientIp(req), limiter: this.limiter })) socket.destroy()
        return
      }
      if (req.url?.startsWith('/api/worker/')) {
        if (!this.hooks.worker()?.upgrade(req, socket, head, { ip: clientIp(req), limiter: this.limiter })) socket.destroy()
        return
      }
      if (req.url?.startsWith('/api/voice')) {
        wss.handleUpgrade(req, socket, head, (ws) => this.onVoiceSocket(ws, req))
        return
      }
      if (!req.url?.startsWith('/api/ws')) return socket.destroy()
      wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws, req))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '0.0.0.0', () => {
        server.off('error', reject)
        resolve()
      })
    }).catch((err: NodeJS.ErrnoException) => {
      this.error = err.code === 'EADDRINUSE' ? `Port ${port} is already in use` : err.message
      throw new Error(this.error)
    })
    server.on('error', (err) => {
      this.error = err.message
      this.hooks.changed()
    })
    this.server = server
    this.wss = wss
    this.port = port
    this.offEmit = onEmit((event, payload) => this.broadcast(event, payload))
    this.heartbeat = setInterval(() => {
      const now = Date.now()
      for (const [key, s] of this.sessions) if (s.sweep(now)) this.sessions.delete(key)
      for (const c of this.clients) {
        if (!c.alive) {
          c.ws.terminate()
          continue
        }
        c.alive = false
        try {
          c.ws.ping()
        } catch {
          /* closing */
        }
      }
    }, 20_000)
  }

  async stop(): Promise<void> {
    this.offEmit?.()
    this.offEmit = null
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    for (const t of this.throttled.values()) clearTimeout(t.timer)
    this.throttled.clear()
    for (const c of this.clients) c.ws.close(1001, 'Stitch stopped the phone remote')
    this.clients.clear()
    this.sessions.clear()
    this.closeVoices()
    this.wss?.close()
    this.wss = null
    const s = this.server
    this.server = null
    if (!s) return
    const closed = new Promise<void>((r) => s.close(() => r()))
    // close() waits for every connection, upgraded ones too (a linked PC's control socket, a tunnel): after a
    // moment for close frames, whatever is left is cut so stopping can't hang.
    const t = setTimeout(() => {
      for (const sock of this.sockets) sock.destroy()
    }, 1500)
    await closed
    clearTimeout(t)
    this.sockets.clear()
  }

  /** Phones are switched off while the server stays up (this PC is a node): their sessions and calls end. */
  closePhones(code: number, reason: string): void {
    this.sessions.clear()
    for (const c of this.clients) c.ws.close(code, reason)
    this.closeVoices()
  }

  private closeVoices(deviceId?: string): void {
    for (const v of this.voices) if (!deviceId || v.deviceId === deviceId) v.ws.close(4003, 'Voice chat ended on the PC')
  }

  // ─── Pairing ───────────────────────────────────────────────────────────────

  startPairing(qrSvg: (text: string) => Promise<string>): Promise<PairingInfo> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const secret = randomBytes(18).toString('base64url')
    const expiresAt = Date.now() + 10 * 60_000
    this.pairing = { code, secret, expiresAt, failures: 0 }
    const r = rendezvous()
    // The QR also carries the direct Wi-Fi network, so a phone can pair where there's no other network at all.
    const w = this.hooks.direct()
    const payload = { v: 2, id: pcId(), n: pcName(), e: this.endpoints(), s: secret, r: [r.topic, r.key], ...(w ? { w: [w.ssid, w.pass] } : {}) }
    const url = `stitch://pair?d=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
    return qrSvg(url).then((svg) => ({ code, expiresAt, url, qrSvg: svg }))
  }

  /** A pairing for a Rabbit R1: its creation's URL carries the secret (rabbitOS opens the page right after the scan). */
  async startR1Pairing(base: string): Promise<{ url: string; expiresAt: number }> {
    await this.startPairing(async () => '')
    const p = this.pairing!
    return { url: `${base.replace(/\/+$/, '')}/r1/?pair=${encodeURIComponent(p.secret)}`, expiresAt: p.expiresAt }
  }

  cancelPairing(): void {
    this.pairing = null
  }

  /** Revoke a device and drop its live connection. */
  revoke(id: string): void {
    removeDevice(id)
    this.hooks.revoked?.(id)
    for (const [key, s] of this.sessions) if (s.deviceId === id) this.sessions.delete(key)
    for (const c of this.clients) if (c.device.id === id) c.ws.close(4003, 'Unpaired from the PC')
    this.closeVoices(id)
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  private cors(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-stitch-token, range')
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges')
    // Let the phone's WebView (http://localhost) reach this private-network address.
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.cors(res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const parts = url.pathname.split('/').filter(Boolean)
    const ip = clientIp(req)
    // Linked PCs and lending devices: an address locked out is refused whole (their own sign-ins count the tries).
    if ((url.pathname.startsWith('/api/node/') || url.pathname.startsWith('/api/worker/')) && this.limiter.blocked(ip)) return this.json(res, 429, { error: 'Too many attempts — wait a few minutes.' })
    try {
      if (url.pathname === '/api/hello') {
        return this.json(res, 200, { app: 'stitch', version: app.getVersion(), pcId: pcId(), pcName: pcName(), pairing: !!this.pairing && this.pairing.expiresAt > Date.now(), ...this.hooks.node()?.hello() })
      }
      if (url.pathname.startsWith('/api/node/')) {
        const node = this.hooks.node()
        if (node && (await node.http(req, res, { ip: clientIp(req), limiter: this.limiter }))) return
        return notFound(res)
      }
      if (url.pathname.startsWith('/api/worker/')) {
        const worker = this.hooks.worker()
        if (worker && (await worker.http(req, res, { ip: clientIp(req), limiter: this.limiter }))) return
        return notFound(res)
      }
      // Everything below is for phones.
      if (!this.hooks.phonesAllowed()) return this.json(res, 403, { error: 'Phones are switched off on this PC (Settings → Phone).' })
      if (url.pathname === '/api/pair' && req.method === 'POST') return await this.onPair(req, res)
      // Stitch for the Rabbit R1: its page (it pairs itself with the secret its creation URL carries).
      if (url.pathname === '/r1') {
        res.writeHead(301, { Location: `/r1/${url.search}` })
        res.end()
        return
      }
      if (parts[0] === 'r1') return await serveR1(req, res, parts.slice(1))

      if (parts[0] === 'api' && (parts[1] === 'f' || parts[1] === 't' || parts[1] === 'wp')) {
        const device = deviceForMediaKey(parts[2])
        if (!device) {
          if (this.guessed(ip, res, 'a media key')) return
          return notFound(res, 401, 'Not paired')
        }
        if (parts[1] === 'wp') return sendWallpaperFile(req, res, decodeURIComponent(parts[3] ?? ''), parts.slice(4).map(decodeURIComponent).join('/'))
        const rest = parts[1] === 't' ? parts.slice(4) : parts.slice(3)
        const path = filePath(rest)
        if (!path || !mayServe(path)) return notFound(res, 403, 'Forbidden')
        if (parts[1] === 't') {
          const size = Math.min(1600, Math.max(64, Number(parts[3]) || 480))
          const thumb = await thumbnail(path, size)
          return sendFile(req, res, thumb ?? path, thumb ? { 'Cache-Control': 'private, max-age=86400' } : {})
        }
        return sendFile(req, res, path)
      }

      // Stitch's mind: the thoughts it shared since a time — the phone's background check (Android / iOS) asks here
      // when the app isn't running; a paired phone's token only.
      if (url.pathname === '/api/mind/thoughts' && req.method === 'GET') {
        const device = deviceForToken(req.headers['x-stitch-token'] as string | undefined)
        if (!device) {
          if (this.guessed(ip, res, 'a token')) return
          return this.json(res, 401, { error: 'Not paired' })
        }
        return this.json(res, 200, { thoughts: mindThoughtsSince(Number(url.searchParams.get('since')) || 0) })
      }

      // The same, held open (the phone's connection service, `StitchMindService.kt`): answers at once when there are
      // thoughts after `since`, else as soon as one is shared, else empty after `wait` seconds (≤ 280) — so a phone
      // hears a thought the moment it's sent without polling.
      if (url.pathname === '/api/mind/wait' && req.method === 'GET') {
        const device = deviceForToken(req.headers['x-stitch-token'] as string | undefined)
        if (!device) {
          if (this.guessed(ip, res, 'a token')) return
          return this.json(res, 401, { error: 'Not paired' })
        }
        const since = Number(url.searchParams.get('since')) || 0
        const ready = mindThoughtsSince(since)
        if (ready.length) return this.json(res, 200, { thoughts: ready })
        const wait = Math.min(280, Math.max(5, Number(url.searchParams.get('wait')) || 240)) * 1000
        req.socket.setTimeout(0)
        // Headers now, so the phone knows it's connected while it waits; the body when there's something to say.
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.flushHeaders()
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer)
            off()
            res.off('close', done)
            resolve()
          }
          const off = onMindThought(() => done())
          const timer = setTimeout(done, wait)
          res.on('close', done)
        })
        if (res.destroyed || res.writableEnded) return
        res.end(JSON.stringify({ thoughts: mindThoughtsSince(since) }))
        return
      }

      if (url.pathname === '/api/upload' && req.method === 'POST') {
        const device = deviceForToken(req.headers['x-stitch-token'] as string | undefined)
        if (!device) {
          if (this.guessed(ip, res, 'a token')) return
          return this.json(res, 401, { error: 'Not paired' })
        }
        const path = await receiveUpload(req, url.searchParams.get('name') ?? 'upload')
        return this.json(res, 200, { path })
      }
      notFound(res)
    } catch (err) {
      console.error('[remote] http error', err)
      if (!res.headersSent) this.json(res, 500, { error: err instanceof Error ? err.message : String(err) })
      else res.end()
    }
  }

  /** A try without valid credentials from `ip`: counted, and said once in the log when it locks that address out. */
  private guess(ip: string, what: string): void {
    if (this.limiter.fail(ip)) log('warn', 'remote', `${ip} sent 20 wrong tries in 10 minutes (last: ${what}) — its guesses are refused for 10 minutes; paired phones still get in`)
  }

  private refusedAt = new Map<string, number>()

  /** A phone signed in with a token this PC doesn't know: said in the log, at most every 10 minutes per address. */
  private refusedNote(ip: string): void {
    const now = Date.now()
    if (now - (this.refusedAt.get(ip) ?? 0) < 600_000) return
    if (this.refusedAt.size > 500) this.refusedAt.clear()
    this.refusedAt.set(ip, now)
    log('warn', 'remote', `turned away a phone at ${ip}: its token isn't one this PC knows (unpaired here, or paired again since) — it has to pair again`)
  }

  /** The same for an HTTP request: answers 429 (true) while that address's guesses are refused. */
  private guessed(ip: string, res: ServerResponse, what: string): boolean {
    if (this.limiter.blocked(ip)) {
      this.json(res, 429, { error: 'Too many attempts — wait a few minutes.' })
      return true
    }
    this.guess(ip, what)
    return false
  }

  private async onPair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = clientIp(req)
    if (this.limiter.blocked(ip)) return this.json(res, 429, { error: 'Too many attempts — wait a few minutes.' })
    const body = await readJson(req)
    const p = this.pairing
    if (!p || p.expiresAt < Date.now()) return this.json(res, 403, { error: 'Pairing is closed. On the PC open Settings → Phone and press "Pair a phone".' })
    const ok = (typeof body.secret === 'string' && body.secret === p.secret) || (typeof body.code === 'string' && body.code.replace(/\D/g, '') === p.code)
    if (!ok) {
      this.guess(ip, 'a pairing code')
      p.failures++
      if (p.failures >= 5) this.pairing = null
      return this.json(res, 403, { error: p.failures >= 5 ? 'Too many wrong codes — start pairing again on the PC.' : 'That code is not right.' })
    }
    this.pairing = null
    const { device, token } = addDevice({
      name: String(body.deviceName ?? 'Phone'),
      platform: String(body.platform ?? 'android'),
      appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
      address: ip
    })
    log('info', 'remote', `paired ${device.name} (${device.platform}${device.appVersion ? ` app ${device.appVersion}` : ''}) over ${routeWords(req, ip)}, ${ip}`)
    this.hooks.paired(device)
    this.hooks.changed()
    this.json(res, 200, { token, deviceId: device.id, mediaKey: device.mediaKey, pcId: pcId(), pcName: pcName(), endpoints: this.endpoints(), rendezvous: rendezvous(), port: this.port, direct: this.hooks.direct() })
  }

  // ─── WebSocket RPC ─────────────────────────────────────────────────────────

  private onSocket(ws: WebSocket, req: IncomingMessage): void {
    let client: Client | null = null
    const address = clientIp(req)
    let since = 0
    // No lockout here: a phone with its own token always gets in, and one without is told so (it stops trying).
    const authTimer = setTimeout(() => {
      if (!client) ws.close(4001, 'Auth timeout')
    }, 8000)

    ws.on('message', (data) => {
      let msg: { t: string; id?: number; rid?: string; ch?: string; a?: unknown[]; token?: string; device?: { name?: string; appVersion?: string }; session?: { id?: string; lastSeq?: number }; wants?: unknown }
      const text = data.toString()
      try {
        msg = decode(text)
      } catch {
        return
      }
      if (!client) {
        if (msg.t !== 'auth') return ws.close(4001, 'Auth first')
        if (!this.hooks.phonesAllowed()) return ws.close(4003, 'Phones are switched off on this PC')
        const device = deviceForToken(msg.token)
        if (!device) {
          if (!this.limiter.blocked(address)) this.guess(address, 'a token')
          this.refusedNote(address)
          ws.send(encode({ t: 'denied', reason: 'This phone is not paired with the PC (or was unpaired).' }))
          return ws.close(4003, 'Not paired')
        }
        clearTimeout(authTimer)
        client = { ws, device, alive: true, ...(Array.isArray(msg.wants) ? { wants: new Set(msg.wants.filter((w): w is string => typeof w === 'string').slice(0, 40)) } : {}) }
        this.clients.add(client)
        touchDevice(device.id, { lastAddress: address, appVersion: msg.device?.appVersion })
        // The phone's session (`sessions.ts`): picked up where it left off when nothing it missed was dropped.
        const { session, resumed, missed } = this.attach(client, msg.session)
        ws.send(encode({ t: 'ready', deviceId: device.id, mediaKey: device.mediaKey, pc: { id: pcId(), name: pcName(), version: app.getVersion() }, endpoints: this.endpoints(), rendezvous: rendezvous(), port: this.port, direct: this.hooks.direct(), caps: WIRE_CAPS, epoch: EPOCH, session: session?.id, resumed, seq: session?.seq ?? 0 }))
        for (const text of missed) ws.send(text)
        since = Date.now()
        log('info', 'remote', `${device.name} connected over ${routeWords(req, address)}, ${address}${resumed ? ` — picked up its session (${missed.length} missed event${missed.length === 1 ? '' : 's'})` : ''}`)
        this.hooks.changed()
        return
      }
      if (msg.t === 'ping') return ws.send('{"t":"pong"}')
      // Arguments keep their undefined values (`codec.ts restoreUndefined`), as from the PC's own window.
      if (msg.t === 'call' && typeof msg.id === 'number' && typeof msg.ch === 'string') {
        const args = Array.isArray(msg.a) ? (hasUndefinedMarks(text) ? restoreUndefined(msg.a) : msg.a) : []
        const rid = typeof msg.rid === 'string' && msg.rid.length <= 80 ? msg.rid : undefined
        const session = client.session
        // A call the phone sends again after a reconnect: answered from its record, or joined while it still runs.
        if (rid && session && !session.claim(rid, client, msg.id, (c, id, body) => this.reply(c, id, body))) return
        void this.onCall(client, msg.id, msg.ch, args, rid)
      }
    })
    ws.on('pong', () => {
      if (client) client.alive = true
    })
    ws.on('close', (code, reason) => {
      clearTimeout(authTimer)
      if (client) {
        const why = reason?.length ? reason.toString().slice(0, 80) : code === 1006 ? 'the connection dropped' : code === 1000 || code === 1005 ? 'closed by the phone' : `code ${code}`
        log('info', 'remote', `${client.device.name} disconnected after ${Math.round((Date.now() - since) / 1000)} s (${why})`)
        this.clients.delete(client)
        // The session waits for its phone (events keep being kept for it) — RESUME_MS.
        const s = client.session
        if (s && s.client === client) {
          s.client = null
          s.goneAt = Date.now()
        }
        touchDevice(client.device.id, {})
        this.hooks.changed()
      }
    })
    ws.on('error', () => ws.terminate())
  }

  /** The session a signing-in phone names: resumed when it covers what the phone missed, else started over. */
  private attach(client: Client, want: { id?: string; lastSeq?: number } | undefined): { session?: Session<Client>; resumed: boolean; missed: string[] } {
    const id = typeof want?.id === 'string' && /^[\w-]{6,64}$/.test(want.id) ? want.id : null
    if (!id) return { resumed: false, missed: [] }
    const key = `${client.device.id}:${id}`
    let session = this.sessions.get(key)
    const last = Number(want?.lastSeq) || 0
    let resumed = false
    let missed: string[] = []
    if (session && last > 0 && session.covers(last)) {
      resumed = true
      missed = session.missed(last)
    } else if (session) session.restart()
    else this.sessions.set(key, (session = new Session<Client>(id, client.device.id)))
    // The same session signing in again while its old socket still looks open (half-open): the new one wins.
    const old = session.client
    if (old && old !== client) {
      old.session = undefined
      old.ws.close(4000, 'Replaced by a newer connection')
    }
    session.client = client
    session.goneAt = 0
    client.session = session
    return { session, resumed, missed }
  }

  /** A call's answer to one socket (`body` = encode({ ok, v | e }) without the id). */
  private reply(client: Client, id: number, body: string): void {
    if (client.ws.readyState === client.ws.OPEN) client.ws.send(`{"t":"res","id":${id},${body.slice(1)}`)
  }

  /**
   * Voice chat for phones: the voice chat server (realtime.py) listens on this PC's loopback only. After the same
   * token check as /api/ws, every frame is passed through unchanged to the server the last `voice:chatStart` started.
   */
  private onVoiceSocket(ws: WebSocket, req: IncomingMessage): void {
    const address = clientIp(req)
    let up: WebSocket | null = null
    const early: { data: RawData; binary: boolean }[] = []
    const authTimer = setTimeout(() => {
      if (!up) ws.close(4001, 'Auth timeout')
    }, 8000)
    const fail = (message: string, code = 4000): void => {
      try {
        ws.send(JSON.stringify({ type: 'error', message }))
      } catch {
        /* closing */
      }
      ws.close(code, message.slice(0, 120))
    }
    let entry: { ws: WebSocket; deviceId: string } | undefined
    ws.on('message', (data: RawData, binary: boolean) => {
      if (up) {
        if (!this.hooks.phonesAllowed()) return ws.close(4003, 'Phones are switched off on this PC')
        if (up.readyState === up.OPEN) up.send(data, { binary })
        else early.push({ data, binary })
        return
      }
      let msg: { t?: string; token?: string }
      try {
        msg = JSON.parse(data.toString()) as { t?: string; token?: string }
      } catch {
        return fail('Sign in first', 4001)
      }
      if (msg.t !== 'auth') return fail('Sign in first', 4001)
      if (!this.hooks.phonesAllowed()) return fail('Phones are switched off on this PC', 4003)
      const device = deviceForToken(msg.token)
      if (!device) {
        if (!this.limiter.blocked(address)) this.guess(address, 'a token')
        return fail('This phone is not paired with the PC (or was unpaired).', 4003)
      }
      clearTimeout(authTimer)
      // Tracked so unpairing the phone or switching phones off ends the call.
      entry = { ws, deviceId: device.id }
      this.voices.add(entry)
      const target = realtimeUpstream()
      if (!target) return fail('Voice chat isn’t running on the PC — start it again.')
      const peer = new WebSocketClient(`ws://127.0.0.1:${target.port}/?token=${encodeURIComponent(target.token)}`, { perMessageDeflate: false })
      up = peer
      peer.on('open', () => {
        for (const m of early.splice(0)) peer.send(m.data, { binary: m.binary })
      })
      peer.on('message', (d: RawData, isBinary: boolean) => {
        if (ws.readyState === ws.OPEN) ws.send(d, { binary: isBinary })
      })
      peer.on('close', () => ws.close(1000, 'Voice chat ended'))
      peer.on('error', () => fail('The voice engine on the PC stopped'))
    })
    ws.on('close', () => {
      clearTimeout(authTimer)
      if (entry) this.voices.delete(entry)
      up?.close()
    })
    ws.on('error', () => ws.terminate())
  }

  private async onCall(client: Client, id: number, ch: string, raw: unknown[], rid?: string): Promise<void> {
    // Phones were switched off after this one connected (the server stays up for a node).
    if (!this.hooks.phonesAllowed()) {
      client.ws.close(4003, 'Phones are switched off on this PC')
      return
    }
    let answer: { ok: boolean; v?: unknown; e?: string }
    // JSON can't carry `undefined`: an argument the phone left out arrives as null, and a handler's default
    // (`meta = {}`) wouldn't apply — `assets:import(paths, null)` failed with "Cannot read properties of null
    // (reading 'name')". Top-level nulls from a phone mean "not given". (Undefined values inside arguments come
    // marked and are restored before this — `codec.ts restoreUndefined`.)
    const args = (Array.isArray(raw) ? raw : []).map((a) => (a === null ? undefined : a))
    try {
      if (ch === 'llm:stream' && typeof args[1] === 'string') this.streams.set(args[1], client.device.id)
      if (ch === 'remote:forgetMe') {
        this.revoke(client.device.id)
        this.hooks.changed()
        answer = { ok: true, v: null }
      } else {
        if (BLOCKED.has(ch) && !phonePathOk(ch, args)) throw new Error(`${ch} is only available on the PC`)
        // Lending this phone (services/pool): who's asking is its pairing, never what it says.
        if (ch === 'pool:phoneJoin') args[1] = { deviceId: client.device.id, name: client.device.name }
        // A Rabbit R1's own conversation and tools (`r1.ts`): the same, from its pairing.
        if (ch === 'r1:say' || ch === 'r1:chat') args[1] = { deviceId: client.device.id, name: client.device.name }
        if (ch === 'r1:tool') args[2] = { deviceId: client.device.id, name: client.device.name }
        // A skill's web access is what the user granted it on the PC, never what the phone says it was.
        if (ch === 'skills:fetch' && args[0] && typeof args[0] === 'object') {
          const req = args[0] as SkillFetchRequest
          const skill = typeof req.skill === 'string' && req.skill ? db('skills').get(req.skill) : null
          args[0] = { ...req, allow: skill ? fetchPatterns(skill.grants ?? []) : [] }
        }
        // Phone-remote settings change only through the remote:* channels (which apply them).
        if (ch === 'settings:update' && args[0] && typeof args[0] === 'object') {
          const patch = args[0] as { remote?: { background?: boolean } }
          if (patch.remote) patch.remote = patch.remote.background === undefined ? undefined : { background: patch.remote.background }
        }
        answer = { ok: true, v: (await invokeHandler(ch, args)) ?? null }
      }
    } catch (err) {
      if (ch === 'llm:stream') this.streams.delete(String(args[1]))
      answer = { ok: false, e: err instanceof Error ? err.message : String(err) }
    }
    const body = encode(answer)
    // A call with a request id answers everyone waiting on it (the socket that asked may have been replaced meanwhile)
    // and keeps its answer for a re-send.
    const session = client.session
    if (rid && session) session.finish(rid, body, (c, i, b) => this.reply(c, i, b))
    else this.reply(client, id, body)
  }

  private broadcast(event: EventChannel, payload: unknown): void {
    if (!this.clients.size) return
    if (event === 'llm:event') {
      const ev = payload as { requestId?: string; type?: string }
      const owner = ev.requestId ? this.streams.get(ev.requestId) : undefined
      if (ev.type === 'done' || ev.type === 'error') this.streams.delete(ev.requestId ?? '')
      if (owner) this.send(event, payload, owner)
      return
    }
    // Live previews stream many frames a second; phones get the latest ~6/s per job.
    if (event === 'gen:job') {
      const job = payload as { id: string; status: string }
      if (job.status === 'running') {
        const key = `job:${job.id}`
        const pending = this.throttled.get(key)
        if (pending) {
          pending.payload = payload
          return
        }
        this.send(event, payload)
        this.throttled.set(key, {
          event,
          payload: null,
          timer: setTimeout(() => {
            const t = this.throttled.get(key)
            this.throttled.delete(key)
            if (t?.payload) this.send(t.event, t.payload)
          }, 160)
        })
        return
      }
      const key = `job:${job.id}`
      const pending = this.throttled.get(key)
      if (pending) {
        clearTimeout(pending.timer)
        this.throttled.delete(key)
      }
    }
    this.send(event, payload)
  }

  /**
   * To every phone, or only `deviceId`'s. A phone with a session gets each event numbered and kept for a resume —
   * also while its socket is down (RESUME_MS), so a dropped connection loses nothing; older phones as before.
   */
  private send(event: EventChannel, payload: unknown, deviceId?: string): void {
    if (!this.clients.size && !this.sessions.size) return
    let body: string | undefined
    let text: string | undefined
    for (const s of this.sessions.values()) {
      if (deviceId && s.deviceId !== deviceId) continue
      body ??= encode({ ev: event, p: payload })
      const out = s.push(body)
      const ws = s.client?.ws
      if (ws && ws.readyState === ws.OPEN) ws.send(out)
    }
    for (const c of this.clients) {
      if (c.session || c.ws.readyState !== c.ws.OPEN || (deviceId && c.device.id !== deviceId) || (c.wants && !c.wants.has(event))) continue
      text ??= encode({ t: 'ev', ev: event, p: payload })
      c.ws.send(text)
    }
  }
}

/** `/api/f/<key>/C:/Users/…` → an absolute path (drive letters and UNC shares included). */
function filePath(parts: string[]): string | null {
  if (!parts.length) return null
  const joined = parts.map(decodeURIComponent).join('/')
  if (/^[a-zA-Z]:/.test(joined)) return joined
  if (process.platform !== 'win32') return '/' + joined
  return null
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 64 * 1024) throw new Error('Body too large')
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}
