// This PC's side of content sync (both roles use it — the main for its own documents, a node to answer the main's
// `sync.*` requests): what changed here and when, each document's hash in its travelling form, putting the other
// PC's documents here, deletes into the Trash, and the files documents point at.
import { app } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { COLLECTION_AREA } from '@shared/backups'
import {
  docTime,
  fromToken,
  localize,
  outsideToken,
  portable,
  sameContent,
  SETTINGS_COL,
  SETTINGS_ID,
  SYNC_SKIP,
  SYNCED_SETTINGS,
  syncHeld,
  syncLive,
  type SyncCol,
  type SyncRoots
} from '@shared/cluster-sync'
import type { CollectionName, ID } from '@shared/types'
import { db, EPOCH, onAnyChange } from '../../store'
import { getSettings, onSettingsChanged, replaceSettingKeys } from '../../settings'
import { trashCopy, trashDoc } from '../../services/trash'
import { trashAssets } from '../../services/assets'

/** A document's place in the sync: `<collection>\u0000<id>`. */
export const keyOf = (col: SyncCol, id: ID): string => `${col}\u0000${id}`
export const splitKey = (k: string): [SyncCol, ID] => {
  const i = k.indexOf('\u0000')
  return [k.slice(0, i) as SyncCol, k.slice(i + 1)]
}

/** Every collection that syncs, and the settings. */
export function syncCols(): SyncCol[] {
  return [...(Object.keys(COLLECTION_AREA) as CollectionName[]).filter((c) => !SYNC_SKIP.has(c)), SETTINGS_COL]
}

export function syncable(col: unknown): col is SyncCol {
  return typeof col === 'string' && (col === SETTINGS_COL || (col in COLLECTION_AREA && !SYNC_SKIP.has(col as CollectionName)))
}

export function syncRoots(): SyncRoots {
  return { lib: getSettings().libraryDir, kept: join(app.getPath('userData'), 'kept') }
}

// ─── What changed here ───────────────────────────────────────────────────────

let seq = 0
let floor = 0
const changes = new Map<string, { seq: number; at: number }>()
/** While a document from the other PC is put here: its change time there (so an edit on both compares fairly). */
let applyingAt: number | undefined
const listeners: (() => void)[] = []

function touch(col: SyncCol, id: ID): void {
  const k = keyOf(col, id)
  hashes.delete(k)
  changes.delete(k)
  changes.set(k, { seq: ++seq, at: applyingAt ?? Date.now() })
  if (changes.size > 80_000) {
    // Too many to keep: anyone asking from before now compares everything.
    changes.clear()
    floor = seq
  }
  for (const fn of listeners) fn()
}

/** Something that syncs changed here (the engine schedules a round; a node tells its mains). */
export function onSyncChange(fn: () => void): void {
  listeners.push(fn)
}

export interface Delta {
  epoch: string
  seq: number
  full: boolean
  keys: string[]
}

/** What changed after `from` of this run (`epoch`); `full` = can't tell, compare everything. */
export function changesSince(epoch: string | undefined, from: number | undefined): Delta {
  if (epoch !== EPOCH || from === undefined || from < floor || from > seq) return { epoch: EPOCH, seq, full: true, keys: [] }
  const keys: string[] = []
  for (const [k, v] of changes) if (v.seq > from) keys.push(k)
  return { epoch: EPOCH, seq, full: false, keys }
}

let settingsSig = ''
let started = false
export function watchSyncChanges(): void {
  if (started) return
  started = true
  onAnyChange((col, id) => {
    if (!SYNC_SKIP.has(col)) touch(col, id)
  })
  settingsSig = JSON.stringify(settingsDoc())
  onSettingsChanged(() => {
    const sig = JSON.stringify(settingsDoc())
    if (sig === settingsSig) return
    settingsSig = sig
    touch(SETTINGS_COL, SETTINGS_ID)
  })
}

// ─── Documents ───────────────────────────────────────────────────────────────

