// This PC as a node: the model files a linked main manages here (Settings → Computers → Models on
// the main). Everything stays inside this PC's models folders:
//
//   op models.inventory                      → every model file (folder, name, size, mtime) + free space per drive
//   op models.part {folder,name,size,mtime}  → where an interrupted copy can resume (bytes kept in <file>.part)
//   op models.dropPart {folder,name}         → forget an interrupted copy (the main canceled it)
//   op models.download {folder,name,url,…}   → download with this PC's downloads manager (resume + sha256);
//                                              https on huggingface.co / civitai.com (+ their CDN redirects) only,
//                                              the main's key goes to that host only and is never stored
//   op models.cancel {id} · models.downloads → the downloads this main started
//   op models.remove {folder,name}           → a model file deleted (at once, like this PC's own: models skip the Trash)
//   op models.library                        → every model file with what the Models page knows of it (no paths, no
//                                              long texts) — the main lists them in its pickers; nothing is copied
//   op models.thumb {thumb}                  → one of its model thumbnails (a file of this PC's model-thumbs only)
//   PUT /api/node/model?folder&name&size&mtime&offset → a copy from the main, appended from `offset` on resume;
//                                              never over an existing file
//
// Download progress goes to the main that started it as { t: 'dl', downloads } on the control socket.
import { app } from 'electron'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, join, resolve } from 'node:path'
import type { NodeInventory } from '@shared/cluster-models'
import { THUMB_NAME, wireModel, type LinkedModelWire } from '@shared/linked-models'
import type { DownloadState } from '@shared/types'
import { emit } from '../ipc'
import { dataDir } from '../store'
import { cancelDownload, isDownloading, listDownloads, onDownloadProgress, startSourceFile } from '../services/models/downloads'
import { civitaiOrigin } from '../services/models/civitai'
import { HF_ORIGIN } from '../services/models/hf'
import { destinationDir, inside, LAYOUT, MODEL_EXT, modelRoots } from '../services/models/home'
import { invalidateLibrary, listLocal, modelThumbDir } from '../services/models/library'
import { deleteModel, invalidateInventory } from '../services/models/manager'
import { modelDrives, scanModelFiles } from './inventory'
import { incoming, registerIncoming } from './node-incoming'
import { listMains, type StoredMain } from './store'

interface Hooks {
  /** Tell connected mains the model lists changed. */
  pushModels: (force?: boolean) => void
  /** Send to every open control socket of one main (by link id). */
  send: (mainId: string, msg: unknown) => void
  nodeName: () => string
}

let hooks: Hooks = { pushModels: () => {}, send: () => {}, nodeName: () => 'this PC' }

// ─── Paths ───────────────────────────────────────────────────────────────────

