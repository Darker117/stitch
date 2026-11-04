// Devices lending their hardware to this PC (@shared/pool): a Raspberry Pi, a Linux box, a Mac, Termux on a phone or
// tablet, a Windows PC without Stitch — each runs the Stitch Worker (resources/worker/stitch_worker.py, Python's standard
// library only). It pairs with a 6-digit code (10 minutes, 5 tries) and keeps a token of its own; only the token's
// hash is kept here (`<userData>/data/pool.json`). Everything goes through the phone-remote server under /api/worker/,
// LAN / Tailscale only (never through a public tunnel), failed attempts counted by its limiter:
//   GET  /api/worker/stitch_worker.py | install.sh | install.ps1        the worker and its one-line installers
//   POST /api/worker/pair  { code, info }                                → { id, token, pcId, pcName }
//   GET  /api/worker/link  (Bearer, Upgrade: stitch-worker)              JSON lines: hello / info / svc / res / pipe-failed
//                                                                         ⇄ req / config / open / ping
//   GET  /api/worker/pipe?id=  (Bearer, Upgrade: stitch-pipe)            a connection the worker opened back to this PC
//   GET  /api/worker/build/<tag>/<name>  (Bearer)                         this PC's copy of the llama.cpp build it needs
//                                                                         (services/llama/mirror.ts) — so it joins with no internet
// The config it gets lists every address of this PC (it finds a changed one by broadcast, like phones — remote/beacon.ts)
// and this PC's own Wi-Fi network (remote/direct.ts), which it remembers to join when there's no router.
// Nothing on the device listens on the network: its rpc-server / llama-server bind its loopback. When llama.cpp here
// connects to the local port that stands for one of them, this PC asks the worker (`open`) to connect back and splices
// the two (`BackTunnel`). What a device lends: memory for this PC's text model (llama.cpp RPC at this PC's exact build —
// `poolHosts` feeds the text engine's devices, slow CPU devices last) and whole jobs on its own models (a connector
// `pool-<id>` over its llama-server's router).
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { app } from 'electron'
import { DEFAULT_POLICY, poolAssets, poolAvailable, poolKind, poolRam, type OfflineReadiness, type PoolDevice, type PoolInfo, type PoolPairing, type PoolPolicy, type PoolService } from '@shared/pool'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { emit, handle } from '../../ipc'
import { db } from '../../store'
import { lanRequest } from '../../cluster/node'
import { pipeBoth } from '../../cluster/tunnel'
import { hashToken, pcId } from '../../remote/devices'
import { localHosts, pcName, type Limiter, type NodeEndpoints } from '../../remote/server'
import { applyRemote, directForLinked, localUrls, remotePort, setWorkerEndpoints } from '../../remote'
import { installedLlama, listLlamaBuilds, llamaReleaseFiles, savedRelease } from '../llama/install'
import { addMirrorAudience, addMirrorProvider, mirrorFile, mirrorHas, mirrorStream, scheduleMirror, setFixedBuildTags, type MirrorNeed } from '../llama/mirror'

const PAIR_MS = 10 * 60_000
const PIPE_WAIT = 20_000
/** A device silent this long is offline (it reports every 10 s; this PC pings every 15 s). */
const SILENT_MS = 40_000

// ─── Store ───────────────────────────────────────────────────────────────────

interface StoredDevice {
  id: string
  name: string
  /** A paired phone lending through the Stitch app (its remote device id): it joins with `pool:phoneJoin`, no code. */
  phone?: string
  tokenHash: string
  pairedAt: number
  lastSeen?: number
  address?: string
  policy: PoolPolicy
  info?: PoolInfo
}

let stored: { devices: StoredDevice[] } | null = null
const file = (): string => join(app.getPath('userData'), 'data', 'pool.json')

function load(): { devices: StoredDevice[] } {
  if (stored) return stored
  try {
    const v = JSON.parse(readFileSync(file(), 'utf8')) as { devices?: StoredDevice[] }
    stored = { devices: (v.devices ?? []).map((d) => ({ ...d, policy: { ...DEFAULT_POLICY, ...d.policy } })) }
  } catch {
    stored = { devices: [] }
  }
  return stored
}

let saveTimer: NodeJS.Timeout | null = null
function save(now = false): void {
  const write = (): void => {
    saveTimer = null
    try {
      mkdirSync(join(app.getPath('userData'), 'data'), { recursive: true })
      writeFileSync(`${file()}.tmp`, JSON.stringify(load(), null, 2))
      renameSync(`${file()}.tmp`, file())
    } catch (err) {
      console.warn('[pool] could not save devices:', err)
    }
  }
  if (now) {
    if (saveTimer) clearTimeout(saveTimer)
    return write()
  }
  saveTimer ??= setTimeout(write, 2000)
}

