// Main side of model management on linked PCs (Settings → Computers → a PC → Models): each node's
// model files next to this PC's, what every feature (recipe) still needs there, and the transfers that
// fill the gaps — copies streamed from this PC over the network (resumable: the node keeps the bytes of
// an interrupted copy) or downloads the node makes itself from Hugging Face / Civitai with its own
// downloads manager. Text models (GGUF) are never copied: llama.cpp streams their weights to a node's
// rpc-server. The node side is node-models.ts. With content sync on (sync/models.ts) files also come the other way:
// `fetch` = a node's file copied to this PC.
import { existsSync, rmSync, statSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { nanoid } from 'nanoid'
import type { ModelTransfer, NodeInstallRequest, NodeInventory, NodeModelRow, NodeModelsView, NodePlan, NodePlanFile, PcModelFile, RunAvailability } from '@shared/cluster-models'
import type { CatalogFile, ModelMeta } from '@shared/types'
import { folderForCivitai, folderLabel } from '@shared/civitai'
import { emit, handle } from '../ipc'
import { db } from '../store'
import { allInstances } from '../services/comfy'
import { jobFiles, listJobs, pump, recipeUnmet, refreshModels, runHere, setRunInfo } from '../services/comfy/jobs'
import { RECIPES, recipeById, type Models, type RecipeDef, type Requirement } from '../services/comfy/recipes'
import { CATALOG } from '../services/models/catalog'
import { civitaiKey, civitaiOrigin, getModel, getVersion, NEED_KEY } from '../services/models/civitai'
import { hfResolveUrl, hfToken } from '../services/models/hf'
import { destinationDir, LAYOUT, MODEL_EXT } from '../services/models/home'
import { invalidateLibrary, listLocal } from '../services/models/library'
import { invalidateInventory, usesOf } from '../services/models/manager'
import { modelDrives, namesByFolder, scanModelFiles, type FoundModel } from './inventory'
import type { NodeLink } from './link'
import { hereCan, holds, nodeToFix, recipeRuns, setWhereNodes, targetsFor, type Target } from './where'
import { getNode, touchNode } from './store'

/** Copies running at once per node (one stream fills a LAN; a second keeps small files moving behind a big one). */
const MAX_COPIES = 2
/** Room left on the node's drive after an install. */
const SPARE = 2 * 1024 ** 3

let linkOf: (id: string) => NodeLink | undefined = () => undefined

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const baseName = (n: string): string => n.split('/').pop() ?? n
const fileKey = (folder: string, name: string): string => `${folder}|${baseName(name).toLowerCase()}`
const satisfies = (q: Requirement, name: string): boolean => (q.name ? name === q.name || name.endsWith('/' + q.name) : !!q.match?.test(name))

function gb(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = n > 0 ? Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024))) : 0
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`
}

// ─── Transfers ───────────────────────────────────────────────────────────────

interface Transfer extends ModelTransfer {
  /** Copy: this PC's file. */
  src?: string
  /** Fetch: the file's name in the node's folder (with its subfolder). */
  remote?: string
  mtime?: number
  /** Download: where from, and which key goes along (only to that host, by the node). */
  url?: string
  auth?: 'hf' | 'civitai'
  sha256?: string
  /** The node's download id. */
  dlId?: string
  abort?: () => void
  canceled?: boolean
  attempts: number
  notBefore?: number
  sample?: { t: number; done: number }
  /** Where this copy attempt started (what the node surely has). */
  from?: number
}

const transfers = new Map<string, Transfer>()
const terminal = (t: ModelTransfer): boolean => t.state === 'done' || t.state === 'error' || t.state === 'canceled'
const activeFor = (nodeId: string, folder: string, name: string): Transfer | undefined =>
  [...transfers.values()].find((t) => t.nodeId === nodeId && !terminal(t) && fileKey(t.folder, t.name) === fileKey(folder, name))

function pub(t: Transfer): ModelTransfer {
  const { src: _s, remote: _r, mtime: _m, url: _u, auth: _a, sha256: _h, dlId: _d, abort: _b, canceled: _c, attempts: _t, notBefore: _n, sample: _p, from: _f, ...out } = t
  // Queued copies: ETA from the speed measured for this node.
  if (t.kind === 'copy' && (t.state === 'queued' || t.state === 'paused')) {
    const speed = getNode(t.nodeId)?.copySpeed
    if (speed) out.eta = (t.total - t.done) / speed
  }
  return out
}

function transferList(nodeId?: string): ModelTransfer[] {
  for (const [id, t] of transfers) if (terminal(t) && Date.now() - (t.finishedAt ?? 0) > 30 * 60_000) transfers.delete(id)
  return [...transfers.values()]
    .filter((t) => !nodeId || t.nodeId === nodeId)
    .sort((a, b) => Number(terminal(a)) - Number(terminal(b)) || b.startedAt - a.startedAt)
    .slice(0, 120)
    .map(pub)
}

let emitTimer: NodeJS.Timeout | null = null
function changed(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    emit('cluster:transfers', transferList())
  }, 300)
}

function finish(t: Transfer, state: 'done' | 'error' | 'canceled', note?: string, error?: string): void {
  t.state = state
  t.note = note
  t.error = error
  t.finishedAt = Date.now()
  t.speed = undefined
  t.eta = undefined
  t.abort = undefined
  changed()
}

function measure(t: Transfer): void {
  const now = Date.now()
  const s = t.sample
  if (!s || t.done < s.done) {
    t.sample = { t: now, done: t.done }
    return
  }
  const dt = now - s.t
  if (dt < 700) return
  const inst = ((t.done - s.done) / dt) * 1000
  t.speed = t.speed ? t.speed * 0.6 + inst * 0.4 : inst
  t.sample = { t: now, done: t.done }
  t.eta = t.speed > 0 ? (t.total - t.done) / t.speed : undefined
}

function recordSpeed(nodeId: string, bytes: number, ms: number): void {
  if (bytes < 8 * 1024 ** 2 || ms < 300) return
  const bps = bytes / (ms / 1000)
  const prev = getNode(nodeId)?.copySpeed
  touchNode(nodeId, { copySpeed: Math.round(prev ? prev * 0.5 + bps * 0.5 : bps) })
}

// ─── Copies (this PC → node) ─────────────────────────────────────────────────

let pumpTimer: NodeJS.Timeout | null = null

function pumpCopies(): void {
  const now = Date.now()
  let wake = Infinity
  const byNode = new Map<string, Transfer[]>()
  for (const t of transfers.values()) if ((t.kind === 'copy' || t.kind === 'fetch') && (t.state === 'queued' || t.state === 'running')) byNode.set(t.nodeId, [...(byNode.get(t.nodeId) ?? []), t])
  for (const [nodeId, list] of byNode) {
    const l = linkOf(nodeId)
    let running = list.filter((t) => t.state === 'running').length
    for (const t of list.filter((x) => x.state === 'queued').sort((a, b) => a.startedAt - b.startedAt)) {
      if (!l?.online) {
        t.state = 'paused'
        t.note = `Waits for ${l?.rec.name ?? 'the PC'} to come back`
        continue
      }
      if (t.notBefore && t.notBefore > now) {
        wake = Math.min(wake, t.notBefore)
        continue
      }
      if (running >= MAX_COPIES) break
      running++
      void (t.kind === 'fetch' ? runFetch(l, t) : runCopy(l, t))
    }
  }
  if (pumpTimer) clearTimeout(pumpTimer)
  pumpTimer = wake < Infinity ? setTimeout(pumpCopies, wake - now + 50) : null
  changed()
}

async function runCopy(l: NodeLink, t: Transfer): Promise<void> {
  t.state = 'running'
  t.error = undefined
  t.note = undefined
  t.speed = undefined
  t.eta = undefined
  t.notBefore = undefined
  changed()
  try {
    // The file may have gone or changed on this PC since it was queued.
    let st: Stats
    try {
      st = statSync(t.src!)
    } catch {
      return finish(t, 'error', undefined, `${t.name} is no longer on this PC`)
    }
    t.total = st.size
    t.mtime = Math.round(st.mtimeMs)
    let offset = 0
    try {
      const r = await l.call<{ offset: number; exists?: boolean }>('models.part', { folder: t.folder, name: t.name, size: t.total, mtime: t.mtime })
      if (r.exists) {
        t.done = t.total
        finish(t, 'done', `Already on ${l.rec.name}`)
        nodeFilesChanged(l.id)
        return
      }
      offset = Math.max(0, Math.min(t.total, Math.floor(Number(r.offset) || 0)))
    } catch (err) {
      // An older node can't resume; it takes the whole file.
      if (!/Unknown request/i.test(errText(err))) throw err
    }
    if (t.canceled) throw Object.assign(new Error('Canceled'), { canceled: true })
    t.done = offset
    t.sample = { t: Date.now(), done: offset }
    t.from = offset
    if (offset > 0) t.note = `Resumed at ${Math.round((offset / t.total) * 100)}%`
    const began = Date.now()
    const put = l.putModel({ path: t.src!, folder: t.folder, name: t.name, size: t.total, mtime: t.mtime!, offset }, (sent) => {
      t.done = offset + sent
      measure(t)
      changed()
    })
    t.abort = put.abort
    await put.done
    t.done = t.total
    recordSpeed(l.id, t.total - offset, Date.now() - began)
    finish(t, 'done')
    nodeFilesChanged(l.id)
  } catch (err) {
    t.abort = undefined
    const e = err as Error & { status?: number; restart?: boolean; canceled?: boolean; exists?: boolean }
    if (t.canceled || e.canceled) {
      finish(t, 'canceled')
      // A canceled copy leaves nothing behind on the node.
      void l.call('models.dropPart', { folder: t.folder, name: t.name }).catch(() => {})
    } else if (e.status === 409 && /already on/i.test(e.message)) {
      t.done = t.total
      finish(t, 'done', e.message)
    } else if (e.restart && t.attempts < 3) {
      t.attempts++
      t.state = 'queued'
      t.done = 0
    } else if (!e.status) {
      // The connection dropped: the node kept what arrived (it says how much when the copy resumes).
      t.attempts++
      // Bytes sent aren't bytes kept: count only what the node surely has until it says more.
      t.done = t.from ?? 0
      t.speed = t.eta = undefined
      if (l.online && t.attempts <= 3) {
        t.state = 'queued'
        t.notBefore = Date.now() + 2500 * t.attempts
        t.note = 'Interrupted — resuming…'
      } else {
        t.state = 'paused'
        t.note = `Interrupted — resumes where it stopped when ${l.rec.name} is back`
      }
    } else finish(t, 'error', undefined, e.message)
  } finally {
    changed()
    pumpCopies()
  }
}

// ─── Copies back (node → this PC, model sync) ────────────────────────────────

/** A model file the node has, copied into this PC's models folder (resumes from the `.part` it left). */
async function runFetch(l: NodeLink, t: Transfer): Promise<void> {
  t.state = 'running'
  t.error = undefined
  t.note = undefined
  t.speed = undefined
  t.eta = undefined
  t.notBefore = undefined
  changed()
  const dest = join(destinationDir(t.folder), baseName(t.name))
  try {
    if (existsSync(dest)) {
      t.done = t.total
      finish(t, 'done', 'Already on this PC')
      localModelsChanged()
      return
    }
    let have = 0
    try {
      have = statSync(`${dest}.part`).size
    } catch {
      /* none */
    }
    if (have > t.total) {
      rmSync(`${dest}.part`, { force: true })
      have = 0
    }
    t.done = have
    t.from = have
    t.sample = { t: Date.now(), done: have }
    if (have > 0) t.note = `Resumed at ${Math.round((have / Math.max(1, t.total)) * 100)}%`
    const ac = new AbortController()
    t.abort = () => ac.abort()
    const began = Date.now()
    await l.getSyncModel(t.folder, t.remote ?? t.name, dest, (b) => {
      t.done += b
      measure(t)
      changed()
    }, ac.signal)
    t.done = t.total
    recordSpeed(l.id, t.total - have, Date.now() - began)
    finish(t, 'done')
    localModelsChanged()
  } catch (err) {
    t.abort = undefined
    if (t.canceled) {
      finish(t, 'canceled')
      rmSync(`${dest}.part`, { force: true })
      return
    }
    const e = err as Error & { status?: number }
    t.attempts++
    if (!e.status && l.online && t.attempts <= 3) {
      t.state = 'queued'
      t.notBefore = Date.now() + 2500 * t.attempts
      t.note = 'Interrupted — resuming…'
    } else if (!e.status) {
      t.state = 'paused'
      t.note = `Interrupted — resumes where it stopped when ${l.rec.name} is back`
    } else finish(t, 'error', undefined, e.message)
  } finally {
    changed()
    pumpCopies()
  }
}

let localTimer: NodeJS.Timeout | null = null
function localModelsChanged(): void {
  if (localTimer) return
  localTimer = setTimeout(() => {
    localTimer = null
    invalidateLibrary()
    invalidateInventory()
    emit('models:changed', null)
    // This PC's ComfyUIs list them again (recipes that needed them become available).
    for (const inst of allInstances()) if (!inst.connector.node) void refreshModels(inst, true).catch(() => {})
  }, 800)
}

/** Model sync: copies of these files to the node (ones already moving are skipped). Throws when it has no room. */
export async function syncCopies(nodeId: string, files: { folder: string; name: string }[]): Promise<number> {
  const fresh = files.filter((f) => !activeFor(nodeId, f.folder, f.name))
  if (!fresh.length) return 0
  return (await install(nodeId, { files: fresh.map((f) => ({ folder: f.folder, name: f.name, how: 'copy' as const })) })).length
}

/** Model sync: copies of the node's files to this PC, as many as fit on its models drive. Returns those left out. */
export async function syncFetches(nodeId: string, files: { folder: string; name: string; size: number }[]): Promise<{ queued: number; noRoom: { name: string; size: number }[] }> {
  const fresh = files.filter((f) => !activeFor(nodeId, f.folder, f.name)).sort((a, b) => a.size - b.size)
  const drives = await modelDrives()
  let free = (drives.find((d) => d.home)?.free ?? Infinity) - SPARE
  for (const t of transfers.values()) if (t.kind === 'fetch' && !terminal(t)) free -= t.total - t.done
  const noRoom: { name: string; size: number }[] = []
  let queued = 0
  for (const f of fresh) {
    if (f.size > free) {
      noRoom.push({ name: baseName(f.name), size: f.size })
      continue
    }
    free -= f.size
    const t: Transfer = { id: nanoid(8), nodeId, kind: 'fetch', folder: f.folder, name: baseName(f.name), remote: f.name, total: f.size, done: 0, state: 'queued', startedAt: Date.now(), attempts: 0 }
    transfers.set(t.id, t)
    queued++
  }
  if (queued) pumpCopies()
  changed()
  return { queued, noRoom }
}

/** Model files moving between this PC and the node now. */
export function activeTransfers(nodeId: string): number {
  return [...transfers.values()].filter((t) => t.nodeId === nodeId && !terminal(t)).length
}

// ─── Downloads (the node fetches) ────────────────────────────────────────────

interface NodeDl {
  id: string
  status: 'queued' | 'downloading' | 'done' | 'error' | 'canceled'
  received: number
  total: number
  error?: string
  note?: string
}

function applyDl(nodeId: string, t: Transfer, d: NodeDl): void {
  if (terminal(t)) return
  t.done = d.received
  if (d.total) t.total = d.total
  t.note = d.note
  if (d.status === 'queued') t.state = 'queued'
  else if (d.status === 'downloading') {
    t.state = 'running'
    measure(t)
  } else if (d.status === 'done') {
    t.done = t.total
    finish(t, 'done')
    nodeFilesChanged(nodeId)
  } else if (d.status === 'error') finish(t, 'error', undefined, d.error ?? 'The download failed')
  else finish(t, 'canceled')
  changed()
}

async function startDl(l: NodeLink, t: Transfer, roughSize = t.auth === 'civitai' && !t.src): Promise<void> {
  if (!l.online) {
    t.state = 'paused'
    t.note = `Waits for ${l.rec.name} to come back`
    changed()
    return
  }
  t.state = 'queued'
  t.error = undefined
  t.note = undefined
  try {
    const auth = t.auth === 'hf' ? hfToken() : t.auth === 'civitai' ? civitaiKey() : undefined
    const d = await l.call<NodeDl>('models.download', { folder: t.folder, name: t.name, url: t.url, size: roughSize ? undefined : t.total || undefined, sha256: t.sha256, auth })
    t.dlId = d.id
    applyDl(l.id, t, d)
  } catch (err) {
    const msg = errText(err)
    finish(t, 'error', undefined, /Unknown request/i.test(msg) ? `Update Stitch on ${l.rec.name} to download models there` : msg)
  }
  changed()
}

// ─── Inventories ─────────────────────────────────────────────────────────────

interface Inv {
  inv?: NodeInventory
  supported: boolean
  at: number
  loading?: Promise<void>
  error?: string
}

const invs = new Map<string, Inv>()

/** An older node only pushes names per folder: good enough to compare, not to size. */
function fromNames(models?: Record<string, string[]>): NodeInventory | undefined {
  if (!models) return undefined
  const files: PcModelFile[] = []
  for (const [folder, names] of Object.entries(models)) for (const name of names) files.push({ folder, name, size: 0, mtime: 0 })
  return { files, drives: [], at: Date.now() }
}

async function nodeInventory(l: NodeLink, refresh: boolean): Promise<Inv> {
  const cur = invs.get(l.id)
  if (cur?.loading) {
    await cur.loading
    return invs.get(l.id)!
  }
  if (cur && (!refresh || !l.online) && Date.now() - cur.at < 30_000 && cur.inv) return cur
  if (!l.online) {
    if (cur?.inv) return cur
    throw new Error(`${l.rec.name} is offline`)
  }
  const next: Inv = { supported: cur?.supported ?? true, at: Date.now(), inv: cur?.inv }
  invs.set(l.id, next)
  next.loading = (async () => {
    try {
      next.inv = await l.call<NodeInventory>('models.inventory', {}, 90_000)
      next.supported = true
      next.error = undefined
    } catch (err) {
      const msg = errText(err)
      if (/Unknown request/i.test(msg)) {
        next.supported = false
        next.inv = fromNames(l.models)
      } else next.error = msg
    } finally {
      next.at = Date.now()
      next.loading = undefined
    }
  })()
  await next.loading
  if (!next.inv) throw new Error(next.error ?? `Couldn't read ${l.rec.name}'s models`)
  return next
}

let localCache: { files: FoundModel[]; at: number } | null = null
async function localFiles(refresh: boolean): Promise<FoundModel[]> {
  if (!refresh && localCache && Date.now() - localCache.at < 20_000) return localCache.files
  const files = (await scanModelFiles()).filter((f) => !f.partial)
  localCache = { files, at: Date.now() }
  return files
}

const refreshTimers = new Map<string, NodeJS.Timeout>()

/** A node's files changed: stale list, tell the UI, let its ComfyUI re-list and waiting jobs try again. */
function nodeFilesChanged(nodeId: string): void {
  const cur = invs.get(nodeId)
  if (cur) cur.at = 0
  clearTimeout(refreshTimers.get(nodeId))
  refreshTimers.set(
    nodeId,
    setTimeout(() => {
      refreshTimers.delete(nodeId)
      emit('cluster:nodeModels', { nodeId })
      // Recipes and pickers say what the node has: let them re-read.
      emit('models:changed', null)
      void (async () => {
        for (const inst of allInstances()) if (inst.online && inst.connector.node?.node === nodeId) await refreshModels(inst, true).catch(() => {})
        pump()
      })()
    }, 400)
  )
}

// ─── Plans ───────────────────────────────────────────────────────────────────

interface Ctx {
  l: NodeLink
  local: FoundModel[]
  localNames: Record<string, string[]>
  inv: NodeInventory
  nodeNames: Record<string, string[]>
  supported: boolean
  civitai: Map<string, ModelMeta>
}

async function civitaiMeta(): Promise<Map<string, ModelMeta>> {
  const civitai = new Map<string, ModelMeta>()
  for (const m of await listLocal().catch(() => [])) if (m.meta?.source === 'civitai' && m.meta.versionId) civitai.set(m.path.toLowerCase(), m.meta)
  return civitai
}

async function context(l: NodeLink, refresh = false): Promise<Ctx> {
  const [c, local, civitai] = await Promise.all([nodeInventory(l, refresh), localFiles(refresh), civitaiMeta()])
  const inv = c.inv!
  return { l, local, localNames: namesByFolder(local), inv, nodeNames: namesByFolder(inv.files), supported: c.supported, civitai }
}

/** For pickers: no call to the node — the names it pushed (or its ComfyUI's list), sizes from this PC. */
async function liteContext(l: NodeLink, nodeNames: Models): Promise<Ctx> {
  const [local, civitai] = await Promise.all([localFiles(false), civitaiMeta()])
  const cached = invs.get(l.id)
  return { l, local, localNames: namesByFolder(local), inv: cached?.inv ?? { files: [], drives: [], at: 0 }, nodeNames, supported: cached?.supported ?? true, civitai }
}

function catalogFile(folder: string, name: string): CatalogFile | undefined {
  const b = baseName(name).toLowerCase()
  for (const e of CATALOG) for (const x of e.files) if (x.folder === folder && baseName(x.name).toLowerCase() === b) return x
  return undefined
}

interface Source {
  url: string
  auth: 'hf' | 'civitai'
  size?: number
  sha256?: string
}

/** Where the node can download a file itself: the curated catalog (Hugging Face), else the Civitai version this PC's copy came from. */
function sourceFor(ctx: Ctx, folder: string, name: string, local?: FoundModel): Source | undefined {
  const c = catalogFile(folder, name)
  if (c?.repo && c.path) return { url: hfResolveUrl(c.repo, c.path, c.revision), auth: 'hf', size: c.size || undefined, sha256: c.sha256 }
  const meta = local ? ctx.civitai.get(local.path.toLowerCase()) : undefined
  if (meta?.versionId) return { url: `${civitaiOrigin()}/api/download/models/${meta.versionId}`, auth: 'civitai', size: local!.size, sha256: meta.sha256?.toLowerCase() }
  return undefined
}

const homeFree = (ctx: Ctx): number | undefined => (ctx.inv.drives.find((d) => d.home) ?? ctx.inv.drives[0])?.free

function nodeSize(ctx: Ctx, folder: string, name: string): number {
  return ctx.inv.files.find((f) => !f.partial && f.folder === folder && f.name === name)?.size ?? 0
}

function totals(plan: Omit<NodePlan, 'copyBytes' | 'downloadBytes' | 'copyEta'>): NodePlan {
  const copyBytes = plan.files.filter((f) => f.how === 'copy').reduce((n, f) => n + f.size, 0)
  const downloadBytes = plan.files.filter((f) => f.how === 'download').reduce((n, f) => n + f.size, 0)
  const speed = getNode(plan.nodeId)?.copySpeed
  return { ...plan, copyBytes, downloadBytes, copyEta: speed && copyBytes ? copyBytes / speed : undefined }
}

/** What a recipe needs on the node: each required file is there, copyable from here, downloadable, or nowhere. */
function recipePlan(ctx: Ctx, r: RecipeDef, entryId?: string): NodePlan {
  const entries = CATALOG.filter((e) => e.recipes.includes(r.id))
  const entry = (entryId ? entries.find((e) => e.id === entryId) : undefined) ?? entries[0]
  const files: NodePlanFile[] = []
  const unknown: string[] = []
  const seen = new Set<string>()
  for (const q of r.requires) {
    if (q.optional) continue
    // Met by its own file, or by a bundle that includes it (Requirement.or, e.g. an all-in-one checkpoint).
    const bundle = q.or ? (ctx.nodeNames[q.or.folder] ?? []).find((n) => q.or!.match.test(n)) : undefined
    const onNode = (ctx.nodeNames[q.folder] ?? []).find((n) => satisfies(q, n)) ?? bundle
    if (onNode) {
      const folder = onNode === bundle ? q.or!.folder : q.folder
      if (seen.has(fileKey(folder, onNode))) continue
      seen.add(fileKey(folder, onNode))
      files.push({ folder, label: q.label, name: onNode, size: nodeSize(ctx, folder, onNode), how: 'on-node' })
      continue
    }
    const fromEntry = entry?.files.find((x) => x.folder === q.folder && satisfies(q, x.name))
    const locals = ctx.local.filter((f) => f.folder === q.folder && satisfies(q, f.name))
    const local = (fromEntry && locals.find((f) => baseName(f.name).toLowerCase() === baseName(fromEntry.name).toLowerCase())) ?? locals[0]
    const name = baseName(local?.name ?? fromEntry?.name ?? q.name ?? q.label)
    if (seen.has(fileKey(q.folder, name))) continue
    seen.add(fileKey(q.folder, name))
    const busy = activeFor(ctx.l.id, q.folder, name)?.id
    if (local) files.push({ folder: q.folder, label: q.label, name, size: local.size, how: 'copy', canDownload: !!sourceFor(ctx, q.folder, local.name, local), transferId: busy })
    else if (fromEntry) files.push({ folder: q.folder, label: q.label, name, size: fromEntry.size, how: 'download', canDownload: true, transferId: busy })
    else {
      unknown.push(q.label)
      files.push({ folder: q.folder, label: q.label, name, size: 0, how: 'none' })
    }
  }
  return totals({
    nodeId: ctx.l.id,
    recipeId: r.id,
    entryId: entry?.id,
    name: r.name,
    kind: r.kind,
    ready: files.every((f) => f.how === 'on-node'),
    onThisPc: recipeUnmet(r, ctx.localNames).length === 0,
    files,
    unknown,
    free: homeFree(ctx)
  })
}

/** Every file of a catalog entry (Models page → a download card, installed on a node). */
function entryPlan(ctx: Ctx, entryId: string): NodePlan {
  const entry = CATALOG.find((e) => e.id === entryId)
  if (!entry) throw new Error(`Unknown download ${entryId}`)
  const files: NodePlanFile[] = entry.files.map((x) => {
    const name = baseName(x.name)
    const onNode = (ctx.nodeNames[x.folder] ?? []).find((n) => baseName(n).toLowerCase() === name.toLowerCase())
    if (onNode) return { folder: x.folder, label: x.folder, name: onNode, size: nodeSize(ctx, x.folder, onNode) || x.size, how: 'on-node' }
    const local = ctx.local.find((f) => f.folder === x.folder && baseName(f.name).toLowerCase() === name.toLowerCase())
    const busy = activeFor(ctx.l.id, x.folder, name)?.id
    return local ? { folder: x.folder, label: x.folder, name, size: local.size, how: 'copy', canDownload: true, transferId: busy } : { folder: x.folder, label: x.folder, name, size: x.size, how: 'download', canDownload: true, transferId: busy }
  })
  const recipe = entry.recipes.map((id) => recipeById(id)).find(Boolean)
  return totals({
    nodeId: ctx.l.id,
    recipeId: '',
    entryId,
    name: entry.name,
    kind: recipe?.kind ?? '',
    ready: files.every((f) => f.how === 'on-node'),
    onThisPc: !!recipe && recipeUnmet(recipe, ctx.localNames).length === 0,
    files,
    unknown: [],
    free: homeFree(ctx)
  })
}

function rows(ctx: Ctx): NodeModelRow[] {
  const map = new Map<string, NodeModelRow>()
  for (const f of ctx.local) {
    const k = fileKey(f.folder, f.name)
    if (map.has(k)) continue
    map.set(k, { folder: f.folder, name: f.name, status: 'local', localSize: f.size, usedBy: usesOf(f.folder, f.name), downloadable: !!sourceFor(ctx, f.folder, f.name, f) })
  }
  const partials: PcModelFile[] = []
  for (const f of ctx.inv.files) {
    if (f.partial) {
      partials.push(f)
      continue
    }
    const k = fileKey(f.folder, f.name)
    const row = map.get(k)
    if (row?.status === 'local') {
      row.status = 'both'
      row.nodeName = f.name
      row.nodeSize = f.size
      row.differs = !!f.size && !!row.localSize && f.size !== row.localSize
    } else if (!row) map.set(k, { folder: f.folder, name: f.name, nodeName: f.name, status: 'node', nodeSize: f.size, usedBy: usesOf(f.folder, f.name) })
  }
  for (const p of partials) {
    const row = map.get(fileKey(p.folder, p.name))
    if (row && row.status === 'local') row.partial = p.size
  }
  return [...map.values()].sort((a, b) => a.folder.localeCompare(b.folder) || baseName(a.name).localeCompare(baseName(b.name)))
}

// ─── Actions ─────────────────────────────────────────────────────────────────

function link(nodeId: string): NodeLink {
  const l = linkOf(nodeId)
  if (!l) throw new Error('That PC is no longer linked')
  return l
}

async function view(nodeId: string, refresh: boolean): Promise<NodeModelsView> {
  const l = link(nodeId)
  const ctx = await context(l, refresh)
  return {
    nodeId,
    nodeName: l.rec.name,
    online: l.online,
    supported: ctx.supported,
    drives: ctx.inv.drives,
    rows: rows(ctx),
    features: RECIPES.map((r) => recipePlan(ctx, r)),
    transfers: transferList(nodeId),
    copySpeed: getNode(nodeId)?.copySpeed,
    at: ctx.inv.at
  }
}

async function plan(nodeId: string, recipeId: string, entryId?: string): Promise<NodePlan> {
  const ctx = await context(link(nodeId))
  if (recipeId) {
    const r = recipeById(recipeId)
    if (!r) throw new Error(`Unknown recipe ${recipeId}`)
    return recipePlan(ctx, r, entryId)
  }
  if (!entryId) throw new Error('Nothing to plan')
  return entryPlan(ctx, entryId)
}

/** A Civitai version's file, downloaded by the node with this PC's key (sent to civitai.com only). */
async function civitaiDownload(l: NodeLink, ctx: Ctx, req: NonNullable<NodeInstallRequest['civitai']>): Promise<ModelTransfer[]> {
  if (!ctx.supported) throw new Error(`Update Stitch on ${l.rec.name} to download models there`)
  if (!civitaiKey()) throw new Error(NEED_KEY)
  const { raw: model } = await getModel(req.modelId)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const version = (model.modelVersions ?? []).find((v: any) => v.id === req.versionId) ?? (await getVersion(req.versionId))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const files: any[] = version?.files ?? []
  const file = req.fileId ? files.find((f) => f.id === req.fileId) : (files.find((f) => f.primary) ?? files.find((f) => f.type === 'Model') ?? files[0])
  if (!file?.downloadUrl) throw new Error('This version has no downloadable file.')
  const folder = req.folder || folderForCivitai(model.type, version?.baseModel, file.type)
  if (!folder) throw new Error(`Stitch doesn't know where ${model.type} models go. Pick a folder first.`)
  const name = String(file.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  if ((ctx.nodeNames[folder] ?? []).some((n) => baseName(n).toLowerCase() === name.toLowerCase())) throw new Error(`${name} is already in ${l.rec.name}'s ${folderLabel(folder)}`)
  if (activeFor(l.id, folder, name)) throw new Error(`${name} is already on its way to ${l.rec.name}`)
  const size = Math.round(Number(file.sizeKB ?? 0) * 1024)
  const free = homeFree(ctx)
  if (free !== undefined && size > free - SPARE) throw new Error(`${l.rec.name} has ${gb(free)} free on its models drive — not enough for ${gb(size)}.`)
  const sha = typeof file.hashes?.SHA256 === 'string' ? String(file.hashes.SHA256).toLowerCase() : undefined
  // Civitai's sizeKB is rounded: only the hash is checked.
  const t: Transfer = { id: nanoid(8), nodeId: l.id, kind: 'download', folder, name, total: size, done: 0, state: 'queued', startedAt: Date.now(), url: String(file.downloadUrl), auth: 'civitai', sha256: sha, attempts: 0 }
  transfers.set(t.id, t)
  void startDl(l, t, true)
  changed()
  return [pub(t)]
}