const BAD_CHARS = /[<>:"\\|?*\x00-\x1f]/

/** Where a new file for `folder` goes: the models home's folder, the file's own name only. */
function target(folderArg: unknown, nameArg: unknown): { folder: string; name: string; dir: string; dest: string } {
  const folder = String(folderArg ?? '')
  const name = basename(String(nameArg ?? '').replace(/\\/g, '/'))
  if (!(folder in LAYOUT)) throw new Error('Unknown models folder')
  if (!MODEL_EXT.test(name) || name.startsWith('.') || BAD_CHARS.test(name) || name.length > 200) throw new Error('Only model files can go into a models folder')
  const dir = destinationDir(folder)
  const dest = join(dir, name)
  if (!inside(dir, dest)) throw new Error('Bad file name')
  return { folder, name, dir, dest }
}

/** An existing file (or its `.part`) in one of this PC's roots for `folder`, by its ComfyUI name. */
function existing(folderArg: unknown, nameArg: unknown, partial: boolean): string | undefined {
  const folder = String(folderArg ?? '')
  const rel = String(nameArg ?? '')
  if (!(folder in LAYOUT)) throw new Error('Unknown models folder')
  const parts = rel.split('/')
  if (!rel || parts.some((p) => !p || p === '.' || p === '..' || BAD_CHARS.test(p)) || !MODEL_EXT.test(rel)) throw new Error('Bad file name')
  for (const r of modelRoots()) {
    if (r.folder !== folder) continue
    const p = resolve(r.dir, ...parts) + (partial ? '.part' : '')
    if (inside(r.dir, p) && existsSync(p)) return p
  }
  return undefined
}

// ─── Interrupted copies (<file>.part + what it was a copy of) ────────────────

interface PartMeta {
  size: number
  mtime: number
}

const partsFile = (): string => join(dataDir(), 'node-parts.json')
let parts: Record<string, PartMeta> | null = null

function partsMap(): Record<string, PartMeta> {
  if (parts) return parts
  try {
    parts = existsSync(partsFile()) ? (JSON.parse(readFileSync(partsFile(), 'utf8')) as Record<string, PartMeta>) : {}
  } catch {
    parts = {}
  }
  return parts
}

function setPart(dest: string, meta: PartMeta | null): void {
  const m = partsMap()
  const key = dest.toLowerCase()
  if (meta) m[key] = meta
  else if (key in m) delete m[key]
  else return
  try {
    writeFileSync(partsFile(), JSON.stringify(m))
  } catch (err) {
    console.warn('[cluster] could not save copy state', err)
  }
}

function dropPart(dest: string): void {
  try {
    unlinkSync(`${dest}.part`)
  } catch {
    /* gone */
  }
  setPart(dest, null)
}

function filesChanged(): void {
  invalidateLibrary()
  invalidateInventory()
  emit('models:changed', null)
  hooks.pushModels(true)
}

// ─── Copies from the main (PUT /api/node/model) ──────────────────────────────

const receiving = new Set<string>()
/** Canceled while the upload was still closing: drop the part once it has. */
const dropWhenDone = new Set<string>()

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** A model file from the main: only into this PC's models folder, never over an existing file; resumes from `offset`. */
export async function receiveModel(req: IncomingMessage, res: ServerResponse, url: URL, from = 'the main PC'): Promise<void> {
  let t: ReturnType<typeof target>
  try {
    t = target(url.searchParams.get('folder'), url.searchParams.get('name'))
  } catch (err) {
    return json(res, 400, { error: err instanceof Error ? err.message : String(err) })
  }
  const size = Number(url.searchParams.get('size'))
  const offset = Number(url.searchParams.get('offset') ?? 0)
  const mtime = Number(url.searchParams.get('mtime') ?? 0)
  if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > size) return json(res, 400, { error: 'Bad size' })
  const { dest, dir, name } = t
  if (existsSync(dest)) return json(res, 409, { error: `${name} is already on ${hooks.nodeName()}`, exists: true })
  if (receiving.has(dest) || isDownloading(dest)) return json(res, 409, { error: `${name} is already being copied or downloaded` })
  const part = `${dest}.part`
  if (offset > 0) {
    const meta = partsMap()[dest.toLowerCase()]
    let have = -1
    try {
      have = statSync(part).size
    } catch {
      /* no part */
    }
    if (have !== offset || !meta || meta.size !== size || meta.mtime !== mtime) return json(res, 409, { error: 'The interrupted copy changed — start it again', restart: true })
  }
  receiving.add(dest)
  mkdirSync(dir, { recursive: true })
  if (offset === 0) setPart(dest, { size, mtime })
  // This PC's own UI shows it arriving (one row per file, kept across resumes).
  const tid = `copy:${dest.toLowerCase()}`
  incoming({ id: tid, kind: 'copy', name, folder: t.folder, from, total: size, done: offset, state: 'running' })
  const expected = size - offset
  let got = 0
  let corrupt = false
  let out: ReturnType<typeof createWriteStream> | null = null
  try {
    await new Promise<void>((done, fail) => {
      const o = createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' })
      out = o
      req.on('data', (chunk: Buffer) => {
        got += chunk.length
        incoming({ id: tid, done: offset + got })
        if (got > expected) {
          corrupt = true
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
    renameSync(part, dest)
    setPart(dest, null)
    incoming({ id: tid, done: size, state: 'done' })
    filesChanged()
    json(res, 200, { ok: true })
  } catch (err) {
    // Close the file first — Windows won't delete (or later append to) an open file.
    const o = out as ReturnType<typeof createWriteStream> | null
    if (o && !o.closed) await new Promise<void>((r) => o.close(() => r()))
    // An interrupted copy keeps its bytes for a resume; a corrupt one starts over.
    if (corrupt) dropPart(dest)
    incoming({ id: tid, state: corrupt ? 'error' : 'paused', error: corrupt ? 'The copy was corrupt and will start over' : undefined })
    json(res, 500, { error: err instanceof Error ? err.message : String(err) })
  } finally {
    receiving.delete(dest)
    if (dropWhenDone.delete(dest)) {
      dropPart(dest)
      incoming({ id: tid, state: 'canceled' })
    }
  }
}

// ─── Downloads the main asks for ─────────────────────────────────────────────

const HUBS = ['huggingface.co', 'hf.co', 'civitai.com', 'www.civitai.com']
/** Where the hubs redirect file downloads (Hugging Face's CDN / Xet bridge, Civitai's R2 and B2 storage). */
const CDN = ['huggingface.co', 'hf.co', 'civitai.com', 'r2.cloudflarestorage.com', 'backblazeb2.com']

/** Dev builds may point at local stand-ins (STITCH_HF_ORIGIN / STITCH_CIVITAI_API). */
function devOrigin(u: URL): boolean {
  if (app.isPackaged) return false
  return [HF_ORIGIN, civitaiOrigin()].some((o) => {
    try {
      return new URL(o).origin === u.origin
    } catch {
      return false
    }
  })
}

const okStart = (u: URL): boolean => devOrigin(u) || (u.protocol === 'https:' && !u.port && !u.username && HUBS.includes(u.hostname))
const okHop = (u: URL): boolean => devOrigin(u) || (u.protocol === 'https:' && !u.port && !u.username && CDN.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`)))

async function reason(res: Response): Promise<string> {
  try {
    const text = await res.text()
    try {
      const j = JSON.parse(text) as { error?: string; message?: string }
      return String(j.error ?? j.message ?? text).slice(0, 200)
    } catch {
      return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
    }
  } catch {
    return res.statusText
  }
}

/** Open a download, following redirects by hand: every hop is checked, the key only goes to the first host. */
async function openVetted(start: URL, auth: string | undefined, signal: AbortSignal, offset: number): Promise<Response> {
  const site = /civitai/i.test(start.hostname) ? 'Civitai' : 'Hugging Face'
  let current = start
  for (let hop = 0; hop < 10; hop++) {
    const headers: Record<string, string> = { 'User-Agent': 'Stitch/0.1 (+desktop)' }
    if (auth && current.host === start.host) headers.Authorization = `Bearer ${auth}`
    if (offset > 0) headers.Range = `bytes=${offset}-`
    const res = await fetch(current, { headers, redirect: 'manual', signal })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      await res.body?.cancel().catch(() => {})
      if (!loc) throw new Error(`${site} redirected without a destination.`)
      const next = new URL(loc, current)
      if (!okHop(next)) throw new Error(`${site} redirected to ${next.hostname}, which Stitch doesn't download from.`)
      current = next
      continue
    }
    if (res.status === 416) return res
    if (res.status === 401) throw new Error(`${site} refused the download (sign-in needed or the key was rejected).`)
    if (res.status === 403) throw new Error(`${site} won't let this account download it: ${await reason(res)}`)
    if (res.status === 404) throw new Error(`${site} no longer has this file.`)
    if (res.status === 429) throw new Error(`${site} is rate-limiting downloads. Try again in a few minutes.`)
    if (!res.ok) throw new Error(`Download failed (${res.status}): ${await reason(res)}`)
    if (/text\/html/i.test(res.headers.get('content-type') ?? '')) throw new Error(`${site} sent a page instead of the file: ${await reason(res)}`)
    if (!res.body) throw new Error(`${site} sent an empty response.`)
    return res
  }
  throw new Error('Too many redirects while downloading.')
}

/** Download id → the main (link id) that started it. */
const started = new Map<string, string>()

interface NodeDownload {
  id: string
  status: DownloadState['status']
  received: number
  total: number
  error?: string
  note?: string
}

const view = (d: DownloadState): NodeDownload => ({ id: d.id, status: d.status, received: d.received, total: d.total, error: d.error, note: d.note })

function downloadsFor(mainId: string): NodeDownload[] {
  return listDownloads()
    .filter((d) => started.get(d.id) === mainId)
    .map(view)
}

const pushTimers = new Map<string, NodeJS.Timeout>()
const lastStatus = new Map<string, string>()

function push(mainId: string, now = false): void {
  const send = (): void => {
    pushTimers.delete(mainId)
    hooks.send(mainId, { t: 'dl', downloads: downloadsFor(mainId) })
  }
  if (now) {
    clearTimeout(pushTimers.get(mainId))
    send()
  } else if (!pushTimers.has(mainId)) pushTimers.set(mainId, setTimeout(send, 500))
}

let following = false
function follow(): void {
  if (following) return
  following = true
  onDownloadProgress((s) => {
    const mainId = started.get(s.id)
    if (!mainId) return
    // This PC's own UI: which main asked, and how it's going.
    const from = listMains().find((m) => m.id === mainId)?.name ?? 'the main PC'
    const state = s.status === 'downloading' ? 'running' : s.status
    incoming({ id: `dl:${s.id}`, kind: 'download', name: s.name, folder: s.folder, from, done: s.received, total: s.total, state, error: s.error })
    const changedStatus = lastStatus.get(s.id) !== s.status
    lastStatus.set(s.id, s.status)
    push(mainId, changedStatus)
    if (changedStatus && s.status === 'done') hooks.pushModels(true)
  })
}

// ─── Ops ─────────────────────────────────────────────────────────────────────

type Op = (main: StoredMain, a: Record<string, unknown>) => unknown

const optSha = (v: unknown): string | undefined => (typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : undefined)
const optSize = (v: unknown): number | undefined => {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** What a main may do with this PC's model files (merged into node.ts's fixed OPS table). */
export const MODEL_OPS: Record<string, Op> = {
  // The main lists these in its pickers and runs a job that picks one here (its cluster/linked-models.ts).
  'models.library': async (): Promise<LinkedModelWire[]> => (await listLocal()).map(wireModel),
  'models.thumb': (_m, a) => {
    const n = String(a.thumb ?? '')
    if (!THUMB_NAME.test(n)) throw new Error('Not a model thumbnail')
    return readFileSync(join(modelThumbDir(), n)).toString('base64')
  },
  'models.inventory': async (): Promise<NodeInventory> => ({
    files: (await scanModelFiles()).map(({ path: _path, ...f }) => f),
    drives: await modelDrives(),
    at: Date.now()
  }),
  'models.part': (_m, a) => {
    const { dest } = target(a.folder, a.name)
    if (existsSync(dest)) return { exists: true, offset: 0 }
    if (receiving.has(dest) || isDownloading(dest)) throw new Error(`${basename(dest)} is already being copied or downloaded`)
    const size = Number(a.size)
    const mtime = Number(a.mtime)
    const meta = partsMap()[dest.toLowerCase()]
    let offset = 0
    try {
      const have = statSync(`${dest}.part`).size
      if (meta && meta.size === size && meta.mtime === mtime && have <= size) offset = have
    } catch {
      /* no part */
    }
    return { offset }
  },
  'models.dropPart': (_m, a) => {
    const { dest } = target(a.folder, a.name)
    if (receiving.has(dest)) dropWhenDone.add(dest)
    else if (!isDownloading(dest)) {
      dropPart(dest)
      incoming({ id: `copy:${dest.toLowerCase()}`, state: 'canceled' })
    }
    return null
  },
  'models.download': (m, a) => {
    const t = target(a.folder, a.name)
    let url: URL
    try {
      url = new URL(String(a.url ?? ''))
    } catch {
      throw new Error('Bad download address')
    }
    if (!okStart(url)) throw new Error('Linked PCs only download models from huggingface.co and civitai.com')
    if (existsSync(t.dest)) throw new Error(`${t.name} is already on ${hooks.nodeName()}`)
    if (receiving.has(t.dest)) throw new Error(`${t.name} is being copied right now`)
    const auth = typeof a.auth === 'string' && a.auth.length <= 512 ? a.auth : undefined
    follow()
    const s = startSourceFile(
      {
        open: (signal, offset) => openVetted(url, auth, signal, offset),
        dest: t.dest,
        folder: t.folder,
        size: optSize(a.size),
        sha256: optSha(a.sha256),
        label: t.name,
        source: /civitai/i.test(url.hostname) ? 'civitai' : 'huggingface',
        group: 'linked-main'
      },
      () => undefined
    )
    started.set(s.id, m.id)
    push(m.id, true)
    return view(s)
  },
  'models.cancel': (m, a) => {
    const id = String(a.id ?? '')
    if (started.get(id) !== m.id) throw new Error('Unknown download')
    cancelDownload(id)
    return null
  },
  'models.downloads': (m) => downloadsFor(m.id),
  'models.remove': async (_m, a) => {
    const partial = a.partial === true
    const p = existing(a.folder, a.name, partial)
    if (!p) throw new Error(`${String(a.name).split('/').pop()} isn't on ${hooks.nodeName()}`)
    const finished = partial ? p.replace(/\.part$/i, '') : p
    if (receiving.has(finished) || isDownloading(finished)) throw new Error('That file is still being copied or downloaded — cancel the transfer instead')
    await deleteModel(p)
    if (partial) setPart(finished, null)
    filesChanged()
    return null
  }
}

export function initNodeModels(h: Hooks): void {
  hooks = h
  registerIncoming()
}