const record = (id: string): StoredDevice | undefined => load().devices.find((d) => d.id === id)

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

function deviceForToken(token: string | undefined): StoredDevice | undefined {
  if (!token || token.length < 20) return undefined
  const h = hashToken(token)
  return load().devices.find((d) => sameHash(d.tokenHash, h))
}

// ─── Links ───────────────────────────────────────────────────────────────────

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

/** One device's control connection (JSON lines over an upgraded socket). */
class WorkerConn {
  services: { rpc?: PoolService; llm?: PoolService } = {}
  lastHeard = Date.now()
  private buf = ''
  private calls = new Map<number, Pending>()
  private seq = 0
  private closed = false

  constructor(
    readonly id: string,
    private readonly sock: Duplex,
    readonly ip: string
  ) {
    sock.on('data', (d: Buffer) => this.onData(d))
    sock.on('error', () => this.close())
    sock.on('close', () => this.close())
  }

  send(msg: Record<string, unknown>): void {
    if (!this.closed) this.sock.write(`${JSON.stringify(msg)}\n`)
  }

  request(op: string, args: Record<string, unknown>, timeout = 30_000): Promise<unknown> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id)
        reject(new Error(`${record(this.id)?.name ?? 'The device'} didn’t answer in time`))
      }, timeout)
      this.calls.set(id, { resolve, reject, timer })
      this.send({ t: 'req', id, op, args })
    })
  }

  onData(d: Buffer | string): void {
    this.lastHeard = Date.now()
    this.buf += d.toString()
    if (this.buf.length > 8 * 2 ** 20) return this.close()
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      try {
        this.onMessage(JSON.parse(line) as Record<string, unknown>)
      } catch {
        /* a line that isn't JSON */
      }
    }
  }

  private onMessage(m: Record<string, unknown>): void {
    const rec = record(this.id)
    if (!rec) return this.close()
    if (m.t === 'hello' || m.t === 'info') {
      const info = cleanInfo(m.info)
      if (info) {
        // Saved only when something lasting changed (not its free memory, battery or temperature), else now and then.
        const lasting = stableSig(info) !== (rec.info ? stableSig(rec.info) : '')
        rec.info = info
        const stale = Date.now() - (rec.lastSeen ?? 0) > 5 * 60_000
        if (lasting || stale) {
          rec.lastSeen = Date.now()
          save()
        }
        if (lasting) scheduleMirror()
      }
      if (m.t === 'hello') {
        const s = m.services as WorkerConn['services'] | undefined
        if (s) this.services = s
        void pushConfig(this)
      }
      changed()
    } else if (m.t === 'svc') {
      const kind = m.kind === 'llm' ? 'llm' : 'rpc'
      this.services[kind] = m.svc as PoolService
      changed()
    } else if (m.t === 'res') {
      const c = this.calls.get(Number(m.id))
      if (!c) return
      this.calls.delete(Number(m.id))
      clearTimeout(c.timer)
      if (typeof m.error === 'string') c.reject(new Error(m.error))
      else c.resolve(m.data)
    } else if (m.t === 'pipe-failed') {
      const p = pipes.get(String(m.pipe))
      if (p && p.device === this.id) {
        pipes.delete(String(m.pipe))
        clearTimeout(p.timer)
        console.warn(`[pool] ${rec.name}: ${typeof m.error === 'string' ? m.error : 'couldn’t open its end'}`)
        p.sock.destroy()
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.sock.destroy()
    for (const c of this.calls.values()) {
      clearTimeout(c.timer)
      c.reject(new Error(`${record(this.id)?.name ?? 'The device'} went offline`))
    }
    this.calls.clear()
    if (conns.get(this.id) === this) {
      conns.delete(this.id)
      for (const t of tunnels.values()) if (t.device === this.id) t.reset()
      const rec = record(this.id)
      if (rec) {
        rec.lastSeen = Date.now()
        save()
      }
      changed()
    }
  }
}

const conns = new Map<string, WorkerConn>()

/** Only what a device may report about itself, within bounds (it's another machine's word). */
function cleanInfo(v: unknown): PoolInfo | undefined {
  if (!v || typeof v !== 'object') return undefined
  const i = v as Record<string, unknown>
  const str = (x: unknown, n = 120): string => (typeof x === 'string' ? x.slice(0, n) : '')
  const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0)
  const plat = ['linux', 'darwin', 'win32', 'android', 'ios'].includes(i.platform as string) ? (i.platform as PoolInfo['platform']) : 'linux'
  const cpu = (i.cpu ?? {}) as Record<string, unknown>
  const ram = (i.ram ?? {}) as Record<string, unknown>
  const out: PoolInfo = {
    name: str(i.name, 60) || 'Device',
    platform: plat,
    arch: str(i.arch, 20),
    cpu: { name: str(cpu.name), cores: Math.max(1, Math.min(512, Math.round(num(cpu.cores)) || 1)) },
    ram: { total: num(ram.total), free: Math.min(num(ram.free), num(ram.total) || Infinity) },
    worker: str(i.worker, 20)
  }
  if (typeof i.model === 'string') out.model = str(i.model)
  if (Array.isArray(i.gpus))
    out.gpus = i.gpus.slice(0, 8).map((g: Record<string, unknown>) => ({
      name: str(g.name),
      memTotal: num(g.memTotal),
      memFree: Math.min(num(g.memFree), num(g.memTotal)),
      backend: (['cuda', 'vulkan', 'metal', 'rocm'].includes(g.backend as string) ? g.backend : 'vulkan') as 'cuda' | 'vulkan' | 'metal' | 'rocm',
      ...(typeof g.driver === 'number' ? { driver: g.driver } : {})
    }))
  const b = i.battery as Record<string, unknown> | undefined
  if (b && typeof b.level === 'number') out.battery = { level: Math.max(0, Math.min(1, b.level)), charging: !!b.charging }
  if (typeof i.tempC === 'number' && i.tempC > 0 && i.tempC < 150) out.tempC = i.tempC
  if (Array.isArray(i.models)) {
    out.models = i.models
      .slice(0, 200)
      .map((m: Record<string, unknown>) => ({ name: str(m.name, 200), size: num(m.size), ...(m.folder === true ? { folder: true } : {}), ...(m.vision === true ? { vision: true } : {}) }))
      .filter((m) => m.name && (m.folder || m.name.toLowerCase().endsWith('.gguf')) && !/[\\/]/.test(m.name))
  }
  if (Array.isArray(i.builds)) out.builds = i.builds.slice(0, 20).map((x) => str(x, 40))
  if (i.ownBuild) out.ownBuild = true
  if (typeof i.fixedBuild === 'string' && /^b\d{1,8}$/.test(i.fixedBuild)) out.fixedBuild = i.fixedBuild
  if (typeof i.thermal === 'string') out.thermal = str(i.thermal, 20)
  if (typeof i.wifi === 'string') out.wifi = str(i.wifi, 140)
  return out
}