async function install(nodeId: string, req: NodeInstallRequest): Promise<ModelTransfer[]> {
  const l = link(nodeId)
  if (!l.online) throw new Error(`${l.rec.name} is offline`)
  const ctx = await context(l, true)
  if (req.civitai) return civitaiDownload(l, ctx, req.civitai)
  let items: { folder: string; name: string; how: 'copy' | 'download' }[]
  const recipeId = req.recipeId || undefined
  if (req.files?.length) items = req.files
  else {
    let p: NodePlan
    if (req.recipeId) {
      const r = recipeById(req.recipeId)
      if (!r) throw new Error(`Unknown recipe ${req.recipeId}`)
      p = recipePlan(ctx, r, req.entryId)
    } else if (req.entryId) p = entryPlan(ctx, req.entryId)
    else throw new Error('Nothing to install')
    items = p.files
      .filter((f) => (f.how === 'copy' || f.how === 'download') && !f.transferId)
      .map((f) => ({ folder: f.folder, name: f.name, how: req.download && f.canDownload ? 'download' : (f.how as 'copy' | 'download') }))
    if (!items.length && p.unknown.length) throw new Error(`Stitch has no file or download source for: ${p.unknown.join(', ')}. Put it on this PC first (Models → Civitai), then copy it over.`)
  }
  // Resolve every item first, so nothing starts when one of them can't.
  const jobs: (() => Transfer)[] = []
  let need = 0
  for (const it of items) {
    if (activeFor(nodeId, it.folder, it.name)) continue
    const local = ctx.local.find((f) => f.folder === it.folder && baseName(f.name).toLowerCase() === baseName(it.name).toLowerCase())
    const name = baseName(local?.name ?? it.name)
    if (it.how === 'copy') {
      if (!local) throw new Error(`${name} isn't on this PC`)
      need += local.size
      jobs.push(() => {
        const t: Transfer = { id: nanoid(8), nodeId, kind: 'copy', folder: it.folder, name, total: local.size, done: 0, state: 'queued', startedAt: Date.now(), recipeId, src: local.path, mtime: local.mtime, attempts: 0 }
        transfers.set(t.id, t)
        return t
      })
    } else {
      if (!ctx.supported) throw new Error(`Update Stitch on ${l.rec.name} to download models there — or copy them from this PC`)
      const src = sourceFor(ctx, it.folder, it.name, local)
      if (!src) throw new Error(`Stitch doesn't know where to download ${name} from — copy it from this PC instead`)
      need += src.size ?? local?.size ?? 0
      jobs.push(() => {
        const t: Transfer = { id: nanoid(8), nodeId, kind: 'download', folder: it.folder, name, total: src.size ?? 0, done: 0, state: 'queued', startedAt: Date.now(), recipeId, url: src.url, auth: src.auth, sha256: src.sha256, attempts: 0 }
        transfers.set(t.id, t)
        void startDl(l, t)
        return t
      })
    }
  }
  const free = homeFree(ctx)
  if (free !== undefined && need > 0 && need > free - SPARE) throw new Error(`${l.rec.name} has ${gb(free)} free on its models drive — not enough for ${gb(need)}. Free some space there first (remove models it doesn't need).`)
  const started = jobs.map((j) => j())
  pumpCopies()
  changed()
  return started.map(pub)
}

