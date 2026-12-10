// The Trash (`@shared/trash`): what people delete waits here until it's restored, deleted for good, or its time runs out
// (`settings.trash.keepDays`, 30). Model files never come here — `models/manager.ts deleteModel` deletes them at once.
//
// Three kinds of entry:
//   • moved — the documents leave their collection (everything that read them behaves as if they were deleted) and
//     wait in `<userData>/trash/<entry>.json.gz` (an adventure takes its memory bank along, a DAW project its versions);
//   • soft  — library media and songs stay in their collection, only marked (assets: hidden + `trashedAt`, so whatever
//     still points at one keeps working; songs: `trashedAt`, music's own trash), registered with `registerSoft`;
//   • files — folders that went with a document (a workspace's folder, a skill's), moved to `<userData>/trash/files/<entry>/`.
// Putting a document back by any route (an Undo toast's `db.put`, a restore point) restores the rest of its entry.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { app } from 'electron'
import { nanoid } from 'nanoid'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
import { TRASH_KEEP_DAYS, trashExpiry, trashLook, trashTrivial, type DbDeleteOpts, type TrashEntry, type TrashItemRef, type TrashMeta, type TrashTab } from '@shared/trash'
import { handle } from '../ipc'
import { getSettings, updateSettings } from '../settings'
import { db, onDelete, onPut } from '../store'

type AnyDoc = { id: ID } & Record<string, unknown>
interface Payload {
  items: { col: CollectionName; doc: AnyDoc }[]
}

/** How a soft collection's documents are marked, put back and deleted for good. */
export interface SoftHandler {
  isTrashed(doc: AnyDoc): boolean
  /**
   * Marking a document is how it goes to the Trash elsewhere (music's trash marks songs): a marked one without an
   * entry gets one. Off for library media — `trashAssets` writes its entry (with the file's size, "keep the files")
   * before it marks the asset.
   */
  marks?: boolean
  restore(id: ID): void
  /** 'used' = still in use somewhere: it stays (hidden) and goes once nothing uses it. */
  purge(id: ID, entry: TrashEntry): 'gone' | 'used'
}

const soft = new Map<CollectionName, SoftHandler>()
export function registerSoft(col: CollectionName, h: SoftHandler): void {
  soft.set(col, h)
}

const GROUP_MS = 30_000
const DAY = 86_400_000

const root = (): string => join(app.getPath('userData'), 'trash')
const payloadPath = (id: ID): string => join(root(), `${id}.json.gz`)
const filesDir = (id: ID): string => join(root(), 'files', id)

// ─── Index: which entry holds a document ─────────────────────────────────────

let index: Map<string, ID> | null = null
const key = (col: CollectionName, id: ID): string => `${col}:${id}`

function idx(): Map<string, ID> {
  if (!index) {
    index = new Map()
    for (const e of db('trash').list()) for (const it of e.items) index.set(key(it.col, it.id), e.id)
  }
  return index
}

export function entryOf(col: CollectionName, id: ID): TrashEntry | null {
  const e = idx().get(key(col, id))
  return e ? db('trash').get(e) : null
}

/** Is this document waiting in the Trash? */
export function inTrash(col: CollectionName, id: ID): boolean {
  return idx().has(key(col, id))
}

function indexEntry(e: TrashEntry): void {
  for (const it of e.items) idx().set(key(it.col, it.id), e.id)
}

function unindex(e: TrashEntry): void {
  for (const it of e.items) if (idx().get(key(it.col, it.id)) === e.id) idx().delete(key(it.col, it.id))
}

// ─── Saved copies and files ──────────────────────────────────────────────────

function readPayload(id: ID): Payload {
  try {
    return JSON.parse(gunzipSync(readFileSync(payloadPath(id))).toString('utf8')) as Payload
  } catch {
    return { items: [] }
  }
}

