// This PC as a node that syncs its content with a linked main (the main runs every round — engine.ts). What a main
// may do here once its user turned sync on, merged into node.ts's fixed OPS table:
//
//   op sync.state {on, choice}          → the main says it syncs (or stopped)
//   op sync.changes {epoch, since}      → what changed here since its last round (or `full`)
//   op sync.manifest                    → every syncing document here: key → hash + when it changed
//   op sync.stat {keys} · sync.get {keys} → stats / documents in their travelling form
//   op sync.need {files} · sync.files {tokens} → which files this PC lacks / the sizes of files it has
//   op sync.apply {items} · sync.remove {keys} → documents from the main put here / deletes (into this PC's Trash)
//   op models.sidecars · models.sidecarGet · models.sidecarPut → a model's previews and info files
//   op gpu.managed {by, enabled, assign} → the main sets this PC's GPU layout
//   GET /api/node/sync/file?t=          → a file a document points at (Range resumes)
//   PUT /api/node/sync/file?t=&size=&offset= → a file for a document the main is about to send (appended on resume)
//
// This PC's user can turn it off here (Settings → Computers): every sync request is refused from then on.
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { SyncView } from '@shared/cluster-sync'
import type { GpuTarget, GpuWorkload } from '@shared/types'
import { getSettings, updateSettings } from '../../settings'
import { riskyPoint } from '../../services/backups'
import { SIDECARS } from '../../services/models/manager'
import { invalidateLibrary } from '../../services/models/library'
import { existing } from '../node-models'
import { listMains, patchMain, type StoredMain } from '../store'
import { applyDocs, changesSince, fileSizes, fileFor, getDocs, manifest, needFiles, onSyncChange, placeFor, removeDocs, sizeOf, statOf, type ApplyItem } from './local'

type Op = (main: StoredMain, a: Record<string, unknown>) => unknown

interface Hooks {
  /** Send to every open control socket of one main (by link id). */
  send: (mainId: string, msg: unknown) => void
  online: () => Set<string>
  nodeName: () => string
  changed: () => void
  applyGpu: () => Promise<void>
}

let hooks: Hooks = { send: () => {}, online: () => new Set(), nodeName: () => 'this PC', changed: () => {}, applyGpu: async () => {} }

/** Per main: what went over since sync was turned on (this run), for this PC's own view. */
const counts = new Map<string, { docsSent: number; docsGot: number; filesSent: number; filesGot: number; bytesSent: number; bytesGot: number }>()
const countOf = (id: string): NonNullable<ReturnType<typeof counts.get>> => {
  let c = counts.get(id)
  if (!c) counts.set(id, (c = { docsSent: 0, docsGot: 0, filesSent: 0, filesGot: 0, bytesSent: 0, bytesGot: 0 }))
  return c
}

const fresh = (m: StoredMain): StoredMain | undefined => listMains().find((x) => x.id === m.id)

/** Sync requests from a main this PC's user hasn't turned it off for. */
function allowed(m: StoredMain): StoredMain {
  const cur = fresh(m)
  if (!cur) throw new Error('Not linked')
  if (cur.sync?.refused) throw new Error(`Content sync is turned off on ${hooks.nodeName()} — turn it on there (Settings → Computers)`)
  return cur
}

function seen(m: StoredMain): void {
  const cur = fresh(m)
  if (!cur) return
  const last = cur.sync?.lastAt ?? 0
  if (Date.now() - last > 30_000) patchMain(cur.id, { sync: { ...cur.sync, lastAt: Date.now() } })
  hooks.changed()
}

const strs = (v: unknown, max = 20_000): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : [])

// ─── Model previews and info files ───────────────────────────────────────────

const SIDECAR_MAX = 24 * 1024 * 1024

function modelFile(folder: unknown, name: unknown): string {
  const p = existing(folder, name, false)
  if (!p) throw new Error(`${String(name).split('/').pop()} isn't on ${hooks.nodeName()}`)
  return p
}

const stemOf = (p: string): string => p.replace(/\.[^.\\/]+$/, '')