async function remove(nodeId: string, folder: string, name: string): Promise<void> {
  const l = link(nodeId)
  if (!l.online) throw new Error(`${l.rec.name} is offline`)
  if (activeFor(nodeId, folder, name)) throw new Error('That file is still being transferred — cancel the transfer first')
  try {
    await l.call('models.remove', { folder, name }, 60_000)
  } catch (err) {
    if (/Unknown request/i.test(errText(err))) throw new Error(`Update Stitch on ${l.rec.name} to remove models from here`)
    throw err
  }
  nodeFilesChanged(nodeId)
}

function cancelTransfer(id: string): void {
  const t = transfers.get(id)
  if (!t || terminal(t)) return
  t.canceled = true
  const l = linkOf(t.nodeId)
  if (t.kind === 'copy' || t.kind === 'fetch') {
    if (t.abort) return t.abort()
    if (t.kind === 'fetch') return finish(t, 'canceled')
    finish(t, 'canceled')
    if (t.done > 0 && l?.online) void l.call('models.dropPart', { folder: t.folder, name: t.name }).catch(() => {})
  } else {
    if (t.dlId && l?.online) void l.call('models.cancel', { id: t.dlId }).catch(() => {})
    finish(t, 'canceled')
  }
}

function retryTransfer(id: string): void {
  const t = transfers.get(id)
  if (!t || t.state === 'running' || t.state === 'queued' || t.state === 'done') return
  const l = link(t.nodeId)
  Object.assign(t, { state: 'queued', attempts: 0, canceled: false, error: undefined, note: undefined, finishedAt: undefined, notBefore: undefined, dlId: undefined })
  if (t.kind === 'copy' || t.kind === 'fetch') pumpCopies()
  else void startDl(l, t)
  changed()
}

