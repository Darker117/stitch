// Content sync between linked PCs (Settings → Computers → a linked PC → Sync content): pure parts shared by main and
// tests (`node scripts/test-content-sync.mjs`).
//
// The main runs every round with each node it syncs with (a star: node A → main → node B). Each document is compared
// three ways — this PC's copy, the other PC's, and what both had at the last sync (`base`, by hash) — so a change on one
// side goes over, a delete on one side deletes on the other (into its Trash), and an edit on both sides keeps the newer
// and puts the older one in the Trash as a copy. The very first sync has no base: the user picks whose content wins
// (`SyncChoice`). File paths inside documents (library media, posters, MIDI files, files kept for hidden media) travel
// as tokens relative to each PC's library (`portable` / `localize`), and the files go with them.
import type { CollectionName, ID } from './types'

// ─── What syncs ──────────────────────────────────────────────────────────────

/**
 * Collections that never sync: the render queue and the Trash are each PC's own, connectors point at services on that
 * PC (keys stay in each PC's secrets), skills and workspaces are folders on that PC.
 */
export const SYNC_SKIP: ReadonlySet<CollectionName> = new Set<CollectionName>(['jobs', 'trash', 'connectors', 'skills', 'workspaces'])

/** The settings that travel (the user's own choices — never folders, GPUs, engines, network or linked PCs). */
export const SYNCED_SETTINGS = ['userName', 'persona', 'civitai', 'stories', 'memory', 'savedPrompts', 'imageGen'] as const

/** The pseudo-collection the synced settings travel as (one document, id `SETTINGS_ID`). */
export const SETTINGS_COL = 'settings'
export const SETTINGS_ID = 'synced'

/** A synced collection, or the settings. */
export type SyncCol = CollectionName | typeof SETTINGS_COL

/**
 * Fields that belong to the PC they're on and never travel (they stay as they are on each side): ComfyUI's own copy of
 * a render (a file on that PC), a harness session and the turn it runs (that PC's agent engine).
 */
export const LOCAL_FIELDS: Partial<Record<CollectionName, string[][]>> = {
  assets: [['comfyCopy']],
  chats: [['agent', 'sessionId'], ['agent', 'harness'], ['agent', 'run']]
}

/** Soft-trashed documents count as gone for sync (they're in that PC's Trash). */
export function syncLive(col: SyncCol, doc: unknown): boolean {
  if (!doc || typeof doc !== 'object') return false
  const d = doc as Record<string, unknown>
  if ((col === 'assets' || col === 'songs') && d.trashedAt) return false
  return true
}

/**
 * Documents mid-work wait until the work is done (the other PC would otherwise take a render it can't see for a lost
 * one, or run a production's autopilot twice): songs being written or rendered, long scenes rendering, productions on
 * autopilot. Documents pointing at a render still queued or running here wait the same way (`liveJobs`).
 */
export function syncHeld(col: SyncCol, doc: unknown, liveJobs: ReadonlySet<string>): boolean {
  if (!doc || typeof doc !== 'object') return false
  const d = doc as Record<string, unknown>
  if (col === 'songs' && (['queued', 'writing', 'rendering'].includes(String(d.status)) || ['pending', 'running'].includes(String(d.voiceStage)))) return true
  if (col === 'longScenes' && ['rendering', 'stitching'].includes(String(d.status))) return true
  if (col === 'productions') {
    const a = d.autopilot as { stage?: string } | undefined
    if (a && ['references', 'plan', 'keyframes', 'clips', 'cut'].includes(String(a.stage))) return true
  }
  if (!liveJobs.size) return false
  let found = false
  const walk = (v: unknown, depth: number): void => {
    if (found || depth > 14) return
    if (typeof v === 'string') {
      if (v.length >= 6 && v.length <= 40 && liveJobs.has(v)) found = true
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1)
  }
  walk(d, 0)
  return found
}

// ─── Paths in documents ──────────────────────────────────────────────────────

/** Where a PC keeps what documents point at: its library folder and the folder of hidden media's kept files. */
export interface SyncRoots {
  lib: string
  kept: string
}

export const TOKEN = 'stitch-sync://'
const ROOTS = ['lib', 'kept'] as const
type RootName = (typeof ROOTS)[number]

const slash = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
const windowsy = (p: string): boolean => /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')

