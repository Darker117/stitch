// This PC as a node: Stitch Voice for linked mains (a main pins its voice engine to a GPU here in
// Settings → GPUs). Everything runs from this PC's own voice-engine folder — the same managed env,
// pins and weights its own voice card uses (services/voice/engine.ts):
//
//   op voice.status                          → runtime, engines, weights, servers, install progress (also pushed as { t: 'voice' })
//   op voice.install {engine} · voice.remove → this PC's engine install / removal (engine.ts: same pins as the main's)
//   op voice.download {model, hfToken?}      → weights from Hugging Face into voice-engine/hf (the main's token for gated
//                                              Pocket TTS weights goes to that download only and is never stored)
//   op voice.start {gpu, maxResident?}       → a voice server on that GPU (or the node user's own engine when it already
//                                              runs there); voice.stop {gpu?} · voice.logs
//   op voice.part {repo, file, size}         → where a copy of a weights file resumes
//   PUT /api/node/voice-file?repo&file&size&offset → a weights file copied from the main, only into
//                                              voice-engine/hf/hub/models--<a voice repo>/{refs/main, snapshots/<rev>/…}
//   WS  /api/node/tcp?to=voice&gpu=N         → a loopback gate in front of server.py: GET /health, POST /tts, /design and
//                                              /unload only; reference audio only as bytes, never a path on this PC
//
// The servers stop 5 minutes after the last main disconnects, or after 20 minutes without a request.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { NodeService } from '@shared/ipc'
import type { NodeVoiceServer, NodeVoiceStatus, VoiceLentState, VoiceLocalEngine } from '@shared/voice-node'
import { VOICE_LOCAL_ENGINES } from '@shared/voice-node'
import { getSettings } from '../settings'
import {
  LOCAL_ENGINES,
  VOICE_MODEL_IDS,
  downloadModel,
  engineDir,
  engineInstalled,
  engineStatus,
  engineUrl,
  envProcessEnv,
  envPython,
  findUv,
  installEngine,
  isInstalled,
  isLocalUrl,
  modelOnDisk,
  onEngineChange,
  onMaintenance,
  removeEngine,
  runtimeInstalled,
  serverScript,
  setLentProvider,
  torchVariant,
  voiceDeviceState,
  voiceHubDir,
  voiceModel
} from '../services/voice/engine'
import { recordPeaks } from '../services/voice/needs'
import type { StoredMain } from './store'

interface Hooks {
  /** Send to every connected main. */
  broadcast: (msg: unknown) => void
  /** Mains connected right now. */
  onlineMains: () => number
  /** The node's service list changed (ComfyUI / rpc / voice badges). */
  services: () => void
  nodeName: () => string
}

let hooks: Hooks = { broadcast: () => {}, onlineMains: () => 0, services: () => {}, nodeName: () => 'this PC' }

const NO_MAIN_STOP_MS = 5 * 60_000
const IDLE_STOP_MS = 20 * 60_000
const USER_WINDOW_MS = 10 * 60_000
const MAX_BODY = 24 * 1024 * 1024
const MAX_FILE = 16 * 1024 ** 3

// ─── Servers ─────────────────────────────────────────────────────────────────

interface Srv {
  gpu: number
  state: NodeVoiceServer['state']
  /** server.py's port (ours, or the node user's own engine when shared). */
  port: number
  shared: boolean
  proc: ChildProcess | null
  gate: Server | null
  gatePort: number
  logs: string[]
  error?: string
  busy?: NodeVoiceServer['busy']
  detail?: string
  loaded?: string[]
  vram?: number
  lastUse: number
  inflight: number
  users: Map<string, number>
  starting?: Promise<void>
  poll?: NodeJS.Timeout
}

const servers = new Map<number, Srv>()
let sweeper: NodeJS.Timeout | null = null

function shares(gpu: number): boolean {
  const s = getSettings().cluster?.share
  return !s || s.includes(gpu)
}

function log(srv: Srv, line: string): void {
  const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd()
  if (!clean.trim()) return
  srv.logs.push(clean)
  if (srv.logs.length > 600) srv.logs.splice(0, srv.logs.length - 600)
}

