// Content sync, the main's side (Settings → Computers → a linked PC → Sync content): this PC runs every round with each
// node it syncs with. A round compares what changed on either side since the last one (everything after a restart or
// on the first sync), decides per document (`@shared/cluster-sync decide`), moves the files documents point at
// (resumable, both ways), then the documents, and keeps what both now hold as the base for the next round. Model files
// sync in sync/models.ts. Each node's state is kept in <userData>/data/sync/<node id>.json.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseAfter, countKind, decide, tokensIn, type SyncChoice, type SyncCounts, type SyncPreview, type SyncSide, type SyncView } from '@shared/cluster-sync'
import type { GpuTarget, GpuWorkload, NodeGpu } from '@shared/types'
import { emit } from '../../ipc'
import { dataDir } from '../../store'
import { getSettings, onSettingsChanged, updateSettings } from '../../settings'
import { riskyPoint } from '../../services/backups'
import { applyGpuLayout } from '../../services/comfy'
import { scanModelFiles } from '../inventory'
import type { NodeLink } from '../link'
import { applyDocs, changesSince, fileFor, getDocs, liveJobIds, manifest, onSyncChange, placeFor, removeDocs, sizeOf, splitKey, statOf, watchSyncChanges, type Delta, type Stat } from './local'
import { modelSyncPending, modelSyncRound, forgetModelSync } from './models'

export interface Journal {
  on: boolean
  choice?: SyncChoice
  /** The first sync went through (from then on, three-way with the base). */
  firstDone: boolean
  since?: number
  localEpoch?: string
  localSeq?: number
  remoteEpoch?: string
  remoteSeq?: number
  /** Document key → hash both held at the last sync. */
  base: Record<string, string>
  /** Documents the first sync decided but didn't get to (files left for the next round): the way the choice sent them. */
  pending?: Record<string, 'push' | 'pull'>
  /** Model files sync too (default on). */
  models?: boolean
  /** Model files both had at the last model sync (`modelKey`). */
  modelBase: string[]
  /** This node's GPUs were put in the GPU layout when sync started (once — the user may take them out again). */
  gpusJoined?: boolean
  docsSent: number
  docsGot: number
  filesSent: number
  filesGot: number
  bytesSent: number
  bytesGot: number
  conflicts: number
  lastAt?: number
}

interface Run {
  busy: boolean
  again: boolean
  timer: NodeJS.Timeout | null
  phase: SyncView['phase']
  activity?: string
  error?: string
  filesPending: number
  bytesPending: number
  /** Documents that wait for their renders (or a file that didn't come): looked at again every round. */
  deferred: Set<string>
  held: number
  notes: string[]
}

let linkOf: (id: string) => NodeLink | undefined = () => undefined
let allLinks: () => NodeLink[] = () => []

const journals = new Map<string, Journal>()
const runs = new Map<string, Run>()

const dir = (): string => {
  const d = join(dataDir(), 'sync')
  mkdirSync(d, { recursive: true })
  return d
}
const fileOf = (id: string): string => join(dir(), `${id.replace(/[^\w-]/g, '_')}.json`)

const fresh = (): Journal => ({ on: false, firstDone: false, base: {}, modelBase: [], docsSent: 0, docsGot: 0, filesSent: 0, filesGot: 0, bytesSent: 0, bytesGot: 0, conflicts: 0 })

export function journal(id: string): Journal {
  let j = journals.get(id)
  if (j) return j
  try {
    if (existsSync(fileOf(id))) j = { ...fresh(), ...(JSON.parse(readFileSync(fileOf(id), 'utf8')) as Partial<Journal>) }
  } catch (err) {
    console.warn(`[sync] ${id}: couldn’t read its sync state:`, err)
  }
  j ??= fresh()
  journals.set(id, j)
  return j
}

const saveTimers = new Map<string, NodeJS.Timeout>()
export function saveJournal(id: string, now = false): void {
  const write = (): void => {
    saveTimers.delete(id)
    const j = journals.get(id)
    if (!j) return
    try {
      const tmp = `${fileOf(id)}.tmp`
      writeFileSync(tmp, JSON.stringify(j))
      renameSync(tmp, fileOf(id))
    } catch (err) {
      console.warn(`[sync] ${id}: couldn’t save its sync state:`, err)
    }
  }
  if (now) {
    clearTimeout(saveTimers.get(id))
    write()
  } else if (!saveTimers.has(id)) saveTimers.set(id, setTimeout(write, 1500))
}