/** An absolute path on Windows or elsewhere (short enough to be one). */
export function isAbsPath(s: string): boolean {
  return s.length > 2 && s.length < 1024 && (windowsy(s) || (s.startsWith('/') && !s.startsWith('//')))
}

/** `p` inside `root`: its relative path with `/`, else null. Windows paths compare without case. */
export function relUnder(p: string, root: string): string | null {
  if (!root) return null
  const P = slash(p)
  const R = slash(root)
  const caseless = windowsy(root) || windowsy(p)
  const a = caseless ? P.toLowerCase() : P
  const b = caseless ? R.toLowerCase() : R
  if (!a.startsWith(b + '/')) return null
  const rel = P.slice(R.length + 1)
  return safeRel(rel) ? rel : null
}

/** A relative path that stays where it's put: no empty or dot parts, no drive or stream colons, no control characters. */
export function safeRel(rel: string): boolean {
  if (!rel || rel.length > 600) return false
  return rel.split('/').every((part) => !!part && part !== '.' && part !== '..' && !/[:<>"|?*\x00-\x1f]/.test(part))
}

export function toToken(p: string, roots: SyncRoots): string | null {
  for (const r of ROOTS) {
    const rel = relUnder(p, roots[r])
    if (rel) return `${TOKEN}${r}/${rel}`
  }
  return null
}

export function parseToken(t: string): { root: RootName; rel: string } | null {
  if (!t.startsWith(TOKEN)) return null
  const rest = t.slice(TOKEN.length)
  const i = rest.indexOf('/')
  if (i < 0) return null
  const root = rest.slice(0, i) as RootName
  const rel = rest.slice(i + 1)
  if (!ROOTS.includes(root) || !safeRel(rel)) return null
  return { root, rel }
}

/** A token as a path on this PC (null = not a token this PC can place). */
export function fromToken(t: string, roots: SyncRoots): string | null {
  const p = parseToken(t)
  if (!p) return null
  const base = roots[p.root]
  if (!base) return null
  const sep = windowsy(base) || base.includes('\\') ? '\\' : '/'
  return `${base.replace(/[\\/]+$/, '')}${sep}${p.rel.split('/').join(sep)}`
}

const fileName = (p: string): string => slash(p).split('/').pop() ?? ''

/**
 * Library media whose file isn't in the library (an older import, a radio download folder): the other PC keeps it
 * under `<library>/synced/<asset id>/`. Both PCs give it the same token, so its hash is the same on both.
 */
export function outsideToken(assetId: ID, p: string): string | null {
  const name = fileName(p)
  const rel = `synced/${assetId}/${name}`
  return name && safeRel(rel) && /^[\w-]{4,40}$/.test(assetId) ? `${TOKEN}lib/${rel}` : null
}

type Json = unknown

function getPath(o: Json, path: string[]): unknown {
  let cur: unknown = o
  for (const k of path) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined
  return cur
}

/** A copy of `o` without the value at `path` (only the objects on the way are copied). */
function without(o: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const [k, ...rest] = path
  if (!(k in o)) return o
  if (!rest.length) {
    const { [k]: _gone, ...keep } = o
    return keep
  }
  const v = o[k]
  if (!v || typeof v !== 'object' || Array.isArray(v)) return o
  return { ...o, [k]: without(v as Record<string, unknown>, rest) }
}

/** A copy of `o` with `value` at `path` (objects on the way made when missing). */
function withValue(o: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  const [k, ...rest] = path
  if (!rest.length) return { ...o, [k]: value }
  const v = o[k]
  return { ...o, [k]: withValue(v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}, rest, value) }
}

/** Every string in `v` passed through `fn` (key order kept, so both PCs serialize the same document the same way). */
function mapStrings(v: Json, fn: (s: string, key: string | undefined) => string, key?: string, depth = 0): Json {
  if (depth > 40) return v
  if (typeof v === 'string') return fn(v, key)
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn, key, depth + 1))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, fn, k, depth + 1)
    return out
  }
  return v
}

/**
 * A document as it travels: this PC's paths as tokens, this PC's own fields left out. Two PCs holding the same
 * document give the same result (and the same hash).
 */
export function portable(col: SyncCol, doc: Json, roots: SyncRoots): Json {
  if (!doc || typeof doc !== 'object') return doc
  let d = doc as Record<string, unknown>
  for (const path of LOCAL_FIELDS[col as CollectionName] ?? []) d = without(d, path)
  const asset = col === 'assets' ? String(d.id ?? '') : ''
  return mapStrings(d, (s, key) => {
    if (!isAbsPath(s)) return s
    const t = toToken(s, roots)
    if (t) return t
    if (asset && (key === 'path' || key === 'thumbPath')) return outsideToken(asset, s) ?? s
    return s
  })
}