function freePort(): Promise<number> {
  return new Promise((resolveP, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolveP(port))
    })
  })
}

interface Health {
  ok?: boolean
  loaded?: string[]
  state?: string
  detail?: string
  vram_reserved?: number | null
  peaks?: Record<string, number>
  cuda_visible_devices?: string | null
}

function health(port: number, timeoutMs = 2500): Promise<Health | null> {
  return new Promise((done) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        try {
          const h = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Health
          done(res.statusCode === 200 && h.ok ? h : null)
        } catch {
          done(null)
        }
      })
      res.on('error', () => done(null))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => done(null))
    req.end()
  })
}

function applyHealth(srv: Srv, h: Health): void {
  srv.loaded = h.loaded ?? []
  srv.vram = typeof h.vram_reserved === 'number' ? h.vram_reserved : undefined
  if (h.state === 'downloading' || h.state === 'loading-model' || h.state === 'generating') {
    srv.busy = h.state
    srv.detail = h.detail || undefined
  } else if (srv.inflight === 0) {
    srv.busy = undefined
    srv.detail = undefined
  }
  recordPeaks(h.peaks)
}

function watch(srv: Srv): void {
  if (srv.poll) return
  srv.poll = setInterval(async () => {
    if (srv.state !== 'running') return
    const h = await health(srv.port)
    if (!h) {
      if (srv.shared) {
        // The node user stopped their engine: forget it; the next start runs our own.
        dropServer(srv)
        return
      }
      return
    }
    const before = JSON.stringify([srv.loaded, srv.busy, srv.detail, srv.vram])
    applyHealth(srv, h)
    if (JSON.stringify([srv.loaded, srv.busy, srv.detail, srv.vram]) !== before) push()
  }, 4000)
}

function dropServer(srv: Srv): void {
  if (srv.poll) clearInterval(srv.poll)
  srv.poll = undefined
  srv.gate?.close()
  srv.gate = null
  servers.delete(srv.gpu)
  push()
  hooks.services()
}

/** The node user's own engine already runs on this GPU: share it rather than loading the models twice. */
async function ownEngineOn(gpu: number): Promise<number | undefined> {
  if (!isLocalUrl(engineUrl())) return undefined
  const d = await voiceDeviceState().catch(() => undefined)
  if (!d?.running || d.gpu !== gpu) return undefined
  return engineStatus().port
}