function run(id: string): Run {
  let r = runs.get(id)
  if (!r) runs.set(id, (r = { busy: false, again: false, timer: null, phase: 'idle', filesPending: 0, bytesPending: 0, deferred: new Set(), held: 0, notes: [] }))
  return r
}

// ─── Status ──────────────────────────────────────────────────────────────────

let emitTimer: NodeJS.Timeout | null = null
export function syncChanged(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    emit('cluster:sync', syncViews())
  }, 400)
}

export function syncViews(): SyncView[] {
  return allLinks().map((l) => {
    const j = journal(l.id)
    const r = run(l.id)
    return {
      peerId: l.id,
      peerName: l.rec.name,
      on: j.on,
      choice: j.choice,
      phase: !j.on ? 'off' : !l.online ? 'waiting' : r.error ? 'error' : r.busy ? (j.firstDone ? 'working' : 'first') : !j.firstDone ? 'first' : 'idle',
      activity: r.busy ? r.activity : undefined,
      error: j.on ? r.error : undefined,
      lastAt: j.lastAt,
      docsSent: j.docsSent,
      docsGot: j.docsGot,
      filesSent: j.filesSent,
      filesGot: j.filesGot,
      bytesSent: j.bytesSent,
      bytesGot: j.bytesGot,
      filesPending: r.filesPending,
      bytesPending: r.bytesPending,
      models: j.models !== false,
      modelsPending: modelSyncPending(l.id),
      held: r.held,
      conflicts: j.conflicts,
      notes: r.notes
    }
  })
}

// ─── Rounds ──────────────────────────────────────────────────────────────────

/** Files moved per round at most (the rest wait for the next one, which starts at once). */
const ROUND_BYTES = 1024 ** 3
const BATCH = 150
const FILE_COPIES = 3

const side = (s: Stat | null | undefined): SyncSide | null => (s ? { hash: s.hash, at: s.at } : null)
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Run `fn` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++])
    })
  )
}

export function scheduleSync(id: string, delay = 1200): void {
  const j = journal(id)
  const l = linkOf(id)
  if (!j.on || !l?.online) return
  const r = run(id)
  if (r.busy) {
    r.again = true
    return
  }
  if (r.timer) return
  r.timer = setTimeout(() => {
    r.timer = null
    void syncRound(id)
  }, delay)
}

async function syncRound(id: string): Promise<void> {
  const l = linkOf(id)
  const j = journal(id)
  const r = run(id)
  if (!l?.online || !j.on || r.busy) return
  r.busy = true
  r.again = false
  r.notes = []
  syncChanged()
  try {
    await docsRound(l, j, r)
    r.error = undefined
    j.lastAt = Date.now()
    if (j.models !== false) {
      r.activity = 'Comparing model files'
      syncChanged()
      const note = await modelSyncRound(l, j).catch((err) => `Model files: ${errText(err)}`)
      if (note) r.notes.push(note)
    }
  } catch (err) {
    r.error = errText(err)
    console.warn(`[sync] ${l.rec.name}: ${r.error}`)
  } finally {
    r.busy = false
    r.activity = undefined
    r.filesPending = 0
    r.bytesPending = 0
    saveJournal(id)
    syncChanged()
    if (r.again) scheduleSync(id, 300)
  }
}

interface Item {
  k: string
  L: Stat | null
  R: Stat | null
  conflict?: boolean
}