/** A model file's previews / info files here: suffix → size. */
export function sidecarsOf(path: string): Record<string, number> {
  const out: Record<string, number> = {}
  const stem = stemOf(path)
  for (const s of SIDECARS) {
    const n = sizeOf(stem + s)
    if (n !== null && n <= SIDECAR_MAX) out[s] = n
  }
  return out
}

export function readSidecar(path: string, suffix: unknown): string {
  if (typeof suffix !== 'string' || !SIDECARS.includes(suffix)) throw new Error('Not a model preview or info file')
  const p = stemOf(path) + suffix
  const n = sizeOf(p)
  if (n === null || n > SIDECAR_MAX) throw new Error('No such file')
  return readFileSync(p).toString('base64')
}

/** A preview / info file next to a model file — never over one that's there. */
export function writeSidecar(path: string, suffix: unknown, data: unknown): boolean {
  if (typeof suffix !== 'string' || !SIDECARS.includes(suffix) || typeof data !== 'string') throw new Error('Not a model preview or info file')
  const p = stemOf(path) + suffix
  if (existsSync(p)) return false
  const buf = Buffer.from(data, 'base64')
  if (buf.length > SIDECAR_MAX) throw new Error('Too big')
  writeFileSync(`${p}.part`, buf)
  renameSync(`${p}.part`, p)
  invalidateLibrary()
  return true
}

// ─── The GPU layout the main sets ────────────────────────────────────────────

const WORKLOADS: GpuWorkload[] = ['image', 'video', 'audio', 'voice', '3d']

async function managed(m: StoredMain, a: Record<string, unknown>): Promise<null> {
  if (a.by === null) {
    if (getSettings().cluster.managedBy?.id === m.id) updateSettings({ cluster: { managedBy: null } })
    hooks.changed()
    return null
  }
  const share = getSettings().cluster.share
  const enabled = (Array.isArray(a.enabled) ? (a.enabled as unknown[]) : [])
    .filter((g): g is number => typeof g === 'number' && Number.isInteger(g) && g >= 0 && g < 64 && (!share || share.includes(g)))
    .filter((g, i, all) => all.indexOf(g) === i)
    .sort((x, y) => x - y)
  const raw = (a.assign && typeof a.assign === 'object' ? a.assign : {}) as Record<string, unknown>
  const cur = getSettings().gpu
  const assign = { ...cur.assign }
  for (const w of WORKLOADS) {
    const v = raw[w]
    assign[w] = (typeof v === 'number' && enabled.includes(v) ? v : 'auto') as GpuTarget
  }
  const next = { enabled: enabled.length ? enabled : cur.enabled, assign }
  const differs = JSON.stringify(next.enabled) !== JSON.stringify(cur.enabled) || JSON.stringify(next.assign) !== JSON.stringify(cur.assign)
  updateSettings({ gpu: next, cluster: { managedBy: { id: m.id, name: m.name, at: Date.now() } } })
  if (differs) await hooks.applyGpu().catch((err: Error) => console.warn('[sync] GPU layout from the main:', err.message))
  hooks.changed()
  return null
}

// ─── Ops ─────────────────────────────────────────────────────────────────────