async function startServer(gpu: number, maxResident: number, who: string): Promise<void> {
  if (!Number.isInteger(gpu) || gpu < 0 || gpu > 63) throw new Error('Bad GPU index')
  if (!shares(gpu)) throw new Error(`GPU ${gpu} isn't shared on ${hooks.nodeName()}`)
  if (!runtimeInstalled() || !isInstalled()) throw new Error(`No voice engine is installed on ${hooks.nodeName()} yet`)
  if (engineStatus().busy === 'installing') throw new Error(`A voice engine is being installed on ${hooks.nodeName()} — try again when it's done`)
  const cur = servers.get(gpu)
  if (cur) {
    touch(cur, who)
    if (cur.starting) return cur.starting
    if (cur.state === 'running' && (cur.shared || cur.proc)) {
      if (cur.shared ? await health(cur.port) : true) return
      dropServer(cur)
    } else {
      // Crashed or failed before: start over.
      if (cur.poll) clearInterval(cur.poll)
      cur.gate?.close()
    }
  }
  const srv: Srv = { gpu, state: 'starting', port: 0, shared: false, proc: null, gate: null, gatePort: 0, logs: [], lastUse: Date.now(), inflight: 0, users: new Map() }
  touch(srv, who)
  servers.set(gpu, srv)
  ensureSweeper()
  srv.starting = (async () => {
    try {
      const own = await ownEngineOn(gpu)
      if (own) {
        srv.port = own
        srv.shared = true
        log(srv, `[stitch] Sharing this PC's own voice engine on GPU ${gpu} (port ${own})`)
      } else {
        srv.port = await freePort()
        const args = [serverScript(), '--host', '127.0.0.1', '--port', String(srv.port), '--idle-unload', '300', '--max-resident', String(Math.max(1, Math.min(2, maxResident)))]
        log(srv, `[stitch] Starting the voice engine on GPU ${gpu} for ${who} (port ${srv.port})`)
        const child = spawn(envPython(), args, { cwd: engineDir(), env: envProcessEnv({ CUDA_VISIBLE_DEVICES: String(gpu) }), windowsHide: true })
        srv.proc = child
        let rest = ''
        const read = (c: Buffer): void => {
          const parts = (rest + c.toString('utf8')).split(/\r\n|\n|\r/)
          rest = parts.pop() ?? ''
          for (const line of parts) {
            const m = /^@@state\s+(\S+)\s*(.*)$/.exec(line.trim())
            if (!m) {
              log(srv, line)
              continue
            }
            const [, name, detail] = m
            if (name === 'downloading' || name === 'loading-model' || name === 'generating') {
              srv.busy = name
              srv.detail = detail.trim() || undefined
            } else {
              srv.busy = srv.inflight > 0 ? 'generating' : undefined
              srv.detail = undefined
            }
            push()
          }
        }
        child.stdout?.on('data', read)
        child.stderr?.on('data', read)
        child.on('error', (err) => {
          log(srv, `[stitch] Could not launch the engine's Python: ${err.message}`)
          if (srv.proc === child) srv.proc = null
          srv.state = 'error'
          srv.error = err.message
          push()
        })
        child.on('exit', (code) => {
          if (srv.proc !== child) return
          srv.proc = null
          if (srv.poll) clearInterval(srv.poll)
          srv.poll = undefined
          log(srv, `[stitch] Voice engine exited with code ${code}`)
          srv.state = srv.state === 'stopped' ? 'stopped' : 'crashed'
          if (srv.state === 'crashed') srv.error = `The voice engine stopped (exit code ${code}) — see its log`
          srv.gate?.close()
          srv.gate = null
          push()
          hooks.services()
        })
        const deadline = Date.now() + 180_000
        for (;;) {
          if (!srv.proc) throw new Error(srv.error ?? `The voice engine on ${hooks.nodeName()} failed to start — ${srv.logs.slice(-2).join(' · ')}`)
          const h = await health(srv.port, 1200)
          if (h) {
            applyHealth(srv, h)
            break
          }
          if (Date.now() > deadline) throw new Error(`The voice engine on ${hooks.nodeName()} didn't start within 3 minutes`)
          await new Promise((r) => setTimeout(r, 700))
        }
      }
      srv.gate = await openGate(srv)
      srv.state = 'running'
      srv.error = undefined
      watch(srv)
    } catch (err) {
      srv.state = 'error'
      srv.error = err instanceof Error ? err.message : String(err)
      if (srv.proc) kill(srv.proc)
      srv.proc = null
      throw err
    } finally {
      srv.starting = undefined
      push()
      hooks.services()
    }
  })()
  push()
  hooks.services()
  return srv.starting
}

function kill(child: ChildProcess, sync = false): void {
  if (child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    const args = ['/pid', String(child.pid), '/T', '/F']
    if (sync) {
      try {
        execFileSync('taskkill', args, { windowsHide: true, timeout: 4000, stdio: 'ignore' })
      } catch {
        /* gone */
      }
    } else execFile('taskkill', args, { windowsHide: true }, () => {})
  } else child.kill()
}

async function stopServer(srv: Srv): Promise<void> {
  srv.state = 'stopped'
  if (srv.poll) clearInterval(srv.poll)
  srv.poll = undefined
  srv.gate?.close()
  srv.gate = null
  const child = srv.proc
  srv.proc = null
  if (child) {
    const gone = new Promise<void>((r) => (child.exitCode !== null ? r() : child.once('exit', () => r())))
    kill(child)
    await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))])
  }
  servers.delete(srv.gpu)
  push()
  hooks.services()
}

function touch(srv: Srv, who?: string): void {
  srv.lastUse = Date.now()
  if (who) srv.users.set(who, Date.now())
}