function writePayload(id: ID, p: Payload): number {
  mkdirSync(root(), { recursive: true })
  const gz = gzipSync(Buffer.from(JSON.stringify(p), 'utf8'))
  const tmp = `${payloadPath(id)}.tmp`
  writeFileSync(tmp, gz)
  renameSync(tmp, payloadPath(id))
  return gz.length
}

/** A folder's size (stops counting after many files — a workspace with node_modules). */
function sizeOf(p: string, budget = { n: 200_000 }): number {
  try {
    const st = statSync(p)
    if (!st.isDirectory()) return st.size
    let total = 0
    for (const name of readdirSync(p)) {
      if (--budget.n <= 0) break
      total += sizeOf(join(p, name), budget)
    }
    return total
  } catch {
    return 0
  }
}

function freeName(p: string): string {
  if (!existsSync(p)) return p
  const ext = extname(p)
  const stem = p.slice(0, p.length - ext.length)
  for (let i = 2; ; i++) if (!existsSync(`${stem} (${i})${ext}`)) return `${stem} (${i})${ext}`
}

/**
 * Move a file or folder into the trash: `<userData>/trash/files/<entry>/` on the same drive, else a `.stitch-trash`
 * folder next to it (moving gigabytes across drives would take ages). Fails loudly when it's in use.
 */
function stash(from: string, entryId: ID): string {
  const name = basename(from)
  const tryMove = (dir: string): string => {
    mkdirSync(dir, { recursive: true })
    const at = freeName(join(dir, name))
    renameSync(from, at)
    return at
  }
  try {
    return tryMove(filesDir(entryId))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EXDEV') return tryMove(join(dirname(from), '.stitch-trash', entryId))
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new Error(`${from} is in use by another program — close it and try again.`)
    throw err
  }
}