export const SYNC_OPS: Record<string, Op> = {
  'sync.hello': () => ({ version: 1, name: hooks.nodeName() }),
  'sync.state': (m, a) => {
    const cur = fresh(m)
    if (!cur) throw new Error('Not linked')
    if (a.on && cur.sync?.refused) throw new Error(`Content sync is turned off on ${hooks.nodeName()} — turn it on there (Settings → Computers)`)
    const choice = a.choice === 'main' || a.choice === 'node' || a.choice === 'merge' ? a.choice : cur.sync?.choice
    // Syncing starts here: a restore point first (the first sync may replace this PC's content).
    if (a.on && !cur.sync?.on) riskyPoint(`Before syncing with ${cur.name}`)
    patchMain(cur.id, { sync: a.on ? { ...cur.sync, on: true, choice, since: cur.sync?.since ?? Date.now() } : { refused: cur.sync?.refused } })
    if (!a.on) counts.delete(cur.id)
    hooks.changed()
    return null
  },
  'sync.changes': (m, a) => {
    allowed(m)
    return changesSince(typeof a.epoch === 'string' ? a.epoch : undefined, typeof a.since === 'number' ? a.since : undefined)
  },
  'sync.manifest': (m) => {
    allowed(m)
    seen(m)
    return manifest()
  },
  'sync.stat': (m, a) => {
    allowed(m)
    return Object.fromEntries(strs(a.keys).map((k) => [k, statOf(k)]))
  },
  'sync.get': (m, a) => {
    const cur = allowed(m)
    const docs = getDocs(strs(a.keys, 2000))
    countOf(cur.id).docsSent += docs.length
    seen(m)
    return docs
  },
  'sync.need': (m, a) => {
    allowed(m)
    const files = Array.isArray(a.files) ? (a.files as { t?: unknown; size?: unknown }[]).filter((f) => typeof f?.t === 'string' && Number.isSafeInteger(f.size)).slice(0, 5000) : []
    return needFiles(files as { t: string; size: number }[])
  },
  'sync.files': (m, a) => {
    allowed(m)
    return fileSizes(strs(a.tokens, 5000))
  },
  'sync.apply': (m, a) => {
    const cur = allowed(m)
    const items = (Array.isArray(a.items) ? a.items : []).slice(0, 2000) as ApplyItem[]
    const r = applyDocs(items, cur.name)
    countOf(cur.id).docsGot += r.ok.length
    seen(m)
    return r
  },
  'sync.remove': (m, a) => {
    const cur = allowed(m)
    const done = removeDocs(strs(a.keys), cur.name)
    seen(m)
    return done
  },
  'models.sidecars': (m, a) => {
    allowed(m)
    const files = (Array.isArray(a.files) ? a.files : []).slice(0, 5000) as { folder?: unknown; name?: unknown }[]
    return files.map((f) => {
      try {
        return sidecarsOf(modelFile(f.folder, f.name))
      } catch {
        return null
      }
    })
  },
  'models.sidecarGet': (m, a) => {
    allowed(m)
    return readSidecar(modelFile(a.folder, a.name), a.suffix)
  },
  'models.sidecarPut': (m, a) => {
    allowed(m)
    return writeSidecar(modelFile(a.folder, a.name), a.suffix, a.data)
  },
  'gpu.managed': (m, a) => managed(allowed(m), a)
}