async function docsRound(l: NodeLink, j: Journal, r: Run): Promise<void> {
  const first = !j.firstDone
  r.activity = 'Looking for changes'
  syncChanged()
  const live = liveJobIds()
  const local = changesSince(j.localEpoch, j.localSeq)
  const remote = await l.call<Delta>('sync.changes', { epoch: j.remoteEpoch, since: j.remoteSeq }, 60_000)
  let keys: string[]
  let lstat: (k: string) => Stat | null
  let rstat: (k: string) => Stat | null
  if (first || local.full || remote.full) {
    r.activity = first ? 'Reading both PCs’ content' : 'Comparing everything'
    syncChanged()
    const rm = await l.call<Record<string, Stat>>('sync.manifest', {}, 300_000)
    const lm = manifest()
    keys = [...new Set([...Object.keys(lm), ...Object.keys(rm), ...Object.keys(j.base)])]
    lstat = (k) => lm[k] ?? null
    rstat = (k) => rm[k] ?? null
  } else {
    keys = [...new Set([...local.keys, ...remote.keys, ...r.deferred])]
    if (!keys.length) {
      markDone(j, local, remote, first)
      return
    }
    const rs: Record<string, Stat | null> = {}
    for (let i = 0; i < keys.length; i += 5000) Object.assign(rs, await l.call<Record<string, Stat | null>>('sync.stat', { keys: keys.slice(i, i + 5000) }, 120_000))
    lstat = (k) => statOf(k, live)
    rstat = (k) => rs[k] ?? null
  }

  r.deferred.clear()
  let held = 0
  const plan: Record<'push' | 'pull' | 'removeLocal' | 'removeRemote', Item[]> = { push: [], pull: [], removeLocal: [], removeRemote: [] }
  for (const k of keys) {
    const L = lstat(k)
    const R = rstat(k)
    if (L?.held || R?.held) {
      r.deferred.add(k)
      held++
      continue
    }
    let d = decide(j.base[k], side(L), side(R), first ? j.choice : undefined)
    // The first sync's choice still holds for what it didn't get to.
    const forced = j.pending?.[k]
    if (forced && j.base[k] === undefined && d.action !== 'none' && (forced === 'push' ? L : R)) d = { action: forced }
    if (d.action === 'none') {
      const b = baseAfter('none', side(L), side(R))
      if (b) j.base[k] = b
      else delete j.base[k]
      if (j.pending) delete j.pending[k]
      continue
    }
    plan[d.action].push({ k, L, R, conflict: d.conflict })
  }
  r.held = held

  // Deletes first (into each PC's Trash).
  if (plan.removeRemote.length) {
    r.activity = `Removing ${plan.removeRemote.length} on ${l.rec.name}`
    syncChanged()
    for (let i = 0; i < plan.removeRemote.length; i += 500) {
      const chunk = plan.removeRemote.slice(i, i + 500).map((x) => x.k)
      const done = await l.call<string[]>('sync.remove', { keys: chunk }, 120_000)
      for (const k of done) delete j.base[k]
    }
  }
  if (plan.removeLocal.length) {
    r.activity = `Removing ${plan.removeLocal.length} here`
    syncChanged()
    for (const k of removeDocs(plan.removeLocal.map((x) => x.k), l.rec.name)) delete j.base[k]
  }

  let budget = ROUND_BYTES
  const left = (): boolean => budget > 0

  // The node's documents here: their files first, then them.
  for (let i = 0; i < plan.pull.length; i += BATCH) {
    if (!left()) {
      for (const x of plan.pull.slice(i)) r.deferred.add(x.k)
      r.again = true
      break
    }
    const chunk = plan.pull.slice(i, i + BATCH)
    r.activity = `Getting ${plan.pull.length - i} from ${l.rec.name}`
    syncChanged()
    const docs = await l.call<{ key: string; doc: unknown; at: number }[]>('sync.get', { keys: chunk.map((x) => x.k) }, 300_000)
    const want = new Map<string, string>()
    for (const d of docs) for (const t of tokensIn(d.doc)) if (!fileFor(t) && placeFor(t)) want.set(t, placeFor(t)!)
    const failedFiles = new Set<string>()
    if (want.size) {
      const sizes = await l.call<{ t: string; size: number | null }[]>('sync.files', { tokens: [...want.keys()] }, 60_000)
      const there = sizes.filter((s) => s.size !== null)
      r.filesPending = there.length
      r.bytesPending = there.reduce((n, s) => n + (s.size ?? 0), 0)
      syncChanged()
      await pool(there, FILE_COPIES, async (s) => {
        try {
          const n = await l.getSyncFile(s.t, want.get(s.t)!, (b) => {
            j.bytesGot += b
            r.bytesPending = Math.max(0, r.bytesPending - b)
            budget -= b
            syncChanged()
          })
          j.filesGot++
          void n
        } catch (err) {
          failedFiles.add(s.t)
          console.warn(`[sync] ${l.rec.name}: file ${s.t}: ${errText(err)}`)
        } finally {
          r.filesPending = Math.max(0, r.filesPending - 1)
        }
      })
    }
    const items = docs
      .filter((d) => {
        // A file that didn't come (the link dropped): the document waits for the next round.
        if (tokensIn(d.doc).some((t) => failedFiles.has(t))) {
          r.deferred.add(d.key)
          return false
        }
        return true
      })
      .map((d) => ({ key: d.key, doc: d.doc, at: d.at, keepOld: !!chunk.find((x) => x.k === d.key)?.conflict }))
    const res = applyDocs(items, l.rec.name)
    for (const k of res.ok) {
      const s = statOf(k)
      if (s) j.base[k] = s.hash
      if (j.pending) delete j.pending[k]
      j.docsGot++
    }
    j.conflicts += res.kept.length
    for (const f of res.failed) console.warn(`[sync] ${l.rec.name}: couldn’t keep ${f.key.replace('\u0000', '/')}: ${f.error}`)
    // Gone there meanwhile: the next round sees it.
    for (const x of chunk) if (!docs.some((d) => d.key === x.k)) r.deferred.add(x.k)
  }

  // This PC's documents there: their files first, then them.
  for (let i = 0; i < plan.push.length; i += BATCH) {
    if (!left()) {
      for (const x of plan.push.slice(i)) r.deferred.add(x.k)
      r.again = true
      break
    }
    const chunk = plan.push.slice(i, i + BATCH)
    r.activity = `Sending ${plan.push.length - i} to ${l.rec.name}`
    syncChanged()
    const docs = getDocs(chunk.map((x) => x.k))
    const files = new Map<string, { path: string; size: number }>()
    for (const d of docs)
      for (const t of tokensIn(d.doc)) {
        const p = fileFor(t)
        const size = p ? sizeOf(p) : null
        if (p && size !== null) files.set(t, { path: p, size })
      }
    const failedFiles = new Set<string>()
    if (files.size) {
      const need = await l.call<{ t: string; offset: number }[]>('sync.need', { files: [...files].map(([t, f]) => ({ t, size: f.size })) }, 60_000)
      r.filesPending = need.length
      r.bytesPending = need.reduce((n, x) => n + (files.get(x.t)!.size - x.offset), 0)
      syncChanged()
      await pool(need, FILE_COPIES, async (x) => {
        const f = files.get(x.t)!
        let sent = 0
        try {
          const put = l.putSyncFile({ token: x.t, path: f.path, size: f.size, offset: Math.min(x.offset, f.size) }, (n) => {
            const b = n - sent
            sent = n
            j.bytesSent += b
            budget -= b
            r.bytesPending = Math.max(0, r.bytesPending - b)
            syncChanged()
          })
          await put.done
          j.filesSent++
        } catch (err) {
          failedFiles.add(x.t)
          console.warn(`[sync] ${l.rec.name}: sending ${x.t}: ${errText(err)}`)
        } finally {
          r.filesPending = Math.max(0, r.filesPending - 1)
        }
      })
    }
    const items = docs
      .filter((d) => {
        if (tokensIn(d.doc).some((t) => failedFiles.has(t))) {
          r.deferred.add(d.key)
          return false
        }
        return true
      })
      .map((d) => ({ key: d.key, doc: d.doc, at: d.at, keepOld: !!chunk.find((x) => x.k === d.key)?.conflict }))
    if (!items.length) continue
    const res = await l.call<{ ok: string[]; failed: { key: string; error: string }[]; kept?: string[] }>('sync.apply', { items }, 300_000)
    for (const k of res.ok) {
      const s = statOf(k)
      if (s) j.base[k] = s.hash
      if (j.pending) delete j.pending[k]
      j.docsSent++
    }
    j.conflicts += res.kept?.length ?? 0
    for (const f of res.failed) {
      r.deferred.add(f.key)
      console.warn(`[sync] ${l.rec.name}: it couldn’t keep ${f.key.replace('\u0000', '/')}: ${f.error}`)
    }
  }

  // What the first sync decided but didn't finish keeps its direction (`pending`); from now on rounds are three-way.
  if (first) {
    j.pending = {}
    for (const x of plan.push) if (r.deferred.has(x.k)) j.pending[x.k] = 'push'
    for (const x of plan.pull) if (r.deferred.has(x.k)) j.pending[x.k] = 'pull'
  }
  markDone(j, local, remote, first)
}