/** What a report says that's worth keeping on disk. */
function stableSig(i: PoolInfo): string {
  return JSON.stringify([i.name, i.platform, i.arch, i.model, i.cpu, i.ram.total, i.gpus?.map((g) => [g.name, g.memTotal]), i.models, i.builds, i.ownBuild, i.fixedBuild, !!i.battery])
}

// ─── The build a device runs (this PC's exact llama.cpp, for its platform) ───

interface Build {
  tag: string
  /** `pc` = this PC has it (GET /api/worker/build/<tag>/<name>): the device fetches it here first. */
  files: { name: string; url: string; sha256?: string; size: number; pc?: boolean }[]
}

async function buildFor(rec: StoredDevice, tag: string): Promise<Build> {
  const info = rec.info
  if (!info) throw new Error(`${rec.name} hasn’t said what it is yet`)
  if (info.fixedBuild && info.fixedBuild !== tag) throw new Error(`${rec.name} lends with llama.cpp ${info.fixedBuild}, and this load uses ${tag}`)
  if (info.ownBuild || info.builds?.includes(tag)) return { tag, files: [] }
  const all = await llamaReleaseFiles(tag)
  const names = poolAssets(tag, info, all.map((f) => f.name))
  if (!names) throw new Error(`llama.cpp has no build for ${rec.name} (${info.platform} ${info.arch})`)
  return { tag, files: names.map((n) => ({ ...all.find((f) => f.name === n)!, ...(mirrorFile(tag, n) ? { pc: true } : {}) })) }
}

/** The files a device needs for `tag`, or null when that's not known (no release list here yet). */
async function needsOf(rec: StoredDevice, tag: string): Promise<string[] | null> {
  const info = rec.info
  if (!info || info.ownBuild || info.fixedBuild || info.builds?.includes(tag)) return []
  const all = await llamaReleaseFiles(tag).catch(() => null)
  return all ? (poolAssets(tag, info, all.map((f) => f.name)) ?? []) : null
}

/** What reaches every device in its config besides the build: this PC's addresses, its own Wi-Fi, and the worker
 *  version this Stitch ships (an installed older one updates itself from here — no internet needed). */
function linkConfig(): { urls: string[]; wifi: { ssid: string; pass: string } | null; worker?: { version: string; sha256: string } } {
  return { urls: localUrls(), wifi: directForLinked() ?? null, worker: shippedWorker() }
}