/**
 * A document that came from the other PC, as this PC keeps it: tokens become this PC's paths (a token that stands for
 * a file this PC keeps elsewhere — `outsideToken` — stays that path), and this PC's own fields stay as they were.
 */
export function localize(col: SyncCol, doc: Json, roots: SyncRoots, local?: Json): Json {
  if (!doc || typeof doc !== 'object') return doc
  const mine = new Map<string, string>()
  if (local && typeof local === 'object') {
    const asset = col === 'assets' ? String((local as Record<string, unknown>).id ?? '') : ''
    mapStrings(local, (s, key) => {
      if (!isAbsPath(s)) return s
      const t = toToken(s, roots) ?? (asset && (key === 'path' || key === 'thumbPath') ? outsideToken(asset, s) : null)
      if (t) mine.set(t, s)
      return s
    })
  }
  let out = mapStrings(doc, (s) => {
    if (!s.startsWith(TOKEN)) return s
    return mine.get(s) ?? fromToken(s, roots) ?? s
  }) as Record<string, unknown>
  for (const path of LOCAL_FIELDS[col as CollectionName] ?? []) {
    const v = local ? getPath(local, path) : undefined
    out = v === undefined ? without(out, path) : withValue(out, path, v)
  }
  return out
}

/** The file tokens a (portable) document points at — the files that must be on a PC before it keeps the document. */
export function tokensIn(doc: Json): string[] {
  const out = new Set<string>()
  mapStrings(doc, (s) => {
    if (s.startsWith(TOKEN) && parseToken(s)) out.add(s)
    return s
  })
  return [...out]
}

// ─── Deciding ────────────────────────────────────────────────────────────────

/** One side's copy of a document: its hash and when it last changed (for an edit on both sides). */
export interface SyncSide {
  hash: string
  at: number
}

/** push = this PC's copy goes over · pull = the other PC's comes here · removeLocal / removeRemote = a delete follows. */
export type SyncAction = 'none' | 'push' | 'pull' | 'removeLocal' | 'removeRemote'

/** Whose content the first sync keeps: this (main) PC's, the node's, or both (nothing lost). */
export type SyncChoice = 'main' | 'node' | 'merge'

export interface SyncDecision {
  action: SyncAction
  /** Both sides changed it (or one deleted what the other changed): the copy that loses is kept in the Trash. */
  conflict?: boolean
}

const newer = (local: SyncSide, remote: SyncSide): SyncDecision => ({ action: local.at >= remote.at ? 'push' : 'pull', conflict: true })

/**
 * What to do with one document. `base` = its hash when both PCs last agreed (undefined = they never synced it);
 * `first` = the first sync's choice (no base yet). From the main's side: local = the main.
 */
export function decide(base: string | undefined, local: SyncSide | null, remote: SyncSide | null, first?: SyncChoice): SyncDecision {
  if (!local && !remote) return { action: 'none' }
  if (local && remote && local.hash === remote.hash) return { action: 'none' }
  if (first === 'main') return local ? { action: 'push' } : { action: 'removeRemote' }
  if (first === 'node') return remote ? { action: 'pull' } : { action: 'removeLocal' }
  if (base === undefined) {
    if (local && !remote) return { action: 'push' }
    if (remote && !local) return { action: 'pull' }
    return newer(local!, remote!)
  }
  if (!local) return remote!.hash === base ? { action: 'removeRemote' } : { action: 'pull', conflict: true }
  if (!remote) return local.hash === base ? { action: 'removeLocal' } : { action: 'push', conflict: true }
  if (local.hash === base) return { action: 'pull' }
  if (remote.hash === base) return { action: 'push' }
  return newer(local, remote)
}

/** The base after an action went through: the hash both now hold, or none when neither has it. */
export function baseAfter(action: SyncAction, local: SyncSide | null, remote: SyncSide | null): string | undefined {
  switch (action) {
    case 'push':
      return local?.hash
    case 'pull':
      return remote?.hash
    case 'removeLocal':
    case 'removeRemote':
      return undefined
    default:
      return local?.hash ?? remote?.hash
  }
}