function markDone(j: Journal, local: Delta, remote: Delta, firstDone: boolean): void {
  j.localEpoch = local.epoch
  j.localSeq = local.seq
  j.remoteEpoch = remote.epoch
  j.remoteSeq = remote.seq
  if (firstDone) j.firstDone = true
}

// ─── Starting, stopping, previewing ──────────────────────────────────────────

function onlineLink(id: string): NodeLink {
  const l = linkOf(id)
  if (!l) throw new Error('That PC is no longer linked')
  if (!l.online) throw new Error(`${l.rec.name} is offline — turn it on and open Stitch there first`)
  return l
}

export async function startSync(id: string, choice: SyncChoice, opts?: { models?: boolean }): Promise<SyncView> {
  if (choice !== 'main' && choice !== 'node' && choice !== 'merge') throw new Error('Choose whose content to keep')
  const l = onlineLink(id)
  await l.call('sync.hello', {}, 15_000).catch((err: Error) => {
    throw /Unknown request/.test(err.message) ? new Error(`Update Stitch on ${l.rec.name} first — its version can’t sync content`) : err
  })
  // A restore point first: the first sync may replace content here (and the node makes its own).
  if (choice === 'node') riskyPoint(`Before syncing with ${l.rec.name} (keeping its content)`)
  else riskyPoint(`Before syncing with ${l.rec.name}`)
  await l.call('sync.state', { on: true, choice }, 30_000)
  const prev = journal(id)
  const j: Journal = { ...fresh(), on: true, choice, since: Date.now(), models: typeof opts?.models === 'boolean' ? opts.models : prev.models, gpusJoined: prev.gpusJoined }
  journals.set(id, j)
  saveJournal(id, true)
  run(id).deferred.clear()
  run(id).error = undefined
  joinGpus(l, j)
  void pushGpuLayout(l)
  scheduleSync(id, 100)
  syncChanged()
  return syncViews().find((v) => v.peerId === id)!
}