async function fixJob(jobId: string, how: 'install' | 'here'): Promise<void> {
  const j = listJobs().find((x) => x.id === jobId)
  if (!j || j.status !== 'queued') throw new Error('That job is no longer waiting')
  if (how === 'here') {
    if (!allInstances().some((i) => i.online && i.connector.enabled && !i.connector.node)) throw new Error('No ComfyUI is running on this PC — start one under Settings → GPUs')
    runHere(jobId)
    return
  }
  const c = j.missing ? db('connectors').get(j.missing.connectorId) : null
  const nodeId = c?.category === 'comfy' ? c.node?.node : undefined
  if (!nodeId) throw new Error("This job isn't waiting for a linked PC")
  const ctx = await context(link(nodeId), true)
  const recipe = recipeById(j.recipeId)
  // The recipe's files, then the ones the job picked itself (its LoRAs, a chosen checkpoint…).
  const own = jobFiles(j)
    .filter((f) => !(ctx.nodeNames[f.folder] ?? []).some((n) => baseName(n).toLowerCase() === baseName(f.name).toLowerCase()))
    .map((f) => ({ folder: f.folder, name: baseName(f.name), how: (ctx.local.some((x) => x.folder === f.folder && baseName(x.name).toLowerCase() === baseName(f.name).toLowerCase()) ? 'copy' : 'download') as 'copy' | 'download' }))
  const needsRecipe = !!recipe && !recipePlan(ctx, recipe).ready
  if (!needsRecipe && !own.length) return nodeFilesChanged(nodeId)
  if (needsRecipe) await install(nodeId, { recipeId: j.recipeId })
  if (own.length) await install(nodeId, { files: own })
}