let shipped: { version: string; sha256: string } | undefined | null = null
function shippedWorker(): { version: string; sha256: string } | undefined {
  if (shipped === null) {
    const p = workerFile('stitch_worker.py')
    const text = p ? readFileSync(p) : undefined
    const version = text && /^VERSION = '([\d.]+)'/m.exec(text.toString('utf8'))?.[1]
    shipped = text && version ? { version, sha256: createHash('sha256').update(text).digest('hex') } : undefined
  }
  return shipped
}
let lastLinkSig = ''

/** The build and limits a device works under, sent when it links and when they change. */
async function pushConfig(conn: WorkerConn): Promise<void> {
  const rec = record(conn.id)
  if (!rec) return
  const tag = installedLlama()?.tag
  let build: Build | undefined
  if (tag)
    build = await buildFor(rec, tag).catch((err: Error) => {
      console.warn(`[pool] ${rec.name}: ${err.message}`)
      return undefined
    })
  conn.send({ t: 'config', build, policy: rec.policy, ...linkConfig() })
}

// ─── Pipes back from a device ────────────────────────────────────────────────

const pipes = new Map<string, { device: string; sock: Socket; timer: NodeJS.Timeout }>()

/** A local port standing for one service on a device: each connection becomes one the worker opens back to this PC. */
class BackTunnel {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  port = 0

  constructor(
    readonly device: string,
    readonly to: 'rpc' | 'llm'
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
    const conn = conns.get(this.device)
    if (!conn) return void sock.destroy()
    this.sockets.add(sock)
    sock.on('close', () => this.sockets.delete(sock))
    sock.on('error', () => sock.destroy())
    const id = randomBytes(12).toString('hex')
    const timer = setTimeout(() => {
      pipes.delete(id)
      sock.destroy()
    }, PIPE_WAIT)
    pipes.set(id, { device: this.device, sock, timer })
    sock.once('close', () => {
      const p = pipes.get(id)
      if (p?.sock === sock) {
        clearTimeout(p.timer)
        pipes.delete(id)
      }
    })
    conn.send({ t: 'open', pipe: id, to: this.to })
  }

  reset(): void {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
  }

  close(): void {
    this.reset()
    this.server?.close()
    this.server = null
  }
}

const tunnels = new Map<string, BackTunnel>()

function tunnelFor(device: string, to: 'rpc' | 'llm'): BackTunnel {
  const key = `${device}:${to}`
  let t = tunnels.get(key)
  if (!t) {
    t = new BackTunnel(device, to)
    tunnels.set(key, t)
  }
  return t
}

function closeTunnel(device: string, to: 'rpc' | 'llm'): void {
  const key = `${device}:${to}`
  tunnels.get(key)?.close()
  tunnels.delete(key)
}

// ─── Pairing ─────────────────────────────────────────────────────────────────

let pairing: { code: string; expiresAt: number; tries: number } | null = null

function pairingOpen(): boolean {
  if (pairing && pairing.expiresAt < Date.now()) pairing = null
  return !!pairing
}

/** How a device reaches this PC: the address it used, else this PC's first LAN address. */
function baseUrl(req?: IncomingMessage): string {
  const host = req?.headers.host
  // It goes into a shell script: only a plain host[:port].
  if (host && /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(host)) return `http://${host}`
  const h = localHosts()[0]?.address ?? '127.0.0.1'
  return `http://${h}:${remotePort()}`
}

function pairingView(): PoolPairing {
  const p = pairing!
  const urls = localHosts().map((h) => `http://${h.address}:${remotePort()}`)
  const url = urls[0] ?? `http://127.0.0.1:${remotePort()}`
  const sh = `curl -fsSL ${url}/api/worker/install.sh | sh -s -- ${p.code}`
  return {
    code: p.code,
    expiresAt: p.expiresAt,
    urls,
    commands: [
      { label: 'Raspberry Pi, Linux or Mac', command: sh },
      { label: 'Android phone or tablet (in Termux)', command: `pkg install -y python curl && ${sh}` },
      { label: 'Windows (PowerShell)', command: `& ([scriptblock]::Create((irm ${url}/api/worker/install.ps1))) ${p.code}` },
      { label: 'Already has the worker', command: `python3 ~/.stitch-worker/stitch_worker.py pair ${url} ${p.code}` }
    ]
  }
}

// ─── Views and changes ───────────────────────────────────────────────────────

function view(rec: StoredDevice): PoolDevice {
  const conn = conns.get(rec.id)
  const online = !!conn
  const a = poolAvailable({ online, info: rec.info, policy: rec.policy }, lendingNow.has(rec.id))
  const llm = tunnels.get(`${rec.id}:llm`)
  return {
    id: rec.id,
    name: rec.name,
    kind: rec.info ? poolKind(rec.info) : 'other',
    pairedAt: rec.pairedAt,
    lastSeen: online ? Date.now() : rec.lastSeen,
    online,
    info: rec.info,
    policy: rec.policy,
    rpc: conn?.services.rpc,
    llm: conn?.services.llm,
    available: a.ok,
    why: a.why,
    lending: lendingNow.has(rec.id),
    connectorId: llm ? `pool-${rec.id}` : undefined,
    address: conn?.ip ?? rec.address,
    offline: readiness(rec),
    update: updateFor(rec)
  }
}