function ensureSweeper(): void {
  if (sweeper) return
  sweeper = setInterval(() => {
    const now = Date.now()
    for (const srv of [...servers.values()]) {
      if (srv.starting || srv.inflight > 0) continue
      const noMain = hooks.onlineMains() === 0 && now - srv.lastUse > NO_MAIN_STOP_MS
      const idle = now - srv.lastUse > IDLE_STOP_MS
      if (!noMain && !idle) continue
      // A shared engine belongs to this PC's user: just stop serving it.
      if (srv.shared) dropServer(srv)
      else void stopServer(srv)
    }
    if (!servers.size && sweeper) {
      clearInterval(sweeper)
      sweeper = null
    }
  }, 30_000)
}

// ─── The gate in front of server.py ──────────────────────────────────────────

const AUDIO_EXT = /^\.(wav|flac|mp3|ogg|oga|m4a|aac|opus|webm)$/i

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' })
  res.end(JSON.stringify(body))
}

/** Keep only what a main may send: bytes for reference audio, never a path on this PC. */
function sanitize(path: string, body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body }
  delete out.ref_audio
  if (typeof out.ref_audio_b64 !== 'string') delete out.ref_audio_b64
  if (typeof out.ref_audio_ext !== 'string' || !AUDIO_EXT.test(out.ref_audio_ext)) delete out.ref_audio_ext
  if (typeof out.hf_token !== 'string' || out.hf_token.length > 256) delete out.hf_token
  if (out.engine !== undefined && !VOICE_LOCAL_ENGINES.includes(out.engine as VoiceLocalEngine)) throw new Error('Unknown voice engine')
  if (path === '/unload') return {}
  return out
}

function openGate(srv: Srv): Promise<Server> {
  const server = createHttpServer((req, res) => void gate(srv, req, res))
  server.keepAliveTimeout = 5000
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      srv.gatePort = (server.address() as { port: number }).port
      done(server)
    })
  })
}

async function gate(srv: Srv, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? '/').split('?')[0].replace(/\/+$/, '') || '/'
  const get = req.method === 'GET' && path === '/health'
  const post = req.method === 'POST' && (path === '/tts' || path === '/design' || path === '/unload')
  if (!get && !post) return send(res, 403, { error: `${req.method} ${path} isn't available to linked PCs` })
  let payload: Buffer | undefined
  if (post) {
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > MAX_BODY) return send(res, 413, { error: 'The request is too large (reference audio over ~4 minutes?)' })
        chunks.push(c as Buffer)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected a JSON object')
      payload = Buffer.from(JSON.stringify(sanitize(path, body as Record<string, unknown>)))
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
  }
  const generating = path === '/tts' || path === '/design'
  if (generating) {
    srv.inflight++
    touch(srv)
    srv.busy = 'generating'
    push()
  }
  const upstream = httpRequest(
    { host: '127.0.0.1', port: srv.port, path, method: req.method, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {} },
    (up) => {
      const headers: Record<string, string> = { Connection: 'close' }
      for (const [k, v] of Object.entries(up.headers)) {
        if (typeof v === 'string' && (k === 'content-type' || k === 'content-length' || k === 'x-sample-rate' || k.startsWith('x-stitch-'))) headers[k] = v
      }
      res.writeHead(up.statusCode ?? 502, headers)
      up.pipe(res)
      up.on('end', done)
      up.on('error', done)
    }
  )
  let finished = false
  function done(): void {
    if (finished) return
    finished = true
    if (generating) {
      srv.inflight = Math.max(0, srv.inflight - 1)
      touch(srv)
      if (!srv.inflight && srv.busy === 'generating') srv.busy = undefined
    }
    // What it holds now (a request loaded a model, /unload let go of them).
    if (post)
      void health(srv.port).then((h) => {
        if (h) applyHealth(srv, h)
        push()
      })
  }
  upstream.on('error', (err) => {
    done()
    send(res, 502, { error: `The voice engine on ${hooks.nodeName()} isn't answering (${err.message})` })
  })
  res.on('close', () => {
    if (!finished) upstream.destroy()
    done()
  })
  upstream.end(payload)
}