// ─── Link events (from cluster/index.ts) ─────────────────────────────────────

/** A node pushed its file names or download progress. */
export function modelsPush(l: NodeLink, msg: { t: string; [k: string]: unknown }): void {
  if (msg.t === 'models') nodeFilesChanged(l.id)
  else if (msg.t === 'dl' && Array.isArray(msg.downloads)) {
    for (const d of msg.downloads as NodeDl[]) {
      const t = [...transfers.values()].find((x) => x.nodeId === l.id && x.dlId === d.id)
      if (t) applyDl(l.id, t, d)
    }
  }
}

/** A node (re)connected: resume what waited for it, re-sync its downloads. */
export function modelsOnline(l: NodeLink): void {
  nodeFilesChanged(l.id)
  const mine = [...transfers.values()].filter((t) => t.nodeId === l.id && !terminal(t))
  if (!mine.length) return
  for (const t of mine) if (t.kind === 'copy' && t.state === 'paused') t.state = 'queued'
  pumpCopies()
  const dls = mine.filter((t) => t.kind === 'download')
  if (!dls.length) return
  void l
    .call<NodeDl[]>('models.downloads')
    .catch(() => [] as NodeDl[])
    .then((list) => {
      for (const t of dls) {
        const d = t.dlId ? list.find((x) => x.id === t.dlId) : undefined
        if (d) applyDl(l.id, t, d)
        // The node restarted (its download is gone) or it waited for the node: ask again — it resumes from its part.
        else void startDl(l, t)
      }
    })
}