const older = (a: string, b: string): boolean => {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  if (x.some(Number.isNaN) || y.some(Number.isNaN)) return false
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

/** Workers from 1.1.0 on update themselves from this PC; older ones need the install command once more. */
function updateFor(rec: StoredDevice): PoolDevice['update'] {
  const v = rec.info?.worker
  const sw = shippedWorker()
  if (rec.phone || !v || !sw || !older(v, sw.version) || !older(v, '1.1.0')) return undefined
  const url = localUrls()[0] ?? `http://127.0.0.1:${remotePort()}`
  return { from: v, to: sw.version, command: `curl -fsSL ${url}/api/worker/install.sh | sh -s -- update`, windows: `& ([scriptblock]::Create((irm ${url}/api/worker/install.ps1))) update` }
}

const readyCache = new Map<string, { at: number; v: OfflineReadiness | undefined }>()

/** Can it lend with no internet (its build is on it, or kept here for it)? Looked at no more than every 15 s. */
function readiness(rec: StoredDevice): OfflineReadiness | undefined {
  const tag = installedLlama()?.tag
  const info = rec.info
  if (!tag || !info) return undefined
  const key = `${rec.id}:${tag}:${info.builds?.join()}:${info.fixedBuild ?? ''}`
  const hit = readyCache.get(key)
  if (hit && Date.now() - hit.at < 15_000) return hit.v
  let v: OfflineReadiness | undefined
  if (info.ownBuild || info.builds?.includes(tag)) v = 'ready'
  else if (info.fixedBuild) v = listLlamaBuilds().some((b) => b.tag === info.fixedBuild) ? 'ready' : 'needs-internet'
  else {
    const r = savedRelease(tag)
    const names = r ? poolAssets(tag, info, r.assets.map((a) => a.name)) : null
    v = !r ? 'needs-internet' : names ? (mirrorHas(tag, names) ? 'ready' : 'needs-internet') : undefined
  }
  readyCache.set(key, { at: Date.now(), v })
  return v
}

export function poolDevices(): PoolDevice[] {
  return load().devices.map(view)
}

let emitTimer: NodeJS.Timeout | null = null
const listeners: (() => void)[] = []
let lastSig = ''

function changed(): void {
  syncConnectors()
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    emit('pool:devices', poolDevices())
    // The text engine hears only about changes that matter to it (online, available, room).
    const sig = load()
      .devices.map((d) => {
        const v = view(d)
        return `${d.id}:${v.online}:${v.available}:${d.policy.rpc}:${Math.round(poolRam(d) / 2 ** 28)}`
      })
      .join()
    if (sig !== lastSig) {
      lastSig = sig
      for (const fn of listeners) fn()
    }
  }, 400)
}

/** The text engine learns about devices coming, going or stepping back. */
export function onPoolChange(fn: () => void): void {
  listeners.push(fn)
}

// ─── Whole jobs: a connector over a device's own models ──────────────────────

/** llama-server's router names a models-dir file by its name without `.gguf`. */
const routerId = (file: string): string => file.replace(/\.gguf$/i, '')