/** Fields that say when, not what (and the profile character's agreement mark): left out by `sameContent`. */
const WHEN_FIELDS = new Set(['createdAt', 'updatedAt', 'savedAt', 'at', 'openedAt', 'lastOpenedAt', 'playedAt', 'seenAt', 'profile'])

function contentJson(v: unknown, top: boolean): string {
  if (Array.isArray(v)) return `[${v.map((x) => contentJson(x, false)).join(',')}]`
  if (v && typeof v === 'object') {
    const keys = Object.keys(v as object)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined && !(top && WHEN_FIELDS.has(k)))
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${contentJson((v as Record<string, unknown>)[k], false)}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

/**
 * Two copies (both portable) that hold the same thing — they differ only in when they were made or saved, like the
 * built-in agents and the profile character each PC made for itself. The losing one then needs no copy in the Trash.
 */
export function sameContent(a: unknown, b: unknown): boolean {
  return contentJson(a, true) === contentJson(b, true)
}

/** When a document last changed, from its own fields (updatedAt / createdAt / at), else 0. */
export function docTime(doc: unknown): number {
  if (!doc || typeof doc !== 'object') return 0
  const d = doc as Record<string, unknown>
  for (const k of ['updatedAt', 'savedAt', 'createdAt', 'at']) if (typeof d[k] === 'number' && Number.isFinite(d[k])) return d[k] as number
  return 0
}

// ─── Model files ─────────────────────────────────────────────────────────────

/** A model file's key on both PCs: its folder and its file name (ComfyUI finds it by name in any subfolder). */
export const modelKey = (folder: string, name: string): string => `${folder}|${(name.split('/').pop() ?? name).toLowerCase()}`

export type ModelAction = 'none' | 'push' | 'pull'

/**
 * A model file: copied to whichever PC lacks it. One that both had and one of them no longer has stays as it is on
 * the other — never deleted there (model files skip the Trash, and a drive that's unplugged looks the same as a
 * delete) and never copied back (the user removed it there). The first sync never deletes one, whatever was chosen.
 */
export function decideModel(inBase: boolean, local: boolean, remote: boolean): ModelAction {
  if (local === remote || inBase) return 'none'
  return local ? 'push' : 'pull'
}

// ─── Status (IPC) ────────────────────────────────────────────────────────────

/** One linked PC's sync, as Settings → Computers shows it (both sides). */
export interface SyncView {
  /** The other PC. */
  peerId: string
  peerName: string
  on: boolean
  /** The first sync's choice, once made. */
  choice?: SyncChoice
  /** first = the first sync is going; idle = in step; working = a round is going; waiting = the other PC is away. */
  phase: 'off' | 'first' | 'idle' | 'working' | 'waiting' | 'error'
  /** What's happening now ("Copying 12 pictures", "Sending stories"). */
  activity?: string
  error?: string
  lastAt?: number
  /** Since sync was turned on. */
  docsSent: number
  docsGot: number
  filesSent: number
  filesGot: number
  bytesSent: number
  bytesGot: number
  /** Library files on their way now (count, bytes left). */
  filesPending: number
  bytesPending: number
  /** Model files on both PCs (copies run as transfers in the Models window). */
  models: boolean
  modelsPending: number
  /** Documents that wait for their renders to finish before they go over. */
  held: number
  /** Documents whose copy on one side lost to an edit on the other (kept in that PC's Trash). */
  conflicts: number
  /** Notes worth showing (not enough room for model files, an older Stitch there). */
  notes: string[]
}

/** What each PC holds before the first sync (to choose with). */
export interface SyncPreview {
  peerName: string
  local: SyncCounts
  remote: SyncCounts
  /** Documents on both with different content (merge keeps the newer, the older goes to the Trash as a copy). */
  differ: number
  /** On both, the same. */
  same: number
}

export interface SyncCounts {
  stories: number
  characters: number
  chats: number
  media: number
  songs: number
  /** Every other document. */
  other: number
  /** Model files and their size. */
  models: number
  modelBytes: number
}

/** The kind of thing a collection holds, for the preview's counts. */
export function countKind(col: SyncCol): keyof Omit<SyncCounts, 'models' | 'modelBytes'> {
  if (col === 'scenarios' || col === 'adventures') return 'stories'
  if (col === 'characters') return 'characters'
  if (col === 'chats') return 'chats'
  if (col === 'assets') return 'media'
  if (col === 'songs') return 'songs'
  return 'other'
}
