// Main side of voice on linked PCs: Settings → GPUs pins the voice engine to a GPU of a node
// (`settings.gpu.assign.voice = { node, gpu }`, that GPU in `gpu.remote`). Every voice request —
// voice:speak / clone / design, story narration, character voices, flow voice steps — then goes through
// services/voice/engine.ts `engineAudio`, which asks the router here: the request is posted to the node's
// voice server through a local tunnel (`NodeLink.tunnel('voice', gpu)` → the node's gate in front of
// server.py), reference audio travels as bytes, and the WAV comes back into this PC's library as always.
//
// Before a request: the node must have the engine (installs are never silent — Settings → GPUs offers
// Install on <node>); missing weights are copied from this PC over the network when this PC has them,
// else the node downloads them from Hugging Face itself. A GPU too small for the model, or a node that is
// offline, runs the request on this PC instead (with a note), when this PC has the engine.
import { execFile } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { extname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { NodeGpu, VoiceConnector } from '@shared/types'
import type { NodeVoiceStatus, VoiceLocalEngine, VoiceRemoteState } from '@shared/voice-node'
import { VOICE_ENGINE_NAMES, VOICE_LOCAL_ENGINES } from '@shared/voice-node'
import { emit, handle } from '../ipc'
import { getSecret, getSettings } from '../settings'
import { db } from '../store'
import { detectFfmpeg } from '../services/system'
import {
  LOCAL_ENGINES,
  VOICE_MODEL_IDS,
  engineChanged,
  engineDir,
  engineInstalled,
  modelOnDisk,
  setVoiceRouter,
  voiceHubDir,
  voiceModel,
  type LocalEngineId
} from '../services/voice/engine'
import { modelNeedLabel, needFor, recordPeaks, voiceNeeds } from '../services/voice/needs'
import type { NodeLink } from './link'
import { nodeToken } from './store'

const run = promisify(execFile)
const GB = 1024 ** 3

let linkOf: (id: string) => NodeLink | undefined = () => undefined
let allLinks: () => NodeLink[] = () => []

const statuses = new Map<string, NodeVoiceStatus>()
const copies = new Map<string, NonNullable<VoiceRemoteState['copy']>>()
let fallback: { at: number; text: string } | undefined
let inflight = 0

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const shortGpu = (name: string): string => name.replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '')
const gb = (n: number): string => `${(n / GB).toFixed(1)} GB`

function changed(nodeId?: string): void {
  engineChanged()
  if (nodeId) emit('voice:node', { nodeId, status: statuses.get(nodeId) ?? null, copy: copies.get(nodeId) })
}

// ─── Where voice runs ────────────────────────────────────────────────────────

const isNodeGpu = (t: unknown): t is NodeGpu => typeof t === 'object' && t !== null && typeof (t as NodeGpu).node === 'string'

/** The node GPU voice is pinned to (it must be in the pool of GPUs, like any pinned workload). */
export function voiceTarget(): NodeGpu | undefined {
  const s = getSettings().gpu
  const a = s.assign.voice
  if (!isNodeGpu(a)) return undefined
  if (!(s.remote ?? []).some((r) => r.node === a.node && r.gpu === a.gpu)) return undefined
  return { node: a.node, gpu: Number(a.gpu) }
}

function gpuOf(l: NodeLink | undefined, gpu: number): { name: string; memTotal: number; shared?: boolean } | undefined {
  return l?.hw?.gpus.find((g) => g.index === gpu)
}

function where(l: NodeLink | undefined, t: NodeGpu): string {
  const g = gpuOf(l, t.gpu)
  return `${l?.rec.name ?? 'the linked PC'} · GPU ${t.gpu}${g ? ` · ${shortGpu(g.name)}` : ''}`
}

/** "<PC> · GPU n · <name>" while voice is pinned to a linked PC. */
export function voiceWhere(): string | undefined {
  const t = voiceTarget()
  return t ? where(linkOf(t.node), t) : undefined
}