function dropFiles(e: TrashEntry): void {
  for (const f of e.files ?? []) {
    try {
      rmSync(f.at, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    } catch (err) {
      console.warn('[trash] couldn’t delete', f.at, err)
    }
    // The `.stitch-trash/<entry>` folder (and `.stitch-trash` when it's empty) go too.
    for (const dir of [dirname(f.at), dirname(dirname(f.at))]) {
      try {
        if (basename(dir) === '.stitch-trash' || basename(dirname(dir)) === '.stitch-trash' || dir.startsWith(join(root(), 'files'))) {
          if (existsSync(dir) && !readdirSync(dir).length) rmSync(dir, { recursive: true, force: true })
        }
      } catch {
        /* not empty / gone */
      }
    }
  }
}

// ─── Into the trash ──────────────────────────────────────────────────────────

/** Documents that go with one (and come back with it). */
function dependents(col: CollectionName, doc: AnyDoc): { col: CollectionName; doc: AnyDoc }[] {
  if (col === 'adventures') {
    const bank = db('storyMemory').get(doc.id)
    return bank ? [{ col: 'storyMemory', doc: bank as unknown as AnyDoc }] : []
  }
  if (col === 'dawProjects') {
    return db('dawVersions')
      .list()
      .filter((v) => v.projectId === doc.id)
      .map((v) => ({ col: 'dawVersions' as const, doc: v as unknown as AnyDoc }))
  }
  return []
}

const groups = new Map<string, { entry: ID; at: number }>()

/** Library media the documents point at (any string field that is an asset id). */
function assetIdsIn(docs: unknown[]): ID[] {
  const out = new Set<ID>()
  const assets = db('assets')
  const walk = (v: unknown, depth: number): void => {
    if (out.size >= 5000 || depth > 12) return
    if (typeof v === 'string') {
      if (v.length >= 6 && v.length <= 40 && !/[\s/\.:]/.test(v) && assets.get(v)) out.add(v)
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1)
  }
  for (const d of docs) walk(d, 0)
  return [...out]
}

/**
 * A document someone deleted: into the Trash when it's something people keep (`trashLook`), with what belongs to it.
 * Returns false when it isn't (the caller deletes it as before). `files` = folders to move in with it.
 */
export function trashDoc(col: CollectionName, id: ID, opts: DbDeleteOpts = {}, extra: { files?: string[]; by?: 'user' | 'app'; reason?: string } = {}): boolean {
  if (opts.forever) return false
  const doc = db(col).get(id) as AnyDoc | null
  if (!doc) return false
  const now = Date.now()
  for (const [k, g] of groups) if (now - g.at > GROUP_MS) groups.delete(k)
  const g = opts.group ? groups.get(opts.group) : undefined
  let entry = g ? db('trash').get(g.entry) : null
  const look = trashLook(col, doc)
  if (!entry && (!look || trashTrivial(col, doc))) return false

  const items = [{ col, doc }, ...dependents(col, doc)]
  const refs: TrashItemRef[] = items.map((x) => ({ col: x.col, id: x.doc.id }))
  const holds = assetIdsIn(items.map((x) => x.doc))
  if (entry) {
    const pay = readPayload(entry.id)
    pay.items.push(...items)
    const head = opts.group === key(col, id) && look
    const bytes = writePayload(entry.id, pay) + (entry.files ?? []).reduce((n, f) => n + sizeOf(f.at), 0)
    entry = {
      ...entry,
      ...(head ? { tab: look.tab, what: look.what, title: look.title, detail: look.detail, thumb: look.thumb ?? entry.thumb } : {}),
      items: head ? [...refs, ...entry.items] : [...entry.items, ...refs],
      bytes,
      meta: mergeMeta(entry.meta, opts.meta),
      holds: [...new Set([...(entry.holds ?? []), ...holds])]
    }
  } else {
    const eid = nanoid(10)
    entry = { id: eid, ...look!, items: refs, bytes: writePayload(eid, { items }), deletedAt: now, by: extra.by ?? 'user', ...(extra.reason ? { reason: extra.reason } : {}), ...(opts.meta ? { meta: opts.meta } : {}), ...(holds.length ? { holds } : {}) }
  }
  // Folders that go with it.
  for (const from of extra.files ?? []) {
    if (!existsSync(from)) continue
    const at = stash(from, entry.id)
    entry = { ...entry, files: [...(entry.files ?? []), { from, at }], bytes: entry.bytes + sizeOf(at) }
  }
  db('trash').put(entry)
  indexEntry(entry)
  groups.set(opts.group ?? key(col, id), { entry: entry.id, at: now })
  for (const x of items) db(x.col).delete(x.doc.id)
  return true
}

/**
 * A document's older version that lost to a newer edit (content sync between linked PCs: edited on both): kept in the
 * Trash as a copy under a new id, so restoring it brings it back beside the newer one instead of over it. Only for
 * documents people keep (`trashLook`); never library media or songs (a copy would share their file).
 */
export function trashCopy(col: CollectionName, doc: AnyDoc, reason: string): boolean {
  if (col === 'assets' || col === 'songs') return false
  const look = trashLook(col, doc)
  if (!look || trashTrivial(col, doc)) return false
  const copy = { ...doc, id: nanoid(12) }
  const eid = nanoid(10)
  const entry: TrashEntry = { id: eid, ...look, title: `${look.title} (older copy)`, items: [{ col, id: copy.id }], bytes: writePayload(eid, { items: [{ col, doc: copy }] }), deletedAt: Date.now(), by: 'app', reason }
  db('trash').put(entry)
  indexEntry(entry)
  return true
}

/** Folders with no document of their own (VoiceStudio's voices and projects): an entry that holds only them. */
export function trashFolders(look: Pick<TrashEntry, 'tab' | 'what' | 'title' | 'detail'>, paths: string[], by: 'user' | 'app' = 'user'): TrashEntry | null {
  const live = paths.filter((p) => existsSync(p))
  if (!live.length) return null
  const id = nanoid(10)
  let e: TrashEntry = { id, ...look, items: [], bytes: writePayload(id, { items: [] }), deletedAt: Date.now(), by }
  for (const from of live) {
    const at = stash(from, id)
    e = { ...e, files: [...(e.files ?? []), { from, at }], bytes: e.bytes + sizeOf(at) }
  }
  db('trash').put(e)
  return e
}

function mergeMeta(a: TrashMeta | undefined, b: TrashMeta | undefined): TrashMeta | undefined {
  if (!a) return b
  if (!b) return a
  return {
    cardLinks: [...(a.cardLinks ?? []), ...(b.cardLinks ?? [])],
    chatAgents: [...(a.chatAgents ?? []), ...(b.chatAgents ?? [])],
    workspaceAgents: [...(a.workspaceAgents ?? []), ...(b.workspaceAgents ?? [])],
    defaultWorkspace: a.defaultWorkspace || b.defaultWorkspace
  }
}

/** A soft entry: library media / a song marked as trashed in its own collection (the caller marks it). */
export function addSoft(col: CollectionName, doc: AnyDoc, o: { by?: 'user' | 'app'; reason?: string; keepFiles?: boolean; bytes?: number; at?: number } = {}): TrashEntry | null {
  const had = entryOf(col, doc.id)
  if (had) return had
  const look = trashLook(col, doc)
  if (!look) return null
  const e: TrashEntry = {
    id: nanoid(10),
    ...look,
    items: [{ col, id: doc.id }],
    soft: true,
    bytes: o.bytes ?? 0,
    deletedAt: o.at ?? Date.now(),
    by: o.by ?? 'user',
    ...(o.reason ? { reason: o.reason } : {}),
    ...(o.keepFiles ? { keepFiles: true } : {})
  }
  db('trash').put(e)
  indexEntry(e)
  return e
}

// ─── Out of it ───────────────────────────────────────────────────────────────

let restoring = 0

function dropEntry(e: TrashEntry): void {
  unindex(e)
  db('trash').delete(e.id)
  try {
    rmSync(payloadPath(e.id), { force: true })
  } catch {
    /* gone */
  }
}

/** Put an entry back (`except` = a document already put back by someone else). */
function restoreEntry(e: TrashEntry, except?: string): { restored: number; skipped: number; notes: string[] } {
  const notes: string[] = []
  let restored = 0
  let skipped = 0
  restoring++
  try {
    unindex(e)
    db('trash').delete(e.id)
    if (e.soft) {
      for (const it of e.items) {
        const h = soft.get(it.col)
        if (!h || !db(it.col).get(it.id)) {
          skipped++
          continue
        }
        h.restore(it.id)
        restored++
      }
      return { restored, skipped, notes }
    }
    const pay = readPayload(e.id)
    // Folders first: the documents may name where they ended up.
    const moved = new Map<string, string>()
    for (const f of e.files ?? []) {
      if (!existsSync(f.at)) {
        notes.push(`${basename(f.from)} wasn’t in the trash folder any more.`)
        continue
      }
      const to = freeName(f.from)
      try {
        mkdirSync(dirname(to), { recursive: true })
        renameSync(f.at, to)
        moved.set(f.from, to)
        if (to !== f.from) notes.push(`${basename(f.from)} came back as ${basename(to)} (the old name was taken).`)
        dropFiles({ ...e, files: [{ from: f.from, at: f.at }] })
      } catch (err) {
        notes.push(`Couldn’t move ${basename(f.from)} back: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const { col, doc } of pay.items) {
      if (except === key(col, doc.id)) {
        restored++
        continue
      }
      if (db(col).get(doc.id)) {
        skipped++
        continue
      }
      db(col).put(fixPaths(col, doc, moved) as never)
      restored++
    }
    relink(e)
    try {
      rmSync(payloadPath(e.id), { force: true })
    } catch {
      /* gone */
    }
    return { restored, skipped, notes }
  } finally {
    restoring--
  }
}

/** A restored folder that came back under another name: the document follows it. */
function fixPaths(col: CollectionName, doc: AnyDoc, moved: Map<string, string>): AnyDoc {
  if (!moved.size) return doc
  if (col === 'workspaces' && typeof doc.path === 'string' && moved.has(doc.path)) return { ...doc, path: moved.get(doc.path)! }
  if (col === 'skills' && typeof doc.dir === 'string') {
    for (const [from, to] of moved) if (basename(from) === doc.dir) return { ...doc, dir: basename(to) }
  }
  return doc
}

/** What its delete cut, tied again (only where nothing else took its place since). */
function relink(e: TrashEntry): void {
  const m = e.meta
  if (!m) return
  const head = e.items[0]
  for (const l of m.cardLinks ?? []) {
    const doc = db(l.kind).get(l.id)
    if (!doc?.cards.some((c) => c.id === l.cardId && !c.characterId)) continue
    db(l.kind).patch(l.id, { cards: doc.cards.map((c) => (c.id === l.cardId && !c.characterId ? { ...c, characterId: head.id, ...(l.cast ? { cast: true } : {}) } : c)) } as never)
  }
  for (const c of m.chatAgents ?? []) {
    const chat = db('chats').get(c.id)
    if (chat && (!chat.agent || chat.agent.agentId === 'stitch')) db('chats').patch(c.id, { agent: c.agent as CollectionMap['chats']['agent'] })
  }
  for (const a of m.workspaceAgents ?? []) {
    const agent = db('agents').get(a)
    if (agent && !agent.workspaceId) db('agents').patch(a, { workspaceId: head.id })
  }
  if (m.defaultWorkspace && !getSettings().agents?.workspace) updateSettings({ agents: { workspace: head.id } })
}

/** Delete an entry for good. 'used' = soft media still in use (it goes once nothing uses it). */
function purgeEntry(e: TrashEntry): 'gone' | 'used' {
  let used = false
  unindex(e)
  if (e.soft) {
    for (const it of e.items) {
      const h = soft.get(it.col)
      if (h && db(it.col).get(it.id) && h.purge(it.id, e) === 'used') used = true
    }
  }
  dropFiles(e)
  dropEntry(e)
  return used ? 'used' : 'gone'
}

function purgeMany(list: TrashEntry[]): { deleted: number; stillUsed: number } {
  let deleted = 0
  let stillUsed = 0
  for (const e of list) {
    try {
      if (purgeEntry(e) === 'used') stillUsed++
      deleted++
    } catch (err) {
      console.error('[trash] delete failed', e.id, err)
    }
  }
  return { deleted, stillUsed }
}

/** Entries past their time go for good. */
export function sweepTrash(): number {
  const keepDays = getSettings().trash?.keepDays ?? TRASH_KEEP_DAYS
  if (!(keepDays > 0)) return 0
  const now = Date.now()
  const due = db('trash')
    .list()
    .filter((e) => (trashExpiry(e, keepDays) ?? Infinity) <= now)
  return due.length ? purgeMany(due).deleted : 0
}

/** Entries whose documents went another way, and marked documents without an entry (a crash in between). */
function reconcile(): void {
  for (const e of db('trash').list()) {
    if (e.soft) {
      const live = e.items.filter((it) => {
        const d = db(it.col).get(it.id) as AnyDoc | null
        return d && soft.get(it.col)?.isTrashed(d)
      })
      if (!live.length) dropEntry(e)
    } else if (!existsSync(payloadPath(e.id))) dropEntry(e)
  }
  for (const [col, h] of soft) {
    if (!h.marks) continue
    for (const d of db(col).list() as unknown as AnyDoc[]) {
      if (!h.isTrashed(d) || inTrash(col, d.id)) continue
      addSoft(col, d, { at: typeof d.trashedAt === 'number' ? d.trashedAt : Date.now(), by: 'user' })
    }
  }
}

// ─── Watching the collections ────────────────────────────────────────────────

/** Collections whose documents can be in the Trash (moved or marked). */
const WATCHED: CollectionName[] = [
  'chats', 'scenarios', 'adventures', 'scripts', 'storyPresets', 'characters', 'flows', 'assets', 'songs', 'playlists', 'musicSpaces',
  'musicVoices', 'musicSaved', 'radioStations', 'dawProjects', 'dawPlugins', 'timelines', 'productions', 'projects', 'agents',
  'workspaces', 'skills', 'comfyWorkflows', 'imageStyles', 'savedPrompts', 'userMemories'
]

function watch(): void {
  for (const col of WATCHED) {
    onPut(col, (raw) => {
      const doc = raw as unknown as AnyDoc
      const e = entryOf(col, doc.id)
      const h = soft.get(col)
      if (!e) {
        // Songs move to music's trash by a mark: the Trash lists them too.
        if (h?.marks && h.isTrashed(doc)) addSoft(col, doc, { at: typeof doc.trashedAt === 'number' ? doc.trashedAt : undefined })
        return
      }
      if (e.soft) {
        if (h && !h.isTrashed(doc)) dropEntry(e)
      } else if (!restoring) {
        // Put back another way (an Undo toast, a restore point): the rest of its entry comes back with it.
        restoreEntry(e, key(col, doc.id))
      }
    })
    onDelete(col, (raw) => {
      const doc = raw as unknown as AnyDoc | undefined
      if (!doc) return
      const e = entryOf(col, doc.id)
      // A marked song / asset deleted for good another way (music's Delete forever): its entry goes too.
      if (e?.soft && !e.items.some((it) => it.col !== col || it.id !== doc.id ? !!db(it.col).get(it.id) : false)) dropEntry(e)
    })
  }
}

// ─── IPC ─────────────────────────────────────────────────────────────────────

function entries(ids: ID[]): TrashEntry[] {
  return ids.map((id) => db('trash').get(id)).filter((e): e is TrashEntry => !!e)
}

function peek(id: ID): { items: { col: CollectionName; id: ID; doc: unknown }[] } | null {
  const e = db('trash').get(id)
  if (!e) return null
  if (e.soft) return { items: e.items.map((it) => ({ ...it, doc: db(it.col).get(it.id) })) }
  return {
    items: readPayload(id).items.map(({ col, doc }) => {
      let d: unknown = doc
      // Long chats / stories: the newest part is enough for a look.
      if (Array.isArray(doc.messages) && doc.messages.length > 30) d = { ...doc, messages: doc.messages.slice(-30) }
      if (Array.isArray(doc.actions) && doc.actions.length > 30) d = { ...doc, actions: doc.actions.slice(-30) }
      return { col, id: doc.id, doc: JSON.stringify(d).length > 400_000 ? { id: doc.id, title: doc.title ?? doc.name } : d }
    })
  }
}

export function restoreTrash(ids: ID[]): { restored: number; skipped: number; notes: string[] } {
  const out = { restored: 0, skipped: 0, notes: [] as string[] }
  for (const e of entries(ids)) {
    const r = restoreEntry(e)
    out.restored += r.restored
    out.skipped += r.skipped
    out.notes.push(...r.notes)
  }
  return out
}

export function deleteTrash(ids: ID[]): { deleted: number; stillUsed: number } {
  return purgeMany(entries(ids))
}

export function emptyTrash(tab?: TrashTab): { deleted: number; stillUsed: number } {
  return purgeMany(
    db('trash')
      .list()
      .filter((e) => !tab || e.tab === tab)
  )
}

export function registerTrash(): void {
  watch()
  handle('trash:restore', (ids) => restoreTrash(ids))
  handle('trash:delete', (ids) => deleteTrash(ids))
  handle('trash:empty', (tab) => emptyTrash(tab))
  handle('trash:peek', (id) => peek(id))
  // Once the app is up: tidy, then let go of what's past its time — and again every few hours.
  setTimeout(() => {
    try {
      reconcile()
      const n = sweepTrash()
      if (n) console.log(`[trash] ${n} entr${n === 1 ? 'y' : 'ies'} past their time deleted for good`)
    } catch (err) {
      console.error('[trash] sweep failed', err)
    }
  }, 45_000)
  setInterval(() => {
    try {
      sweepTrash()
    } catch (err) {
      console.error('[trash] sweep failed', err)
    }
  }, 6 * 3_600_000).unref?.()
}

export const TRASH_DAY = DAY