function syncConnectors(): void {
  const col = db('connectors')
  for (const rec of load().devices) {
    const id = `pool-${rec.id}`
    const prev = col.get(id) as LlmConnector | undefined
    const models = rec.info?.models ?? []
    if (!rec.policy.jobs || !models.length) {
      if (prev) col.delete(id)
      closeTunnel(rec.id, 'llm')
      continue
    }
    const t = tunnelFor(rec.id, 'llm')
    if (!t.port) {
      void t.listen().then(() => changed())
      continue
    }
    const infos: LlmModelInfo[] = models.map((m) => ({ id: routerId(m.name), name: `${routerId(m.name)} (${rec.name})`, sizeBytes: m.size, ...(m.vision ? { vision: true } : {}) }))
    const next: LlmConnector = {
      id,
      name: rec.name,
      category: 'llm',
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${t.port}/v1`,
      hasKey: false,
      enabled: prev?.enabled ?? true,
      createdAt: prev?.createdAt ?? Date.now(),
      models: infos
    }
    if (JSON.stringify(prev) !== JSON.stringify(next)) col.put(next)
  }
  // Connectors of devices that are gone.
  for (const c of col.list() as LlmConnector[]) if (c.id.startsWith('pool-') && !record(c.id.slice(5))) col.delete(c.id)
}

// ─── For the text engine (llama/index.ts): devices as RPC hosts ──────────────

const lendingNow = new Set<string>()

export interface PoolHost {
  /** `pool:<device id>`. */
  id: string
  rec: { name: string }
  online: boolean
  /** No GPU: its layers run on its CPU over the network — last resort. */
  slow: boolean
  /** The only llama.cpp build it lends with (the phone app's): the text engine loads with that build when it's used. */
  fixedBuild?: string
  /** Why it can't lend now. */
  why?: string
  hw?: { at: number; gpus: { index: number; name: string; memTotal: number; memUsed: number; shared?: boolean }[] }
  call(op: 'rpc.start' | 'rpc.stop', args: { gpu?: number; tag?: string }, timeout?: number): Promise<unknown>
  service(kind: 'rpc', gpu: number): PoolService | undefined
  tunnel(kind: 'rpc', gpu: number): Promise<number>
  closeTunnel(kind: 'rpc', gpu: number): void
}

function host(rec: StoredDevice): PoolHost {
  const v = view(rec)
  const g = rec.info?.gpus?.[0]
  const total = g ? g.memTotal : (rec.info?.ram.total ?? 0)
  const room = poolRam(rec)
  return {
    id: `pool:${rec.id}`,
    rec: { name: rec.name },
    online: v.online && v.available,
    slow: !g,
    fixedBuild: rec.info?.fixedBuild,
    why: v.why,
    hw: rec.info ? { at: rec.lastSeen ?? Date.now(), gpus: [{ index: 0, name: g ? g.name : 'CPU + RAM', memTotal: total, memUsed: Math.max(0, total - room), shared: true }] } : undefined,
    async call(op, args, timeout) {
      const conn = conns.get(rec.id)
      if (!conn) throw new Error(`${rec.name} is offline`)
      if (op === 'rpc.stop') {
        lendingNow.delete(rec.id)
        changed()
        return conn.request('rpc.stop', {}, timeout ?? 15_000)
      }
      const a = poolAvailable({ online: true, info: rec.info, policy: rec.policy }, lendingNow.has(rec.id))
      if (!a.ok) throw new Error(`${rec.name}: ${a.why}`)
      const build = await buildFor(rec, args.tag ?? '')
      const res = await conn.request('rpc.start', { ...build }, timeout ?? 30 * 60_000)
      lendingNow.add(rec.id)
      changed()
      return res
    },
    service: () => conns.get(rec.id)?.services.rpc,
    tunnel: () => tunnelFor(rec.id, 'rpc').listen(),
    closeTunnel: () => {
      closeTunnel(rec.id, 'rpc')
      lendingNow.delete(rec.id)
      changed()
    }
  }
}

/** Devices that lend memory to the text engine. */
export function poolHosts(): PoolHost[] {
  return load()
    .devices.filter((d) => d.policy.rpc)
    .map(host)
}

export function poolHost(id: string): PoolHost | undefined {
  const rec = id.startsWith('pool:') ? record(id.slice(5)) : undefined
  return rec ? host(rec) : undefined
}

// ─── Endpoints (/api/worker/ on the remote server) ───────────────────────────

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage, max = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let n = 0
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => {
      n += c.length
      if (n > max) {
        reject(new Error('too large'))
        req.destroy()
      } else parts.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
    req.on('error', reject)
  })
}

function workerFile(name: string): string | undefined {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'worker')] : [join(app.getAppPath(), 'resources', 'worker'), join(__dirname, '../../resources/worker')]
  return dirs.map((d) => join(d, name)).find((p) => existsSync(p))
}

async function http(req: IncomingMessage, res: ServerResponse, ctx: { ip: string; limiter: Limiter }): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://x')
  if (!url.pathname.startsWith('/api/worker/')) return false
  if (!lanRequest(req, ctx.ip)) {
    json(res, 403, { error: 'Devices link over the local network or Tailscale only.' })
    return true
  }
  const name = url.pathname.slice('/api/worker/'.length)
  if (req.method === 'GET' && (name === 'stitch_worker.py' || name === 'install.sh' || name === 'install.ps1')) {
    const path = workerFile(name)
    if (!path) {
      json(res, 404, { error: 'The worker isn’t in this build of Stitch.' })
      return true
    }
    let text = readFileSync(path, 'utf8')
    if (name !== 'stitch_worker.py') text = text.replaceAll('__PC__', baseUrl(req)).replaceAll('__PCNAME__', pcName().replace(/[^\w .-]/g, ''))
    if (name === 'install.sh') text = text.replace(/\r\n/g, '\n')
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(text)
    return true
  }
  if (req.method === 'POST' && name === 'pair') {
    if (!pairingOpen()) {
      ctx.limiter.fail(ctx.ip)
      json(res, 403, { error: 'Stitch isn’t waiting for a device — open Settings → Computers → Devices → Add a device on the PC.' })
      return true
    }
    let body: { code?: string; info?: unknown }
    try {
      body = JSON.parse(await readBody(req)) as typeof body
    } catch {
      json(res, 400, { error: 'Bad request' })
      return true
    }
    const p = pairing!
    const code = String(body.code ?? '').replace(/\D/g, '')
    const ok = code.length === p.code.length && timingSafeEqual(Buffer.from(code), Buffer.from(p.code))
    if (!ok) {
      ctx.limiter.fail(ctx.ip)
      if (++p.tries >= 5) pairing = null
      json(res, 401, { error: pairing ? 'That code isn’t the one Stitch shows.' : 'Too many wrong codes — start again on the PC.' })
      changed()
      return true
    }
    pairing = null
    const info = cleanInfo(body.info)
    const token = randomBytes(32).toString('base64url')
    const rec: StoredDevice = {
      id: randomBytes(6).toString('hex'),
      name: info?.name || 'Device',
      tokenHash: hashToken(token),
      pairedAt: Date.now(),
      address: ctx.ip,
      policy: { ...DEFAULT_POLICY },
      info
    }
    load().devices.push(rec)
    save(true)
    console.warn(`[pool] paired ${rec.name} (${ctx.ip})`)
    json(res, 200, { id: rec.id, token, pcId: pcId(), pcName: pcName() })
    emit('pool:paired', view(rec))
    changed()
    void applyRemote()
    return true
  }
  const built = /^build\/(b\d{1,8})\/([\w.+-]{1,120})$/.exec(name)
  if (req.method === 'GET' && built) {
    if (ctx.limiter.blocked(ctx.ip)) {
      json(res, 429, { error: 'Too many attempts' })
      return true
    }
    if (!deviceForToken(bearer(req))) {
      ctx.limiter.fail(ctx.ip)
      json(res, 401, { error: 'Unauthorized' })
      return true
    }
    const f = mirrorStream(built[1], built[2])
    if (!f) {
      json(res, 404, { error: `This PC doesn’t have ${built[2]}` })
      return true
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.size), 'Cache-Control': 'no-store' })
    const s = f.stream()
    s.on('error', () => res.destroy())
    s.pipe(res)
    return true
  }
  json(res, 404, { error: 'Not found' })
  return true
}

function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ctx: { ip: string; limiter: Limiter }): boolean {
  const url = new URL(req.url ?? '/', 'http://x')
  if (!url.pathname.startsWith('/api/worker/')) return false
  const refuse = (status: number, text: string): true => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    return true
  }
  if (!lanRequest(req, ctx.ip)) return refuse(403, 'Forbidden')
  if (ctx.limiter.blocked(ctx.ip)) return refuse(429, 'Too Many Requests')
  const rec = deviceForToken(bearer(req))
  if (!rec) {
    ctx.limiter.fail(ctx.ip)
    return refuse(401, 'Unauthorized')
  }
  const s = socket as Partial<Socket>
  s.setNoDelay?.(true)
  s.setKeepAlive?.(true, 30_000)
  if (url.pathname === '/api/worker/link') {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: stitch-worker\r\nConnection: Upgrade\r\n\r\n')
    conns.get(rec.id)?.close()
    const conn = new WorkerConn(rec.id, socket, ctx.ip)
    conns.set(rec.id, conn)
    rec.address = ctx.ip
    if (head?.length) conn.onData(head)
    changed()
    return true
  }
  if (url.pathname === '/api/worker/pipe') {
    const id = url.searchParams.get('id') ?? ''
    const p = pipes.get(id)
    if (!p || p.device !== rec.id) return refuse(404, 'Not Found')
    pipes.delete(id)
    clearTimeout(p.timer)
    if (p.sock.destroyed) return refuse(410, 'Gone')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: stitch-pipe\r\nConnection: Upgrade\r\n\r\n')
    pipeBoth(p.sock, socket, head)
    return true
  }
  return refuse(404, 'Not Found')
}

const endpoints: NodeEndpoints = { http, upgrade, hello: () => ({}) }

// ─── Registration ────────────────────────────────────────────────────────────

/** Forget a device: it's told to forget this PC too when it's online. */
async function removeDevice(id: string): Promise<void> {
  const conn = conns.get(id)
  if (conn) await conn.request('unpair', {}, 5000).catch(() => {})
  conn?.close()
  closeTunnel(id, 'rpc')
  closeTunnel(id, 'llm')
  lendingNow.delete(id)
  const s = load()
  s.devices = s.devices.filter((d) => d.id !== id)
  save(true)
  changed()
  void applyRemote()
}

/** A phone unpaired from Settings → Phone: its lending goes with it. */
function phoneGone(deviceId: string): void {
  const rec = load().devices.find((d) => d.phone === deviceId)
  if (rec) void removeDevice(rec.id)
}

export function registerPool(): void {
  // The server runs while a device is paired or one is pairing.
  setWorkerEndpoints(endpoints, () => pairingOpen() || load().devices.length > 0, phoneGone)

  // A paired phone lends through the Stitch app: no code — its pairing already says who it is (the remote server
  // passes the calling phone as `caller`; a call from the PC's own window has none). A fresh token when it switches
  // lending on (`renew`; an older one stops working) or has none here yet; otherwise only this PC's addresses.
  handle('pool:phoneJoin', async (req, caller) => {
    if (!caller?.deviceId) throw new Error('Only the Stitch phone app lends this way — other devices pair with a code (Add a device).')
    const s = load()
    let rec = s.devices.find((d) => d.phone === caller.deviceId)
    const info = cleanInfo(req?.info)
    let token: string | undefined
    if (!rec) {
      token = randomBytes(32).toString('base64url')
      rec = { id: randomBytes(6).toString('hex'), name: (req?.name || caller.name || 'Phone').slice(0, 60), phone: caller.deviceId, tokenHash: hashToken(token), pairedAt: Date.now(), policy: { ...DEFAULT_POLICY }, info }
      s.devices.push(rec)
      console.warn(`[pool] ${rec.name} lends through the Stitch app`)
    } else {
      if (info) rec.info = info
      if (req?.renew) {
        token = randomBytes(32).toString('base64url')
        rec.tokenHash = hashToken(token)
        conns.get(rec.id)?.close()
      }
    }
    save(true)
    changed()
    await applyRemote()
    const urls = localHosts().map((h) => `http://${h.address}:${remotePort()}`)
    return { id: rec.id, token, pcId: pcId(), pcName: pcName(), urls }
  })

  handle('pool:list', () => poolDevices())
  handle('pool:pair', async () => {
    pairing = { code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: Date.now() + PAIR_MS, tries: 0 }
    await applyRemote()
    setTimeout(() => {
      if (!pairingOpen()) void applyRemote()
    }, PAIR_MS + 1000).unref()
    return pairingView()
  })
  handle('pool:pairCancel', async () => {
    pairing = null
    await applyRemote()
  })
  handle('pool:set', (id, patch) => {
    const rec = record(id)
    if (!rec) throw new Error('No such device')
    if (typeof patch.name === 'string' && patch.name.trim()) rec.name = patch.name.trim().slice(0, 60)
    if (patch.policy) {
      const p = { ...rec.policy, ...patch.policy }
      rec.policy = {
        rpc: !!p.rpc,
        jobs: !!p.jobs,
        onlyCharging: !!p.onlyCharging,
        maxTempC: Math.max(40, Math.min(95, Number(p.maxTempC) || DEFAULT_POLICY.maxTempC)),
        keepGb: Math.max(0, Math.min(64, Number(p.keepGb) || 0))
      }
    }
    save(true)
    const conn = conns.get(id)
    if (conn) {
      void pushConfig(conn)
      // Lending turned off: it lets go of what it holds (the text engine reloads without it).
      if (!rec.policy.rpc) void conn.request('rpc.stop', {}, 15_000).catch(() => {})
      if (!rec.policy.jobs) void conn.request('llm.stop', {}, 15_000).catch(() => {})
    }
    changed()
    return view(rec)
  })
  handle('pool:remove', (id) => removeDevice(id))

  // Heartbeat: a ping every 15 s; a device silent for 40 s is offline. This PC's addresses or its own Wi-Fi changed
  // (it went offline and hosts one now): every device hears it.
  setInterval(() => {
    const sig = JSON.stringify(linkConfig())
    const fresh = sig !== lastLinkSig
    lastLinkSig = sig
    for (const c of conns.values()) {
      if (Date.now() - c.lastHeard > SILENT_MS) c.close()
      else {
        c.send({ t: 'ping' })
        if (fresh) void pushConfig(c)
      }
    }
  }, 15_000).unref()

  // Builds for the devices, kept here while there's internet (services/llama/mirror.ts).
  addMirrorAudience(() => load().devices.length > 0)
  addMirrorProvider(async (tags) => {
    const out: MirrorNeed[] = []
    for (const rec of load().devices) for (const tag of tags) {
      const names = await needsOf(rec, tag)
      out.push(names ? { tag, names } : null)
    }
    return out
  })
  // The phone app lends with the one build in its APK: this PC keeps that build installed too.
  setFixedBuildTags(() => [...new Set(load().devices.filter((d) => d.policy.rpc && d.info?.fixedBuild).map((d) => d.info!.fixedBuild!))])
  scheduleMirror(90_000)

  if (load().devices.length) {
    // Connectors for whole jobs exist from the start (their ports change per run).
    setTimeout(() => changed(), 2000)
  }
}

export function shutdownPool(): void {
  for (const c of conns.values()) c.close()
  for (const t of tunnels.values()) t.close()
  save(true)
}