function remoteState(): VoiceRemoteState | undefined {
  const t = voiceTarget()
  if (!t) return undefined
  const l = linkOf(t.node)
  const g = gpuOf(l, t.gpu)
  return {
    nodeId: t.node,
    nodeName: l?.rec.name ?? 'Linked PC',
    gpu: t.gpu,
    gpuName: g?.name,
    memTotal: g?.memTotal,
    online: !!l?.online,
    status: statuses.get(t.node),
    copy: copies.get(t.node),
    fallback: fallback && Date.now() - fallback.at < 10 * 60_000 ? fallback.text : undefined,
    inflight: inflight || undefined
  }
}

async function waitOnline(l: NodeLink, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (!l.online && l.state !== 'revoked' && Date.now() < end) await new Promise((r) => setTimeout(r, 400))
  return l.online
}

async function nodeStatus(l: NodeLink, refresh = false): Promise<NodeVoiceStatus> {
  const have = statuses.get(l.id)
  if (have && !refresh && Date.now() - have.at < 15_000) return have
  const s = await l.call<NodeVoiceStatus>('voice.status', {}, 20_000)
  statuses.set(l.id, s)
  changed(l.id)
  return s
}

/** How many models the node's server keeps in memory: two when two of the biggest fit. */
function maxResident(memTotal: number | undefined): number {
  return memTotal && memTotal >= 2 * needFor('base-1.7b') + GB ? 2 : 1
}

/** This PC runs it instead — only when it has the engine; else the reason is the error. */
function hereInstead(engine: LocalEngineId, why: string): { note: string } {
  const name = LOCAL_ENGINES[engine].name
  if (!engineInstalled(engine)) throw new Error(`${why}, and ${name} isn't installed on this PC.`)
  const text = `${why} — this ran on this PC.`
  fallback = { at: Date.now(), text }
  engineChanged()
  return { note: text }
}

type Routed = { audio: (path: string, body: Record<string, unknown>) => Promise<{ bytes: Uint8Array; info: Record<string, string> }> } | { note?: string } | null

/**
 * Voice on automatic and an engine this PC doesn't have: a linked PC in the GPU pool that has it installed runs it
 * (its biggest GPU the model fits) — a linked PC's tools work from here like this PC's own.
 */
function borrowFor(engine: LocalEngineId, model?: string): NodeGpu | undefined {
  const need = needFor(model)
  let best: { t: NodeGpu; mem: number } | undefined
  for (const r of getSettings().gpu.remote ?? []) {
    const l = linkOf(r.node)
    if (!l?.online || !statuses.get(r.node)?.engines[engine as VoiceLocalEngine]?.installed) continue
    const g = gpuOf(l, r.gpu)
    if (!g || g.shared === false || g.memTotal < need) continue
    if (!best || g.memTotal > best.mem) best = { t: { node: r.node, gpu: r.gpu }, mem: g.memTotal }
  }
  return best?.t
}

async function route(engine: LocalEngineId, model?: string): Promise<Routed> {
  let t = voiceTarget()
  if (!t) {
    if (engineInstalled(engine)) return null
    t = borrowFor(engine, model)
    if (!t) return null
  }
  let l = linkOf(t.node)
  if (!l) return hereInstead(engine, 'The PC voice is set to isn’t linked any more')
  // A node that is reconnecting gets a moment before the request runs here instead.
  if (!l.online && !(await waitOnline(l, l.state === 'connecting' ? 10_000 : 2500))) return hereInstead(engine, `${l.rec.name} is offline`)
  l = linkOf(t.node) ?? l
  const g = gpuOf(l, t.gpu)
  if (g?.shared === false) return hereInstead(engine, `${l.rec.name} no longer shares GPU ${t.gpu}`)
  const need = needFor(model)
  if (g && need > g.memTotal) return hereInstead(engine, `${modelNeedLabel(model!)} needs ≈${gb(need)} and ${where(l, t)} has ${gb(g.memTotal)}`)
  let s: NodeVoiceStatus
  try {
    s = await nodeStatus(l)
  } catch (err) {
    return hereInstead(engine, `${l.rec.name} didn't answer (${errText(err)})`)
  }
  if (!s.engines[engine as VoiceLocalEngine]?.installed) {
    throw new Error(`${VOICE_ENGINE_NAMES[engine as VoiceLocalEngine]} isn't installed on ${l.rec.name}. Install it there in Settings → GPUs (Voice engine), or set the voice engine to a GPU on this PC.`)
  }
  const link = l
  return { audio: (path, body) => remoteAudio(link, t.gpu, path, body, engine, model) }
}