// ─── Files (GET / PUT /api/node/sync/file) ───────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export async function syncFileHttp(req: IncomingMessage, res: ServerResponse, url: URL, main: StoredMain): Promise<void> {
  let cur: StoredMain
  try {
    cur = allowed(main)
  } catch (err) {
    return json(res, 403, { error: err instanceof Error ? err.message : String(err) })
  }
  const t = url.searchParams.get('t') ?? ''
  if (req.method === 'GET') {
    const p = fileFor(t)
    const size = p ? sizeOf(p) : null
    if (!p || size === null) return json(res, 404, { error: 'Not on this PC' })
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
    const start = m ? Math.min(Number(m[1]), size) : 0
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size - start),
      'X-Stitch-Size': String(size),
      ...(m ? { 'Content-Range': `bytes ${start}-${Math.max(start, size - 1)}/${size}` } : {})
    })
    if (start >= size) return void res.end()
    const c = countOf(cur.id)
    const s = createReadStream(p, { start, highWaterMark: 1024 * 1024 })
    s.on('data', (chunk) => (c.bytesSent += chunk.length))
    s.on('end', () => c.filesSent++)
    s.on('error', () => res.destroy())
    s.pipe(res)
    return
  }
  if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed' })
  const dest = placeFor(t)
  const size = Number(url.searchParams.get('size'))
  const offset = Number(url.searchParams.get('offset') ?? 0)
  if (!dest) return json(res, 400, { error: 'Not a file this PC can keep' })
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > size) return json(res, 400, { error: 'Bad size' })
  if (fileFor(t)) return json(res, 200, { ok: true, had: true })
  const part = `${dest}.part`
  if (offset > 0 && sizeOf(part) !== offset) return json(res, 409, { error: 'The interrupted copy changed — start it again', restart: true })
  mkdirSync(dirname(dest), { recursive: true })
  const c = countOf(cur.id)
  let got = 0
  let out: ReturnType<typeof createWriteStream> | null = null
  try {
    await new Promise<void>((done, fail) => {
      const o = createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' })
      out = o
      req.on('data', (chunk: Buffer) => {
        got += chunk.length
        c.bytesGot += chunk.length
        if (offset + got > size) {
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
    if (existsSync(dest)) unlinkSync(part)
    else renameSync(part, dest)
    c.filesGot++
    json(res, 200, { ok: true })
  } catch (err) {
    const o = out as ReturnType<typeof createWriteStream> | null
    if (o && !o.closed) await new Promise<void>((r) => o.close(() => r()))
    json(res, 500, { error: err instanceof Error ? err.message : String(err) })
  }
}

/** GET /api/node/sync/model?folder=&name= — a model file this PC has, for the main that syncs with it (Range resumes). */
export function syncModelHttp(req: IncomingMessage, res: ServerResponse, url: URL, main: StoredMain): void {
  let cur: StoredMain
  let p: string
  try {
    cur = allowed(main)
    p = modelFile(url.searchParams.get('folder'), url.searchParams.get('name'))
  } catch (err) {
    return json(res, 404, { error: err instanceof Error ? err.message : String(err) })
  }
  const size = sizeOf(p)
  if (size === null) return json(res, 404, { error: 'Not on this PC' })
  const m = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
  const start = m ? Math.min(Number(m[1]), size) : 0
  res.writeHead(m ? 206 : 200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size - start),
    'X-Stitch-Size': String(size),
    ...(m ? { 'Content-Range': `bytes ${start}-${Math.max(start, size - 1)}/${size}` } : {})
  })
  if (start >= size) return void res.end()
  const c = countOf(cur.id)
  const s = createReadStream(p, { start, highWaterMark: 4 * 1024 * 1024 })
  s.on('data', (chunk) => (c.bytesSent += chunk.length))
  s.on('error', () => res.destroy())
  s.pipe(res)
}

// ─── This PC's view ──────────────────────────────────────────────────────────

/** The mains this PC syncs with (or refused), as Settings → Computers shows them here. */
export function nodeSyncViews(): SyncView[] {
  const online = hooks.online()
  return listMains()
    .filter((m) => m.sync?.on || m.sync?.refused)
    .map((m) => {
      const c = countOf(m.id)
      const on = !!m.sync?.on && !m.sync.refused
      return {
        peerId: m.id,
        peerName: m.name,
        on,
        choice: m.sync?.choice,
        phase: m.sync?.refused ? 'off' : online.has(m.id) ? 'idle' : 'waiting',
        lastAt: m.sync?.lastAt,
        ...c,
        filesPending: 0,
        bytesPending: 0,
        models: on,
        modelsPending: 0,
        held: 0,
        conflicts: 0,
        notes: m.sync?.refused ? [`Turned off here — ${m.name} can’t sync with this PC until you turn it on again.`] : []
      } satisfies SyncView
    })
}

/** This PC's user turns sync with a main off (refused) or on again. */
export function setNodeSync(mainId: string, on: boolean): void {
  const m = listMains().find((x) => x.id === mainId)
  if (!m) throw new Error('That PC is no longer linked')
  patchMain(m.id, { sync: on ? { ...m.sync, refused: false } : { ...m.sync, on: false, refused: true } })
  if (!on && getSettings().cluster.managedBy?.id === m.id) updateSettings({ cluster: { managedBy: null } })
  hooks.send(m.id, { t: 'sync', state: on ? 'allowed' : 'refused' })
  hooks.changed()
}

let notifyTimer: NodeJS.Timeout | null = null

export function initNodeSync(h: Hooks): void {
  hooks = h
  // A change here: the mains that sync with this PC hear of it (they run a round).
  onSyncChange(() => {
    if (notifyTimer) return
    notifyTimer = setTimeout(() => {
      notifyTimer = null
      if (getSettings().cluster?.role !== 'node') return
      const online = hooks.online()
      for (const m of listMains()) if (m.sync?.on && !m.sync.refused && online.has(m.id)) hooks.send(m.id, { t: 'sync' })
    }, 1500)
  })
}