export async function stopSync(id: string): Promise<void> {
  const j = journal(id)
  j.on = false
  saveJournal(id, true)
  const l = linkOf(id)
  if (l?.online) {
    await l.call('sync.state', { on: false }, 15_000).catch(() => {})
    await l.call('gpu.managed', { by: null }, 15_000).catch(() => {})
  }
  run(id).error = undefined
  syncChanged()
}

export function setModelSync(id: string, on: boolean): void {
  const j = journal(id)
  j.models = on
  if (!on) forgetModelSync(id)
  saveJournal(id, true)
  if (on) scheduleSync(id, 200)
  syncChanged()
}

export function syncNow(id: string): void {
  onlineLink(id)
  run(id).error = undefined
  scheduleSync(id, 0)
}

function emptyCounts(): SyncCounts {
  return { stories: 0, characters: 0, chats: 0, media: 0, songs: 0, other: 0, models: 0, modelBytes: 0 }
}

/** What each PC holds, to choose whose content the first sync keeps. */
export async function syncPreview(id: string): Promise<SyncPreview> {
  const l = onlineLink(id)
  const [rm, inv] = await Promise.all([
    l.call<Record<string, Stat>>('sync.manifest', {}, 300_000).catch((err: Error) => {
      throw /Unknown request/.test(err.message) ? new Error(`Update Stitch on ${l.rec.name} first — its version can’t sync content`) : err
    }),
    l.call<{ files: { size: number; partial?: boolean }[] }>('models.inventory', {}, 120_000).catch(() => ({ files: [] }))
  ])
  const lm = manifest()
  const local = emptyCounts()
  const remote = emptyCounts()
  let differ = 0
  let same = 0
  for (const [k, s] of Object.entries(lm)) {
    local[countKind(splitKey(k)[0])]++
    const o = rm[k]
    if (o) o.hash === s.hash ? same++ : differ++
  }
  for (const k of Object.keys(rm)) remote[countKind(splitKey(k)[0])]++
  const mine = await scanModelFiles()
  for (const f of mine) if (!f.partial) (local.models++, (local.modelBytes += f.size))
  for (const f of inv.files) if (!f.partial) (remote.models++, (remote.modelBytes += f.size))
  return { peerName: l.rec.name, local, remote, differ, same }
}

// ─── The GPU layout on every PC ──────────────────────────────────────────────

const WORKLOADS: GpuWorkload[] = ['image', 'video', 'audio', 'voice', '3d']
const isNode = (t: GpuTarget): t is NodeGpu => typeof t === 'object' && t !== null