// ─── Requests through the tunnel ─────────────────────────────────────────────

interface Raw {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function post(port: number, path: string, body: unknown, timeoutMs = 0): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body))
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end(payload)
  })
}

function get(port: number, path: string, timeoutMs: number): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end()
  })
}

function errorFrom(r: Raw): string {
  try {
    const j = JSON.parse(r.body.toString('utf8')) as { error?: string }
    if (j.error) return j.error
  } catch {
    /* not json */
  }
  return `The voice engine answered ${r.status}`
}

/** The node's voice server on `gpu` is up; returns the local tunnel port. */
async function ensureServer(l: NodeLink, gpu: number): Promise<number> {
  const s = statuses.get(l.id)
  const srv = s?.servers.find((x) => x.gpu === gpu)
  if (srv?.state !== 'running') {
    const next = await l.call<NodeVoiceStatus>('voice.start', { gpu, maxResident: maxResident(gpuOf(l, gpu)?.memTotal) }, 200_000)
    statuses.set(l.id, next)
    changed(l.id)
  }
  return l.tunnel('voice', gpu)
}

const MAX_REF_BYTES = 2 * 1024 * 1024

/** Reference audio as bytes (the node never reads paths on this PC); long or non-WAV clips become 24 kHz mono WAV. */
async function withRefBytes(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const path = typeof body.ref_audio === 'string' ? body.ref_audio : undefined
  if (!path) return body
  const out = { ...body }
  delete out.ref_audio
  let file = path
  const ext = extname(path).toLowerCase()
  if (ext !== '.wav' || statSync(path).size > MAX_REF_BYTES) {
    const ff = await detectFfmpeg()
    if (ff) {
      const dest = join(engineDir(), 'cache', `node-ref-${Buffer.from(path).toString('base64url').slice(-40)}.wav`)
      if (!existsSync(dest) || statSync(dest).mtimeMs < statSync(path).mtimeMs) {
        mkdirSync(join(engineDir(), 'cache'), { recursive: true })
        await run(ff, ['-y', '-v', 'error', '-i', path, '-ac', '1', '-ar', '24000', dest], { windowsHide: true })
      }
      file = dest
    }
  }
  out.ref_audio_b64 = readFileSync(file).toString('base64')
  out.ref_audio_ext = extname(file) || '.wav'
  return out
}

async function remoteAudio(l: NodeLink, gpu: number, path: string, body: Record<string, unknown>, engine: LocalEngineId, model?: string): Promise<{ bytes: Uint8Array; info: Record<string, string> }> {
  inflight++
  engineChanged()
  try {
    if (model && !statuses.get(l.id)?.models[model]) {
      try {
        await ensureWeights(l, model)
      } catch (err) {
        if (!l.online) throw droppedHere(engine, l)
        throw err
      }
    }
    let payload = await withRefBytes(body)
    if (engine === 'pocket' && !payload.hf_token) {
      const tok = pocketToken()
      if (tok) payload = { ...payload, hf_token: tok }
    }
    fallback = undefined
    for (let attempt = 0; ; attempt++) {
      let port: number
      try {
        port = await ensureServer(l, gpu)
      } catch (err) {
        if (!l.online || !(await waitOnline(l, 3000))) throw droppedHere(engine, l)
        throw err
      }
      let res: Raw
      try {
        res = await post(port, path, payload)
      } catch (err) {
        const msg = errText(err)
        // The node's server went away (crash, idle stop, link hiccup): start it again once.
        if (attempt === 0 && l.online && /ECONNRESET|ECONNREFUSED|socket hang up|EPIPE/i.test(msg)) {
          await forgetServer(l, gpu)
          continue
        }
        if (!l.online || !(await waitOnline(l, 3000))) throw droppedHere(engine, l)
        throw new Error(`Lost the connection to the voice engine on ${l.rec.name} (${msg})`)
      }
      if ((res.status === 502 || res.status === 503) && attempt === 0) {
        await forgetServer(l, gpu)
        continue
      }
      if (res.status !== 200) throw new Error(errorFrom(res))
      const info: Record<string, string> = {}
      for (const [k, v] of Object.entries(res.headers)) if (k.startsWith('x-stitch-') && typeof v === 'string') info[k.slice(9)] = v
      void measure(port)
      return { bytes: new Uint8Array(res.body), info }
    }
  } finally {
    inflight--
    engineChanged()
  }
}