/** The tunnel's target for `to=voice&gpu=N` (a running server's gate), noting who uses it. */
export function voiceTunnelPort(gpu: number, mainName: string): number | undefined {
  const srv = servers.get(gpu)
  if (!srv || srv.state !== 'running' || !srv.gate) return undefined
  touch(srv, mainName)
  return srv.gatePort
}

// ─── Weights copied from a main ──────────────────────────────────────────────

const REPOS = new Set(Object.values(LOCAL_ENGINES).flatMap((e) => e.repos))
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,127}$/

/** Where a file of a voice repo's Hugging Face cache goes — only refs/main or snapshots/<rev>/… of a known repo. */
function voiceTarget(repoArg: unknown, fileArg: unknown): { repo: string; file: string; dest: string } {
  const repo = String(repoArg ?? '')
  if (!REPOS.has(repo)) throw new Error('Not a voice model repository')
  const file = String(fileArg ?? '').replace(/\\/g, '/')
  const parts = file.split('/')
  const ok =
    file === 'refs/main' ||
    (parts[0] === 'snapshots' && /^[0-9a-f]{40}$/.test(parts[1] ?? '') && parts.length >= 3 && parts.length <= 8 && parts.slice(2).every((p) => SEGMENT.test(p) && !p.endsWith('.part') && !/\.\.|\s$/.test(p)))
  if (!ok) throw new Error('Bad file name')
  const root = voiceHubDir(repo)
  const dest = resolve(root, ...parts)
  const rel = relative(root, dest)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Bad file name')
  return { repo, file, dest }
}

let receiving: { main: string; model?: string; file: string; done: number; total: number } | null = null
const busyFiles = new Set<string>()

function partOffset(dest: string, size: number): number {
  try {
    const have = statSync(`${dest}.part`).size
    return have <= size ? have : 0
  } catch {
    return 0
  }
}