function settingsDoc(): Record<string, unknown> {
  const s = getSettings() as unknown as Record<string, unknown>
  const out: Record<string, unknown> = { id: SETTINGS_ID }
  for (const k of SYNCED_SETTINGS) if (s[k] !== undefined) out[k] = s[k]
  return out
}

function docOf(col: SyncCol, id: ID): unknown {
  if (col === SETTINGS_COL) return id === SETTINGS_ID ? settingsDoc() : null
  return db(col).get(id)
}

/** Each document's hash, while it's the same object (every write makes a new one, and drops this anyway). */
let hashes = new Map<string, { doc: object; hash: string }>()
let rootsSig = ''

/** A document's hash in its travelling form (the same on both PCs when they hold the same document). */
export function hashOf(col: SyncCol, id: ID, doc: object): string {
  const r = syncRoots()
  const sig = `${r.lib}|${r.kept}`
  if (sig !== rootsSig) {
    hashes = new Map()
    rootsSig = sig
  }
  const k = keyOf(col, id)
  const known = hashes.get(k)
  if (known && known.doc === doc) return known.hash
  const hash = createHash('sha1').update(JSON.stringify(portable(col, doc, r))).digest('base64url').slice(0, 22)
  hashes.set(k, { doc, hash })
  return hash
}

/** The renders queued or running here: documents pointing at them wait (`syncHeld`). */
export function liveJobIds(): Set<string> {
  const out = new Set<string>()
  for (const j of db('jobs').list()) if (j.status === 'queued' || j.status === 'running') out.add(j.id)
  return out
}

export interface Stat {
  hash: string
  at: number
  held?: boolean
}

function statDoc(col: SyncCol, id: ID, doc: unknown, live: ReadonlySet<string>): Stat | null {
  if (!doc || typeof doc !== 'object' || !syncLive(col, doc)) return null
  const at = Math.max(docTime(doc), changes.get(keyOf(col, id))?.at ?? 0)
  return { hash: hashOf(col, id, doc), at, ...(syncHeld(col, doc, live) ? { held: true } : {}) }
}

export function statOf(k: string, live: ReadonlySet<string> = liveJobIds()): Stat | null {
  const [col, id] = splitKey(k)
  if (!syncable(col)) return null
  return statDoc(col, id, docOf(col, id), live)
}

/** Every syncing document here: key → stat. */
export function manifest(): Record<string, Stat> {
  const live = liveJobIds()
  const out: Record<string, Stat> = {}
  for (const col of syncCols()) {
    if (col === SETTINGS_COL) {
      const s = statDoc(col, SETTINGS_ID, settingsDoc(), live)
      if (s) out[keyOf(col, SETTINGS_ID)] = s
      continue
    }
    for (const doc of db(col).list()) {
      const s = statDoc(col, doc.id, doc, live)
      if (s) out[keyOf(col, doc.id)] = s
    }
  }
  return out
}

/** Documents as they travel (with their stat). Missing or soft-trashed ones are left out. */
export function getDocs(keys: string[]): { key: string; doc: unknown; at: number }[] {
  const r = syncRoots()
  const live = liveJobIds()
  const out: { key: string; doc: unknown; at: number }[] = []
  for (const k of keys) {
    const [col, id] = splitKey(k)
    if (!syncable(col)) continue
    const doc = docOf(col, id)
    const s = statDoc(col, id, doc, live)
    if (!s) continue
    out.push({ key: k, doc: portable(col, doc, r), at: s.at })
  }
  return out
}

export interface ApplyItem {
  key: string
  doc: unknown
  at: number
  /** The copy here loses to a newer edit made there: keep it in the Trash first. */
  keepOld?: boolean
}