/** The node went offline mid-request: engine.ts runs it on this PC (the error carries the note), or this explains why not. */
function droppedHere(engine: LocalEngineId, l: NodeLink): Error {
  try {
    const { note } = hereInstead(engine, `${l.rec.name} went offline`)
    return Object.assign(new Error(note), { local: note })
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err))
  }
}

async function forgetServer(l: NodeLink, gpu: number): Promise<void> {
  const s = statuses.get(l.id)
  if (s) statuses.set(l.id, { ...s, servers: s.servers.filter((x) => x.gpu !== gpu) })
  await nodeStatus(l, true).catch(() => undefined)
}

/** The node's /health reports each model's peak GPU memory: it sizes GPUs next time. */
async function measure(port: number): Promise<void> {
  try {
    const r = await get(port, '/health', 5000)
    if (r.status === 200) recordPeaks((JSON.parse(r.body.toString('utf8')) as { peaks?: Record<string, number> }).peaks)
  } catch {
    /* next time */
  }
}

function pocketToken(): string | undefined {
  const c = db('connectors')
    .list()
    .find((x): x is VoiceConnector => x.category === 'voice' && x.kind === 'local-pocket')
  return c ? getSecret(c.id)?.trim() || undefined : undefined
}

// ─── Weights ─────────────────────────────────────────────────────────────────

/** Hugging Face repos a model's weights live in (Pocket TTS also needs Kyutai's voices). */
function reposOf(model: string): string[] {
  const m = voiceModel(model)
  if (!m) return []
  if (m.engine !== 'pocket') return [m.repo]
  const weights = ['kyutai/pocket-tts', 'kyutai/pocket-tts-without-voice-cloning'].filter((r) => existsSync(voiceHubDir(r)))
  return [...weights, 'kyutai/tts-voices']
}

interface CopyFile {
  repo: string
  file: string
  path: string
  size: number
}

/** Files of this PC's cache for `model`: refs/main + the snapshot folders (symlinks followed), never blobs or locks. */
function localFiles(model: string): CopyFile[] {
  const out: CopyFile[] = []
  for (const repo of reposOf(model)) {
    const root = voiceHubDir(repo)
    if (!existsSync(root)) continue
    const ref = join(root, 'refs', 'main')
    if (existsSync(ref)) out.push({ repo, file: 'refs/main', path: ref, size: statSync(ref).size })
    const stack = [join(root, 'snapshots')]
    while (stack.length) {
      const dir = stack.pop()!
      let names: string[] = []
      try {
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const n of names) {
        if (n.startsWith('.') || n.endsWith('.part') || n.endsWith('.lock') || n.endsWith('.incomplete')) continue
        const p = join(dir, n)
        let st
        try {
          st = statSync(p)
        } catch {
          continue
        }
        if (st.isDirectory()) stack.push(p)
        else if (st.isFile()) out.push({ repo, file: relative(root, p).replace(/\\/g, '/'), path: p, size: st.size })
      }
    }
  }
  return out
}

/** This PC has the model's weights, so a copy is possible. */
function canCopy(model: string): boolean {
  return modelOnDisk(model) && localFiles(model).some((f) => f.file.startsWith('snapshots/'))
}

const copying = new Map<string, Promise<void>>()

async function ensureWeights(l: NodeLink, model: string): Promise<void> {
  const s = await nodeStatus(l, true)
  if (s.models[model]) return
  if (canCopy(model)) await copyWeights(l, model)
  else await downloadOnNode(l, model)
}

async function downloadOnNode(l: NodeLink, model: string): Promise<void> {
  const m = voiceModel(model)
  const next = await l.call<NodeVoiceStatus>('voice.download', { model, hfToken: m?.engine === 'pocket' ? pocketToken() : undefined }, 3 * 3600_000)
  statuses.set(l.id, next)
  changed(l.id)
  if (!next.models[model]) throw new Error(`${m?.label ?? model} didn't finish downloading on ${l.rec.name}`)
}