/** Sync started: the node's GPUs join this PC's GPU layout (once; the user may take them out in Settings → GPUs). */
function joinGpus(l: NodeLink, j: Journal): void {
  if (j.gpusJoined) return
  const gpus = (l.hw?.gpus ?? []).filter((g) => g.shared !== false)
  if (!gpus.length) return
  const s = getSettings().gpu
  const remote = [...(s.remote ?? [])]
  for (const g of gpus) if (!remote.some((r) => r.node === l.id && r.gpu === g.index)) remote.push({ node: l.id, gpu: g.index })
  j.gpusJoined = true
  saveJournal(l.id, true)
  updateSettings({ gpu: { remote } })
  void applyGpuLayout().catch((err: Error) => console.warn('[sync] GPU layout:', err.message))
}

/** This PC's layout for the node's GPUs, sent to it: it uses the same (Settings → GPUs there shows it's set here). */
async function pushGpuLayout(l: NodeLink): Promise<void> {
  if (!journal(l.id).on || !l.online) return
  const s = getSettings().gpu
  const enabled = (s.remote ?? []).filter((r) => r.node === l.id).map((r) => r.gpu)
  const assign: Record<string, number | 'auto'> = {}
  for (const w of WORKLOADS) {
    const t = s.assign[w]
    assign[w] = isNode(t) && t.node === l.id ? t.gpu : 'auto'
  }
  await l.call('gpu.managed', { by: true, enabled, assign }, 60_000).catch((err: Error) => {
    if (!/Unknown request/.test(err.message)) console.warn(`[sync] ${l.rec.name}: GPU layout: ${err.message}`)
  })
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

/** A message from a node: it changed something (`sync`), or its user turned sync off / on there. */
export function syncPush(l: NodeLink, msg: { t: string; state?: unknown }): void {
  if (msg.t !== 'sync') return
  const r = run(l.id)
  if (msg.state === 'refused') {
    r.error = `Content sync was turned off on ${l.rec.name}`
    syncChanged()
    return
  }
  if (msg.state === 'allowed') r.error = undefined
  scheduleSync(l.id, msg.state ? 200 : 800)
}

/** A node came online: say we sync, send it the GPU layout, run a round. */
export function syncOnline(l: NodeLink): void {
  const j = journal(l.id)
  if (!j.on) return syncChanged()
  void l
    .call('sync.state', { on: true, choice: j.choice }, 30_000)
    .then(() => {
      run(l.id).error = undefined
      void pushGpuLayout(l)
      scheduleSync(l.id, 1500)
    })
    .catch((err: Error) => {
      run(l.id).error = /Unknown request/.test(err.message) ? `Update Stitch on ${l.rec.name} — its version can’t sync content` : err.message
      syncChanged()
    })
}

/** A node was unlinked: its sync state goes. */
export function syncForget(id: string): void {
  journals.delete(id)
  runs.delete(id)
  forgetModelSync(id)
  try {
    const f = fileOf(id)
    if (existsSync(f)) renameSync(f, `${f}.unlinked-${Date.now()}`)
  } catch {
    /* gone */
  }
  syncChanged()
}

export function initSyncEngine(get: (id: string) => NodeLink | undefined, list: () => NodeLink[]): void {
  linkOf = get
  allLinks = list
  watchSyncChanges()
  let localTimer: NodeJS.Timeout | null = null
  // A change here: every node in sync hears of it within a couple of seconds.
  onSyncChange(() => {
    if (localTimer || getSettings().cluster?.role !== 'main') return
    localTimer = setTimeout(() => {
      localTimer = null
      for (const l of allLinks()) scheduleSync(l.id, 0)
    }, 1500)
  })
  // The GPU layout changed here: nodes in sync get theirs.
  let gpuSig = JSON.stringify(getSettings().gpu)
  onSettingsChanged((s) => {
    const sig = JSON.stringify(s.gpu)
    if (sig === gpuSig) return
    gpuSig = sig
    for (const l of allLinks()) void pushGpuLayout(l)
  })
  // A safety net: changes that came in no other way (and documents that waited for their renders).
  setInterval(() => {
    for (const l of allLinks()) scheduleSync(l.id, 0)
  }, 2 * 60_000).unref?.()
}

export function flushSync(): void {
  for (const id of journals.keys()) saveJournal(id, true)
}