/** A weights file from the main (Bearer-checked by node.ts). Resumes from `offset`; never replaces a finished file (refs/main aside). */
export async function receiveVoiceFile(req: IncomingMessage, res: ServerResponse, url: URL, main: StoredMain): Promise<void> {
  let t: ReturnType<typeof voiceTarget>
  try {
    t = voiceTarget(url.searchParams.get('repo'), url.searchParams.get('file'))
  } catch (err) {
    return send(res, 400, { error: err instanceof Error ? err.message : String(err) })
  }
  const size = Number(url.searchParams.get('size'))
  const offset = Number(url.searchParams.get('offset') ?? 0)
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE || !Number.isSafeInteger(offset) || offset < 0 || offset > size) return send(res, 400, { error: 'Bad size' })
  const model = url.searchParams.get('model') ?? undefined
  const isRef = t.file === 'refs/main'
  if (isRef && size > 128) return send(res, 400, { error: 'Bad ref' })
  if (!isRef && existsSync(t.dest)) {
    if (statSync(t.dest).size === size) return send(res, 200, { ok: true, exists: true })
    return send(res, 409, { error: `${t.file} differs on ${hooks.nodeName()}` })
  }
  if (busyFiles.has(t.dest)) return send(res, 409, { error: 'That file is being copied already' })
  if (offset > 0 && partOffset(t.dest, size) !== offset) return send(res, 409, { error: 'The interrupted copy changed — start it again', restart: true })
  busyFiles.add(t.dest)
  mkdirSync(dirname(t.dest), { recursive: true })
  const part = `${t.dest}.part`
  receiving = { main: main.name, model: model && VOICE_MODEL_IDS.includes(model) ? model : undefined, file: t.file, done: offset, total: size }
  push()
  let got = 0
  const expected = size - offset
  let out: ReturnType<typeof createWriteStream> | null = null
  try {
    if (isRef) {
      const chunks: Buffer[] = []
      for await (const c of req) {
        got += (c as Buffer).length
        if (got > 128) throw new Error('Bad ref')
        chunks.push(c as Buffer)
      }
      const rev = Buffer.concat(chunks).toString('utf8').trim()
      if (!/^[0-9a-f]{40}$/.test(rev)) throw new Error('Bad ref')
      writeFileSync(t.dest, rev)
    } else {
      await new Promise<void>((done, fail) => {
        const o = createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' })
        out = o
        let last = 0
        req.on('data', (chunk: Buffer) => {
          got += chunk.length
          if (receiving) receiving.done = offset + got
          if (Date.now() - last > 700) {
            last = Date.now()
            push()
          }
          if (got > expected) {
            req.destroy()
            fail(new Error('More data than announced'))
          }
        })
        req.on('aborted', () => fail(new Error('The copy was interrupted')))
        req.on('error', fail)
        o.on('finish', done)
        o.on('error', fail)
        req.pipe(o)
      })
      const have = statSync(part).size
      if (have !== size) throw new Error(`The copy is incomplete (${have} of ${size} bytes)`)
      renameSync(part, t.dest)
    }
    send(res, 200, { ok: true })
  } catch (err) {
    const o = out as ReturnType<typeof createWriteStream> | null
    if (o && !o.closed) await new Promise<void>((r) => o.close(() => r()))
    if (/More data/.test(String(err))) {
      try {
        unlinkSync(part)
      } catch {
        /* gone */
      }
    }
    send(res, 500, { error: err instanceof Error ? err.message : String(err) })
  } finally {
    busyFiles.delete(t.dest)
    receiving = null
    push()
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────

let uvKnown: boolean | undefined

function serverView(srv: Srv): NodeVoiceServer {
  const now = Date.now()
  const users = [...srv.users].filter(([, at]) => now - at < USER_WINDOW_MS).map(([name]) => name)
  return { gpu: srv.gpu, state: srv.state, shared: srv.shared || undefined, loaded: srv.loaded, busy: srv.busy, detail: srv.detail, vram: srv.vram, error: srv.error, users }
}

export function nodeVoiceStatus(): NodeVoiceStatus {
  const eng = engineStatus()
  const engines = Object.fromEntries(VOICE_LOCAL_ENGINES.map((id) => [id, { installed: engineInstalled(id) }])) as NodeVoiceStatus['engines']
  let job: NodeVoiceStatus['job']
  const a = eng.activity
  if (eng.busy === 'installing' && a) {
    job = { kind: /^Removing/.test(a.label) ? 'remove' : 'install', engine: eng.installing as VoiceLocalEngine | undefined, label: a.label, step: a.step, steps: a.steps, stepNames: a.stepNames, progress: a.progress }
  } else if (eng.busy === 'loading-model' && a?.model && /^Downloading/.test(a.label)) {
    job = { kind: 'download', model: a.model, label: a.label, progress: a.progress }
  } else if (receiving) {
    job = { kind: 'receive', model: receiving.model, label: `Receiving ${receiving.model ? (voiceModel(receiving.model)?.label ?? receiving.model) : 'voice weights'} from ${receiving.main}`, progress: receiving.total ? receiving.done / receiving.total : undefined }
  }
  return {
    runtime: runtimeInstalled(),
    variant: torchVariant(),
    engines,
    models: Object.fromEntries(VOICE_MODEL_IDS.map((id) => [id, modelOnDisk(id)])),
    servers: [...servers.values()].map(serverView),
    job,
    error: eng.busy === 'idle' ? eng.error : undefined,
    canInstall: uvKnown !== false,
    at: Date.now()
  }
}

let pushTimer: NodeJS.Timeout | null = null
let lastPush = ''

function push(): void {
  if (pushTimer) return
  pushTimer = setTimeout(() => {
    pushTimer = null
    const status = nodeVoiceStatus()
    const sig = JSON.stringify({ ...status, at: 0 })
    if (sig === lastPush) return
    lastPush = sig
    hooks.broadcast({ t: 'voice', status })
  }, 300)
}

export function voiceServices(): NodeService[] {
  return [...servers.values()].filter((s) => s.state !== 'stopped').map((s) => ({ kind: 'voice', gpu: s.gpu, state: s.state, error: s.error }))
}

function lent(): VoiceLentState[] {
  return [...servers.values()].filter((s) => s.state !== 'stopped').map((s) => ({ gpu: s.gpu, state: s.state, users: serverView(s).users ?? [], shared: s.shared || undefined }))
}

// ─── Ops ─────────────────────────────────────────────────────────────────────

type Op = (main: StoredMain, a: Record<string, unknown>) => unknown

function engineArg(a: Record<string, unknown>): VoiceLocalEngine {
  const e = String(a.engine ?? '') as VoiceLocalEngine
  if (!VOICE_LOCAL_ENGINES.includes(e)) throw new Error('Unknown voice engine')
  return e
}

/** What a main may do with this PC's voice engine (merged into node.ts's fixed OPS table). */
export const VOICE_OPS: Record<string, Op> = {
  'voice.status': async () => {
    uvKnown = !!(await findUv().catch(() => undefined))
    return nodeVoiceStatus()
  },
  'voice.install': async (_m, a) => {
    const id = engineArg(a)
    await installEngine(id)
    push()
    return nodeVoiceStatus()
  },
  'voice.remove': async (_m, a) => {
    const id = engineArg(a)
    await removeEngine(id)
    push()
    return nodeVoiceStatus()
  },
  'voice.download': async (_m, a) => {
    const id = String(a.model ?? '')
    if (!VOICE_MODEL_IDS.includes(id)) throw new Error('Unknown voice model')
    const m = voiceModel(id)!
    if (!engineInstalled(m.engine)) throw new Error(`${LOCAL_ENGINES[m.engine].name} isn't installed on ${hooks.nodeName()}`)
    const token = typeof a.hfToken === 'string' && a.hfToken.length <= 256 ? a.hfToken : undefined
    await downloadModel(id, token)
    push()
    return nodeVoiceStatus()
  },
  'voice.start': async (m, a) => {
    await startServer(Number(a.gpu), Number(a.maxResident) || 2, m.name)
    return nodeVoiceStatus()
  },
  'voice.stop': async (_m, a) => {
    const gpu = a.gpu === undefined ? undefined : Number(a.gpu)
    for (const srv of [...servers.values()]) {
      if (gpu !== undefined && srv.gpu !== gpu) continue
      if (srv.shared) dropServer(srv)
      else await stopServer(srv)
    }
    return nodeVoiceStatus()
  },
  'voice.logs': () => {
    const lines: string[] = []
    for (const srv of servers.values()) lines.push(`── Voice engine · GPU ${srv.gpu}${srv.shared ? ' (this PC’s own engine)' : ''} ──`, ...srv.logs.slice(-300))
    const own = engineStatus().log.slice(-200)
    if (own.length) lines.push('── Installs & downloads ──', ...own)
    return lines
  },
  'voice.part': (_m, a) => {
    const t = voiceTarget(a.repo, a.file)
    const size = Number(a.size)
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) throw new Error('Bad size')
    if (t.file !== 'refs/main' && existsSync(t.dest)) {
      if (statSync(t.dest).size === size) return { exists: true, offset: size }
      throw new Error(`${t.file} differs on ${hooks.nodeName()}`)
    }
    if (busyFiles.has(t.dest)) throw new Error('That file is being copied already')
    return { offset: t.file === 'refs/main' ? 0 : partOffset(t.dest, size) }
  }
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

export function initNodeVoice(h: Hooks): void {
  hooks = h
  setLentProvider(lent)
  onEngineChange(push)
  // Installs and removals change the env under a running server: stop ours first (a shared one is the user's).
  onMaintenance(async () => {
    for (const srv of [...servers.values()]) {
      if (srv.shared) dropServer(srv)
      else await stopServer(srv)
    }
  })
}

/** The PC stopped being a node (or linked mains are all gone for good). */
export function stopNodeVoice(): void {
  for (const srv of [...servers.values()]) {
    if (srv.shared) dropServer(srv)
    else void stopServer(srv)
  }
}

export function shutdownNodeVoice(): void {
  if (sweeper) clearInterval(sweeper)
  sweeper = null
  for (const srv of servers.values()) {
    if (srv.poll) clearInterval(srv.poll)
    srv.gate?.close()
    if (srv.proc) kill(srv.proc, true)
    srv.proc = null
  }
  servers.clear()
}