function copyWeights(l: NodeLink, model: string): Promise<void> {
  const key = `${l.id}|${model}`
  const have = copying.get(key)
  if (have) return have
  const p = doCopy(l, model).finally(() => {
    copying.delete(key)
    copies.delete(l.id)
    changed(l.id)
  })
  copying.set(key, p)
  return p
}

async function doCopy(l: NodeLink, model: string): Promise<void> {
  const files = localFiles(model)
  if (!files.length) throw new Error(`This PC doesn't have ${voiceModel(model)?.label ?? model}`)
  const total = files.reduce((n, f) => n + f.size, 0)
  const state = { model, label: voiceModel(model)?.label ?? model, done: 0, total, speed: undefined as number | undefined }
  copies.set(l.id, state)
  changed(l.id)
  let base = 0
  const began = Date.now()
  let sampleAt = Date.now()
  let sampleDone = 0
  for (const f of files.sort((a, b) => Number(b.file === 'refs/main') - Number(a.file === 'refs/main') || a.size - b.size)) {
    const r = await l.call<{ exists?: boolean; offset: number }>('voice.part', { repo: f.repo, file: f.file, size: f.size }, 20_000)
    if (r.exists) {
      base += f.size
      state.done = base
      continue
    }
    const offset = Math.max(0, Math.min(f.size, Number(r.offset) || 0))
    await putFile(l, f, offset, model, (sent) => {
      state.done = base + offset + sent
      const now = Date.now()
      if (now - sampleAt > 800) {
        const inst = ((state.done - sampleDone) / (now - sampleAt)) * 1000
        state.speed = state.speed ? state.speed * 0.6 + inst * 0.4 : inst
        sampleAt = now
        sampleDone = state.done
        changed(l.id)
      }
    })
    base += f.size
    state.done = base
  }
  console.log(`[voice] copied ${state.label} to ${l.rec.name}: ${gb(total)} in ${((Date.now() - began) / 1000).toFixed(1)} s`)
  const next = await nodeStatus(l, true)
  if (!next.models[model]) throw new Error(`${state.label} still isn't complete on ${l.rec.name} after the copy`)
}