/** A node was unlinked: its transfers stop. */
export function modelsForget(nodeId: string): void {
  for (const t of transfers.values()) if (t.nodeId === nodeId && !terminal(t)) cancelTransfer(t.id)
  invs.delete(nodeId)
}

// ─── Availability where the job runs (pickers) ───────────────────────────────

const LOCAL_ONLY = (recipeId: string): RunAvailability => ({ recipeId, local: true, ready: true, on: [], files: [], copyBytes: 0, downloadBytes: 0, here: false, canDownload: false })

/**
 * A recipe plus the files a job picked, on the system that will run it: ready, or the linked PC that lacks
 * something and how each missing file can get there (copy from this PC / download there / nowhere).
 */
async function availability(req: { recipeId: string; files?: { folder: string; name: string }[] }): Promise<RunAvailability> {
  const r = recipeById(req.recipeId)
  if (!r) return LOCAL_ONLY(req.recipeId)
  const targets = targetsFor(r.kind)
  if (!targets.some((t) => t.node)) return LOCAL_ONLY(req.recipeId)
  const chosen = (req.files ?? []).filter((f) => f && typeof f.name === 'string' && f.name && typeof f.folder === 'string' && f.folder in LAYOUT && MODEL_EXT.test(f.name))
  const lacks = (t: Target): number => recipeUnmet(r, t.models).length + chosen.filter((f) => !holds(t.models, f.folder, f.name)).length
  const here = hereCan(r, chosen)
  const ready = targets.filter((t) => lacks(t) === 0)
  if (ready.length) return { ...LOCAL_ONLY(req.recipeId), local: false, on: [...new Set(ready.map((t) => t.node?.name ?? 'This PC'))], here }
  const fix = nodeToFix(targets, lacks)!
  const l = linkOf(fix.node!.id)
  if (!l) return { ...LOCAL_ONLY(req.recipeId), local: false, ready: false, node: { id: fix.node!.id, name: fix.node!.name, online: false }, here }
  const ctx = await liteContext(l, fix.models)
  const files = recipePlan(ctx, r).files.filter((f) => f.how !== 'on-node')
  for (const f of chosen) {
    if (holds(fix.models, f.folder, f.name)) continue
    const name = baseName(f.name)
    if (files.some((x) => fileKey(x.folder, x.name) === fileKey(f.folder, name))) continue
    const local = ctx.local.find((x) => x.folder === f.folder && baseName(x.name).toLowerCase() === name.toLowerCase())
    const src = sourceFor(ctx, f.folder, name, local)
    files.push({ folder: f.folder, label: folderLabel(f.folder), name, size: local?.size ?? src?.size ?? 0, how: local ? 'copy' : src ? 'download' : 'none', canDownload: !!src, transferId: activeFor(l.id, f.folder, name)?.id })
  }
  const copyBytes = files.filter((f) => f.how === 'copy').reduce((n, f) => n + f.size, 0)
  const downloadBytes = files.filter((f) => f.how === 'download').reduce((n, f) => n + f.size, 0)
  const speed = getNode(l.id)?.copySpeed
  return {
    recipeId: r.id,
    local: false,
    ready: false,
    on: [],
    node: { id: l.id, name: l.rec.name, online: l.online },
    files,
    copyBytes,
    downloadBytes,
    copyEta: speed && copyBytes ? copyBytes / speed : undefined,
    here,
    canDownload: ctx.supported
  }
}

export function registerClusterModels(get: (id: string) => NodeLink | undefined): void {
  linkOf = get
  setWhereNodes((id) => {
    const l = get(id)
    return l ? { name: l.rec.name, online: l.online, models: l.models } : undefined
  })
  setRunInfo(recipeRuns)
  handle('cluster:availability', (req) => availability(req))
  handle('cluster:nodeModels', (nodeId, refresh) => view(nodeId, !!refresh))
  handle('cluster:nodePlan', (nodeId, recipeId, entryId) => plan(nodeId, recipeId, entryId))
  handle('cluster:nodeInstall', (nodeId, req) => install(nodeId, req))
  handle('cluster:nodeRemove', (nodeId, folder, name) => remove(nodeId, folder, name))
  handle('cluster:transfers', () => transferList())
  handle('cluster:cancelTransfer', (id) => cancelTransfer(id))
  handle('cluster:retryTransfer', (id) => retryTransfer(id))
  handle('cluster:fixJob', (jobId, how) => fixJob(jobId, how))
}