/** Documents from the other PC put here (their files are here already). */
export function applyDocs(items: ApplyItem[], from: string): { ok: string[]; failed: { key: string; error: string }[]; kept: string[] } {
  const r = syncRoots()
  const ok: string[] = []
  /** Keys whose copy here went to the Trash first (an edit on both PCs that really differed). */
  const kept: string[] = []
  const failed: { key: string; error: string }[] = []
  for (const it of items) {
    const [col, id] = splitKey(String(it.key ?? ''))
    try {
      if (!syncable(col)) throw new Error('Not a collection that syncs')
      const doc = it.doc as Record<string, unknown> | null
      if (!doc || typeof doc !== 'object' || doc.id !== id) throw new Error('Bad document')
      applyingAt = Number.isFinite(it.at) ? it.at : Date.now()
      try {
        if (col === SETTINGS_COL) {
          replaceSettingKeys(localize(col, doc, r) as Record<string, unknown>, SYNCED_SETTINGS)
        } else {
          const local = db(col).get(id)
          if (it.keepOld && local && syncLive(col, local) && !sameContent(portable(col, local, r), doc)) {
            if (trashCopy(col, local as never, `Edited on both PCs — the newer version from ${from} took its place`)) kept.push(it.key)
          }
          db(col).put(localize(col, doc, r, local ?? undefined) as never)
        }
      } finally {
        applyingAt = undefined
      }
      ok.push(it.key)
    } catch (err) {
      failed.push({ key: it.key, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { ok, failed, kept }
}

/** Deleted on the other PC: deleted here too — into this PC's Trash, like a delete of its own. */
export function removeDocs(keys: string[], from: string): string[] {
  // Documents that take others into the Trash with them go first (an adventure its memory bank, a project its versions).
  const first = new Set<SyncCol>(['adventures', 'dawProjects'])
  const sorted = [...keys].sort((a, b) => Number(!first.has(splitKey(a)[0])) - Number(!first.has(splitKey(b)[0])))
  const reason = `Deleted on ${from}`
  const done: string[] = []
  for (const k of sorted) {
    const [col, id] = splitKey(k)
    if (!syncable(col) || col === SETTINGS_COL) continue
    try {
      const doc = db(col).get(id)
      if (!doc || !syncLive(col, doc)) {
        done.push(k)
        continue
      }
      if (col === 'assets') trashAssets([id], { by: 'app', reason })
      else if (col === 'songs') db('songs').patch(id, { trashedAt: Date.now() } as never)
      else if (!trashDoc(col, id, {}, { by: 'app', reason })) db(col).delete(id)
      done.push(k)
    } catch (err) {
      console.warn(`[sync] couldn’t remove ${col}/${id}:`, err instanceof Error ? err.message : err)
    }
  }
  return done
}

// ─── Files documents point at ────────────────────────────────────────────────

/**
 * The file a token stands for here (to send it): inside this PC's library or kept folder, or — for media kept outside
 * the library (`outsideToken`) — that asset's own file. Null = this PC doesn't have it.
 */
export function fileFor(t: string): string | null {
  const p = fromToken(t, syncRoots())
  if (p && existsSync(p)) return p
  const m = /^stitch-sync:\/\/lib\/synced\/([\w-]{4,40})\//.exec(t)
  if (m) {
    const a = db('assets').get(m[1])
    if (a) for (const f of [a.path, a.thumbPath]) if (f && outsideToken(a.id, f) === t && existsSync(f)) return f
  }
  return null
}

/** Where a file for a token goes here (to receive it): inside this PC's library or kept folder. */
export function placeFor(t: string): string | null {
  return fromToken(t, syncRoots())
}

export function sizeOf(p: string): number | null {
  try {
    const st = statSync(p)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

/** Which of these files this PC lacks (to receive them) — and how much of an interrupted copy it kept. */
export function needFiles(files: { t: string; size: number }[]): { t: string; offset: number }[] {
  const out: { t: string; offset: number }[] = []
  for (const f of files) {
    const have = fileFor(f.t)
    if (have) continue
    const dest = placeFor(f.t)
    if (!dest) continue
    const part = sizeOf(`${dest}.part`) ?? 0
    out.push({ t: f.t, offset: part <= f.size ? part : 0 })
  }
  return out
}

/** The sizes of files this PC has (to send them). */
export function fileSizes(tokens: string[]): { t: string; size: number | null }[] {
  return tokens.map((t) => {
    const p = fileFor(t)
    return { t, size: p ? sizeOf(p) : null }
  })
}