/** Stream one file to the node's PUT /api/node/voice-file (Bearer), from `offset` on. */
function putFile(l: NodeLink, f: CopyFile, offset: number, model: string, onSent: (bytes: number) => void): Promise<void> {
  if (!l.address) return Promise.reject(new Error(`${l.rec.name} is offline`))
  const hostName = l.address.replace(/^\[|\]$/g, '')
  const q = new URLSearchParams({ repo: f.repo, file: f.file, size: String(f.size), offset: String(offset), model })
  return new Promise((resolve, reject) => {
    let settled = false
    let lastMoved = Date.now()
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearInterval(watch)
      src.destroy()
      req.destroy()
      reject(err)
    }
    const req = httpRequest({
      host: hostName,
      port: l.rec.port,
      method: 'PUT',
      path: `/api/node/voice-file?${q}`,
      headers: { Authorization: `Bearer ${nodeToken(l.id) ?? ''}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.size - offset) }
    })
    const src = createReadStream(f.path, { start: offset, highWaterMark: 1024 * 1024 })
    const watch = setInterval(() => {
      if (Date.now() - lastMoved > 30_000) fail(new Error(`${l.rec.name} stopped answering`))
    }, 5000)
    let sent = 0
    src.on('data', (c: Buffer | string) => {
      sent += c.length
      lastMoved = Date.now()
      onSent(sent)
    })
    src.on('error', fail)
    req.on('error', fail)
    req.on('response', (res) => {
      let text = ''
      res.on('data', (c: Buffer) => (text += c.toString()))
      res.on('end', () => {
        if (settled) return
        if (res.statusCode === 200) {
          settled = true
          clearInterval(watch)
          return resolve()
        }
        let msg = `${l.rec.name} answered ${res.statusCode}`
        try {
          msg = (JSON.parse(text) as { error?: string }).error ?? msg
        } catch {
          /* not json */
        }
        fail(new Error(msg))
      })
    })
    src.pipe(req)
  })
}

// ─── Router for services/voice/engine.ts ─────────────────────────────────────

async function summary(engine: LocalEngineId): Promise<{ ok: boolean; message: string } | null> {
  const t = voiceTarget()
  if (!t) return null
  const l = linkOf(t.node)
  const at = where(l, t)
  if (!l?.online) return { ok: engineInstalled(engine), message: `Set to ${at}, which is offline${engineInstalled(engine) ? ' — runs on this PC meanwhile' : ''}` }
  const s = await nodeStatus(l).catch(() => undefined)
  if (s && !s.engines[engine as VoiceLocalEngine]?.installed) return { ok: false, message: `${LOCAL_ENGINES[engine].name} isn't installed on ${l.rec.name} yet — install it in Settings → GPUs` }
  const srv = s?.servers.find((x) => x.gpu === t.gpu)
  return { ok: true, message: srv?.state === 'running' ? `Running on ${at}${srv.loaded?.length ? ` · ${srv.loaded.length} model(s) loaded` : ''}` : `Installed on ${l.rec.name} · starts on first use on ${at}` }
}

function engineOnNode(engine: LocalEngineId): { name: string; installed: boolean } | undefined {
  // On automatic: a linked PC that has an engine this PC lacks makes it usable here (`borrowFor`).
  const t = voiceTarget() ?? (engineInstalled(engine) ? undefined : borrowFor(engine))
  if (!t) return undefined
  const l = linkOf(t.node)
  return { name: l?.rec.name ?? 'Linked PC', installed: !!statuses.get(t.node)?.engines[engine as VoiceLocalEngine]?.installed }
}

async function startTarget(): Promise<boolean> {
  const t = voiceTarget()
  if (!t) return false
  const l = linkOf(t.node)
  if (!l?.online) throw new Error(`${l?.rec.name ?? 'The linked PC'} is offline`)
  await ensureServer(l, t.gpu)
  return true
}

async function stopTarget(): Promise<boolean> {
  const t = voiceTarget()
  if (!t) return false
  const l = linkOf(t.node)
  if (!l?.online) return true
  const next = await l.call<NodeVoiceStatus>('voice.stop', { gpu: t.gpu }, 20_000)
  statuses.set(l.id, next)
  changed(l.id)
  return true
}

async function downloadTarget(model: string): Promise<boolean> {
  const t = voiceTarget()
  if (!t) return false
  const l = linkOf(t.node)
  if (!l?.online) throw new Error(`${l?.rec.name ?? 'The linked PC'} is offline`)
  await ensureWeights(l, model)
  return true
}

// ─── Node GPU memory (Free GPU memory, flow planner) ─────────────────────────

/** Voice servers on linked PCs that hold models (for services/gpu-memory.ts and flows/snapshot.ts). */
export function nodeVoiceHolders(): { nodeId: string; nodeName: string; gpu: number; loaded: string[]; bytes?: number; busy: boolean }[] {
  const out: ReturnType<typeof nodeVoiceHolders> = []
  for (const l of allLinks()) {
    if (!l.online) continue
    for (const srv of statuses.get(l.id)?.servers ?? []) {
      if (srv.state !== 'running' || !srv.loaded?.length) continue
      out.push({ nodeId: l.id, nodeName: l.rec.name, gpu: srv.gpu, loaded: srv.loaded, bytes: srv.vram, busy: srv.busy === 'generating' || srv.busy === 'loading-model' })
    }
  }
  return out
}

/** Unload the models of a node's voice servers (the processes keep running). */
export async function unloadNodeVoice(nodeId: string): Promise<void> {
  const l = linkOf(nodeId)
  if (!l?.online) throw new Error('that PC is offline')
  const servers = (statuses.get(nodeId)?.servers ?? []).filter((s) => s.state === 'running')
  for (const srv of servers) {
    const port = await l.tunnel('voice', srv.gpu)
    const r = await post(port, '/unload', {}, 60_000)
    if (r.status !== 200) throw new Error(errorFrom(r))
  }
  await nodeStatus(l, true).catch(() => undefined)
}

// ─── Link events (wired in cluster/index.ts) ─────────────────────────────────

export function voicePush(l: NodeLink, msg: { t: string; [k: string]: unknown }): void {
  if (msg.t !== 'voice' || !msg.status || typeof msg.status !== 'object') return
  statuses.set(l.id, msg.status as NodeVoiceStatus)
  changed(l.id)
}

export function voiceOnline(l: NodeLink): void {
  void nodeStatus(l, true).catch(() => undefined)
}

export function voiceForget(nodeId: string): void {
  statuses.delete(nodeId)
  copies.delete(nodeId)
  changed(nodeId)
}

// ─── Registration ────────────────────────────────────────────────────────────

let lastTarget = ''

function onlineLink(nodeId: string): NodeLink {
  const l = linkOf(nodeId)
  if (!l) throw new Error('That PC isn’t linked')
  if (!l.online) throw new Error(`${l.rec.name} is offline`)
  return l
}

function engineArg(id: string): VoiceLocalEngine {
  if (!VOICE_LOCAL_ENGINES.includes(id as VoiceLocalEngine)) throw new Error(`${id} runs in the cloud — nothing to install on a PC`)
  return id as VoiceLocalEngine
}

export function registerVoiceRemote(get: (id: string) => NodeLink | undefined, list: () => NodeLink[]): void {
  linkOf = get
  allLinks = list
  setVoiceRouter({
    route,
    state: remoteState,
    summary,
    start: startTarget,
    stop: stopTarget,
    download: downloadTarget,
    engineOnNode
  })

  handle('voice:nodeStatus', async (nodeId, refresh) => {
    const l = linkOf(nodeId)
    if (!l?.online) return statuses.get(nodeId) ?? null
    return nodeStatus(l, !!refresh)
  })
  handle('voice:nodeInstall', async (nodeId, id) => {
    const l = onlineLink(nodeId)
    const next = await l.call<NodeVoiceStatus>('voice.install', { engine: engineArg(id) }, 90 * 60_000)
    statuses.set(l.id, next)
    changed(l.id)
  })
  handle('voice:nodeRemove', async (nodeId, id) => {
    const l = onlineLink(nodeId)
    const next = await l.call<NodeVoiceStatus>('voice.remove', { engine: engineArg(id) }, 10 * 60_000)
    statuses.set(l.id, next)
    changed(l.id)
  })
  handle('voice:nodeWeights', async (nodeId, modelId, how) => {
    const l = onlineLink(nodeId)
    if (!VOICE_MODEL_IDS.includes(modelId)) throw new Error('Unknown voice model')
    if (how === 'copy') {
      if (!canCopy(modelId)) throw new Error(`This PC doesn't have ${voiceModel(modelId)?.label ?? modelId} to copy`)
      await copyWeights(l, modelId)
    } else await downloadOnNode(l, modelId)
  })
  handle('voice:nodeStart', async (nodeId, gpu) => {
    await ensureServer(onlineLink(nodeId), Number(gpu))
  })
  handle('voice:nodeStop', async (nodeId) => {
    const l = onlineLink(nodeId)
    const next = await l.call<NodeVoiceStatus>('voice.stop', {}, 20_000)
    statuses.set(l.id, next)
    changed(l.id)
  })
  handle('voice:nodeLogs', async (nodeId) => {
    const l = linkOf(nodeId)
    if (!l?.online) return [`${l?.rec.name ?? 'That PC'} is offline.`]
    return l.call<string[]>('voice.logs', {}, 15_000)
  })
  handle('voice:needs', () => voiceNeeds())
  handle('voice:localModels', () => Object.fromEntries(VOICE_MODEL_IDS.map((id) => [id, canCopy(id)])))

  // Voice moved off a node (Settings → GPUs): that node's server lets go of its GPU now rather than after the idle stop.
  setInterval(() => {
    const t = voiceTarget()
    const key = t ? `${t.node}:${t.gpu}` : ''
    if (key === lastTarget) return
    const prev = lastTarget
    lastTarget = key
    fallback = undefined
    engineChanged()
    if (!prev) return
    const [node, gpu] = [prev.slice(0, prev.lastIndexOf(':')), Number(prev.slice(prev.lastIndexOf(':') + 1))]
    const l = linkOf(node)
    if (l?.online && !(t && t.node === node && t.gpu === gpu)) void l.call('voice.stop', { gpu }, 20_000).catch(() => undefined)
  }, 4000).unref()
}
