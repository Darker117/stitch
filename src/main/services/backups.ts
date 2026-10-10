// Restore points (`@shared/backups`): snapshots of every collection of the document store and of the settings — never
// secrets — kept as content-addressed gzip blobs in `<userData>/backups` (a collection that didn't change since the last
// point costs nothing: same blob). Made before an agent's first change in a turn (`backup:auto`, from the app tool
// registry), after that turn (`backup:turnEnd`), once a day, before every restore and when the user asks. Restoring puts
// back the documents that differ (and the settings, but never folders, network access or linked PCs); an agent's turn
// is undone by comparing its before and after points with now — only what that turn changed and nothing changed since.
import { app, shell } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzip } from 'node:zlib'
import type { CollectionName, ID } from '@shared/types'
import { BACKUP_AREAS, COLLECTION_AREA, docName, NO_REMOVE, PROTECTED_SETTINGS, type AreaDiff, type BackupArea, type BackupKind, type RestoreDiff, type RestoreOptions, type RestorePoint, type RestoreResult, type TurnChanges } from '@shared/backups'
import { emit, handle } from '../ipc'
import { db } from '../store'
import { getSettings, replaceSettings } from '../settings'

const gzipAsync = promisify(gzip)

interface Manifest {
  point: RestorePoint
  /** Collection name (or 'settings') → blob sha. */
  blobs: Record<string, string>
}

const root = (): string => join(app.getPath('userData'), 'backups')
const blobDir = (): string => join(root(), 'blobs')
const pointDir = (): string => join(root(), 'points')
const blobPath = (sha: string): string => join(blobDir(), sha.slice(0, 2), `${sha}.json.gz`)
const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex')
const KEPT = (Object.keys(COLLECTION_AREA) as CollectionName[]).filter((n) => COLLECTION_AREA[n])

function writeAtomic(path: string, data: string | Buffer): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

// ─── Points on disk ──────────────────────────────────────────────────────────

let manifests: Map<string, Manifest> | null = null

function loadManifests(): Map<string, Manifest> {
  if (manifests) return manifests
  manifests = new Map()
  try {
    for (const f of readdirSync(pointDir())) {
      if (!f.endsWith('.json')) continue
      try {
        const m = JSON.parse(readFileSync(join(pointDir(), f), 'utf8')) as Manifest
        if (m?.point?.id && m.blobs) manifests.set(m.point.id, m)
      } catch {
        /* a broken manifest isn't a point */
      }
    }
  } catch {
    /* none yet */
  }
  return manifests
}

const sorted = (): Manifest[] => [...loadManifests().values()].sort((a, b) => b.point.at - a.point.at)
const blobCache = new Map<string, string>()

function readBlob(sha: string): string {
  const hit = blobCache.get(sha)
  if (hit !== undefined) return hit
  const text = gunzipSync(readFileSync(blobPath(sha))).toString('utf8')
  // A few recent ones (a restore reads each collection once).
  if (blobCache.size > 40) blobCache.delete(blobCache.keys().next().value!)
  blobCache.set(sha, text)
  return text
}

/** Agent turns' points: `<chatId>|<turn>` → before / after. */
interface TurnRef {
  before: string
  after?: string
  at: number
  chatId: ID
  turn: string
}
let turns: Map<string, TurnRef> | null = null
const turnsFile = (): string => join(root(), 'turns.json')

function loadTurns(): Map<string, TurnRef> {
  if (turns) return turns
  turns = new Map()
  try {
    for (const t of JSON.parse(readFileSync(turnsFile(), 'utf8')) as TurnRef[]) turns.set(`${t.chatId}|${t.turn}`, t)
  } catch {
    /* none yet */
  }
  return turns
}

function saveTurns(): void {
  const list = [...loadTurns().values()].sort((a, b) => b.at - a.at).slice(0, 300)
  turns = new Map(list.map((t) => [`${t.chatId}|${t.turn}`, t]))
  writeAtomic(turnsFile(), JSON.stringify(list))
}

// ─── Making a point ──────────────────────────────────────────────────────────

/** The last snapshot of each collection (and the settings) this run made: reused while it stands still. */
const lastOf = new Map<string, { version: number; sha: string }>()

function capture(): { blobs: Record<string, string>; fresh: Map<string, string>; counts: RestorePoint['counts'] } {
  const blobs: Record<string, string> = {}
  const fresh = new Map<string, string>()
  const counts: RestorePoint['counts'] = {}
  for (const name of KEPT) {
    const col = db(name)
    const prev = lastOf.get(name)
    counts[name] = col.ids().length
    if (prev && prev.version === col.version && existsSync(blobPath(prev.sha))) {
      blobs[name] = prev.sha
      continue
    }
    const text = col.snapshotText()
    const sha = sha1(text)
    lastOf.set(name, { version: col.version, sha })
    blobs[name] = sha
    if (!existsSync(blobPath(sha))) fresh.set(sha, text)
  }
  const settings = JSON.stringify(getSettings())
  const sha = sha1(settings)
  blobs.settings = sha
  if (!existsSync(blobPath(sha))) fresh.set(sha, settings)
  return { blobs, fresh, counts }
}

const areaOfKey = (key: string): BackupArea | null => (key === 'settings' ? 'settings' : COLLECTION_AREA[key as CollectionName])

/** One thing at a time: points are made, restored and pruned in order. */
let chain: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn)
  chain = run.catch(() => {})
  return run
}

async function writePoint(m: Manifest, fresh: Map<string, string>): Promise<void> {
  let bytes = 0
  for (const [sha, text] of fresh) {
    const gz = await gzipAsync(Buffer.from(text, 'utf8'))
    bytes += gz.length
    writeAtomic(blobPath(sha), gz)
  }
  m.point.bytes = bytes
  // The manifest last: a point that didn't finish writing never exists.
  writeAtomic(join(pointDir(), `${m.point.id}.json`), JSON.stringify(m))
  loadManifests().set(m.point.id, m)
}

/**
 * Make a point now (the state is read at once, synchronously; the files are written after). `reuse` = when nothing
 * differs from the newest point, that point stands for this one (no new point).
 */
function makePoint(kind: BackupKind, who: RestorePoint['who'], reason: string, extra: Partial<RestorePoint> = {}, reuse = true): { point: RestorePoint; created: boolean; done: Promise<void> } {
  const { blobs, fresh, counts } = capture()
  const newest = sorted()[0]
  const same = !!newest && Object.keys(blobs).length === Object.keys(newest.blobs).length && Object.entries(blobs).every(([k, v]) => newest.blobs[k] === v)
  if (reuse && same) return { point: newest.point, created: false, done: Promise.resolve() }
  const changed = newest ? ([...new Set(Object.keys(blobs).filter((k) => newest.blobs[k] !== blobs[k]).map(areaOfKey))].filter(Boolean) as BackupArea[]) : undefined
  const point: RestorePoint = {
    id: `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    at: Date.now(),
    kind,
    who,
    reason,
    appVersion: app.getVersion(),
    bytes: 0,
    counts,
    ...(changed ? { changed } : {}),
    ...extra
  }
  const m: Manifest = { point, blobs }
  const done = writePoint(m, fresh).then(() => {
    emit('backup:changed', sorted().map((x) => x.point))
    void serial(prune)
  })
  writes.add(done)
  void done.catch((err) => console.error('[backups] could not write a restore point', err)).finally(() => writes.delete(done))
  return { point, created: true, done }
}

/** Points still being written: reading or restoring waits for them. */
const writes = new Set<Promise<void>>()
const written = async (): Promise<void> => {
  await Promise.all([...writes].map((w) => w.catch(() => {})))
}

// ─── Keeping only what's useful ──────────────────────────────────────────────

const HOUR = 3600_000
const DAY = 24 * HOUR

/** Which points to drop (pure): the last 6 h and the newest 30 of agent points stay; older ones one a day for `keepDays`. */
export function pointsToDrop(points: RestorePoint[], now: number, keepDays: number): Set<string> {
  const drop = new Set<string>()
  const byNewest = [...points].sort((a, b) => b.at - a.at)
  const auto = byNewest.filter((p) => (p.kind === 'auto' || p.kind === 'after') && !p.pinned)
  const days = new Set<string>()
  auto.forEach((p, i) => {
    if (now - p.at < 6 * HOUR || i < 30) return
    const day = new Date(p.at).toDateString()
    if (now - p.at < keepDays * DAY && !days.has(day)) days.add(day)
    else drop.add(p.id)
  })
  for (const p of byNewest) {
    if (p.pinned || p.kind === 'manual') continue
    if (p.kind === 'before-restore' && now - p.at > 30 * DAY) drop.add(p.id)
    if (p.kind === 'daily' && now - p.at > 14 * DAY) drop.add(p.id)
  }
  return drop
}

function settingsOf(): { auto: boolean; keepDays: number; maxGb: number } {
  const b = (getSettings() as unknown as { backups?: { auto?: boolean; keepDays?: number; maxGb?: number } }).backups
  return { auto: b?.auto !== false, keepDays: b?.keepDays ?? 7, maxGb: b?.maxGb ?? 2 }
}

function dirBytes(dir: string): number {
  let n = 0
  try {
    for (const d of readdirSync(dir)) {
      const p = join(dir, d)
      const st = statSync(p)
      n += st.isDirectory() ? dirBytes(p) : st.size
    }
  } catch {
    /* none */
  }
  return n
}

function dropPoint(id: string): void {
  const all = loadManifests()
  if (!all.delete(id)) return
  try {
    unlinkSync(join(pointDir(), `${id}.json`))
  } catch {
    /* gone */
  }
}

/** Drop old points, then blobs no point uses (only ones older than a minute: a point may be writing them). */
async function prune(): Promise<void> {
  const { keepDays, maxGb } = settingsOf()
  for (const id of pointsToDrop(sorted().map((m) => m.point), Date.now(), keepDays)) dropPoint(id)
  const gc = (): void => {
    const used = new Set(sorted().flatMap((m) => Object.values(m.blobs)))
    try {
      for (const sub of readdirSync(blobDir())) {
        const dir = join(blobDir(), sub)
        for (const f of readdirSync(dir)) {
          const sha = f.replace(/\.json\.gz$/, '')
          if (used.has(sha)) continue
          const p = join(dir, f)
          if (Date.now() - statSync(p).mtimeMs > 60_000) unlinkSync(p)
        }
      }
    } catch {
      /* nothing to collect */
    }
  }
  gc()
  // Over the size cap: the oldest agent points go first.
  let guard = 0
  while (dirBytes(root()) > maxGb * 1024 ** 3 && guard++ < 50) {
    const old = [...sorted()].reverse().find((m) => !m.point.pinned && m.point.kind !== 'manual')
    if (!old || sorted().length <= 3) break
    dropPoint(old.point.id)
    gc()
  }
  emit('backup:changed', sorted().map((x) => x.point))
}

// ─── Comparing and restoring ─────────────────────────────────────────────────

const parseDocs = (text: string): Record<ID, unknown> => {
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' ? (v as Record<ID, unknown>) : {}
  } catch {
    return {}
  }
}

function manifest(id: string): Manifest {
  const m = loadManifests().get(id)
  if (!m) throw new Error('That restore point is gone.')
  return m
}

const newer = (a: string, b: string): boolean => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  return false
}

/** Settings sections that differ between two settings objects. */
function settingsDiff(then: Record<string, unknown>, now: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(then), ...Object.keys(now)])
  // An empty section and a missing one are the same.
  const norm = (v: unknown): string => (v === undefined || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) ? 'null' : JSON.stringify(v))
  return [...keys].filter((k) => !PROTECTED_SETTINGS.includes(k) && norm(then[k]) !== norm(now[k])).sort()
}

const running = (name: CollectionName, doc: unknown): boolean => name === 'chats' && !!(doc as { agent?: { run?: unknown } })?.agent?.run

function diff(id: string): RestoreDiff {
  const m = manifest(id)
  const areas = new Map<BackupArea, AreaDiff>()
  const entry = (a: BackupArea): AreaDiff => {
    let d = areas.get(a)
    if (!d) areas.set(a, (d = { area: a, changed: 0, deleted: 0, added: 0, names: [] }))
    return d
  }
  for (const name of KEPT) {
    const sha = m.blobs[name]
    if (!sha) continue
    const area = COLLECTION_AREA[name]!
    const col = db(name)
    // Nothing changed in it since: its current snapshot is the same blob.
    if (lastOf.get(name)?.sha === sha && lastOf.get(name)?.version === col.version) continue
    const then = parseDocs(readBlob(sha))
    const d = entry(area)
    for (const [docId, doc] of Object.entries(then)) {
      const now = col.jsonOf(docId)
      if (now === undefined) d.deleted++
      else if (now !== JSON.stringify(doc)) d.changed++
      else continue
      if (d.names.length < 5) d.names.push(docName(doc))
    }
    for (const docId of col.ids()) if (!(docId in then)) d.added++
  }
  const then = parseDocs(readBlob(m.blobs.settings)) as Record<string, unknown>
  const settings = settingsDiff(then, getSettings() as unknown as Record<string, unknown>)
  const warnings: string[] = []
  if (newer(m.point.appVersion, app.getVersion())) warnings.push(`It was made by Stitch ${m.point.appVersion}, newer than this one — update Stitch first.`)
  if (db('jobs').list().some((j) => j.status === 'queued' || j.status === 'running')) warnings.push('Renders are still running: what they finish after the restore lands on what you restored.')
  return { point: m.point, settings, areas: [...areas.values()].filter((a) => a.changed || a.deleted || a.added), warnings }
}

async function restore(id: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const m = manifest(id)
  if (newer(m.point.appVersion, app.getVersion())) throw new Error(`That point was made by Stitch ${m.point.appVersion}, newer than this one. Update Stitch first.`)
  // A point of how things are now, so the restore can be undone.
  const before = makePoint('before-restore', 'user', `Before restoring the point of ${new Date(m.point.at).toLocaleString()}`, {}, false)
  await before.done
  const areas = new Set<BackupArea>(opts.areas?.length ? opts.areas : BACKUP_AREAS.map((a) => a.area).filter((a) => a !== 'chats'))
  const skip = new Set(opts.skipChats ?? [])
  let restored = 0
  let removed = 0
  let skipped = 0
  let gone = 0
  const warnings: string[] = []
  for (const name of KEPT) {
    const area = COLLECTION_AREA[name]!
    if (!areas.has(area) || !m.blobs[name]) continue
    const col = db(name)
    const then = parseDocs(readBlob(m.blobs[name]))
    for (const [docId, doc] of Object.entries(then)) {
      if (name === 'chats' && skip.has(docId)) continue
      const now = col.jsonOf(docId)
      if (now === JSON.stringify(doc)) continue
      if (now !== undefined && running(name, col.get(docId))) {
        skipped++
        continue
      }
      // A library item only comes back with its file (deleted files went to the Recycle Bin).
      if (name === 'assets' && now === undefined && !existsSync(String((doc as { path?: unknown }).path ?? ''))) {
        gone++
        continue
      }
      col.put(doc as never)
      restored++
    }
    if (opts.removeNew && !NO_REMOVE.includes(name)) {
      for (const docId of col.ids()) {
        if (docId in then) continue
        col.delete(docId)
        removed++
      }
    }
  }
  let settings = false
  if (areas.has('settings')) {
    const then = readBlob(m.blobs.settings)
    if (settingsDiff(parseDocs(then) as Record<string, unknown>, getSettings() as unknown as Record<string, unknown>).length) {
      replaceSettings(JSON.parse(then), PROTECTED_SETTINGS)
      settings = true
    }
  }
  if (skipped) warnings.push(`${skipped} chat${skipped === 1 ? ' was' : 's were'} left as ${skipped === 1 ? 'it is' : 'they are'}: an agent is working in ${skipped === 1 ? 'it' : 'them'}.`)
  if (gone) warnings.push(`${gone} library item${gone === 1 ? '' : 's'} stayed out: ${gone === 1 ? 'its file is' : 'their files are'} gone (look in the Recycle Bin).`)
  if (areas.has('connections')) warnings.push('Connections came back without API keys they had (keys are never in restore points).')
  return { before: before.point.id, restored, removed, settings, skipped, warnings }
}

// ─── An agent's turn ─────────────────────────────────────────────────────────

/** The turn: given, else the chat's latest with a point. */
function turnRef(chatId: ID, turn?: string): TurnRef | undefined {
  const all = loadTurns()
  if (turn && turn !== 'last') return all.get(`${chatId}|${turn}`)
  return [...all.values()].filter((t) => t.chatId === chatId).sort((a, b) => b.at - a.at)[0]
}

function turnPlan(ref: TurnRef): { docs: TurnChanges['docs']; puts: { name: CollectionName; id: ID; doc: unknown | undefined }[]; settings: string[]; settingsConflict: boolean; settingsBefore?: string } {
  const b = manifest(ref.before)
  // No after point (the turn hasn't ended, or Stitch stopped first): now is its end.
  const a = ref.after ? loadManifests().get(ref.after) : undefined
  const docs: TurnChanges['docs'] = []
  const puts: { name: CollectionName; id: ID; doc: unknown | undefined }[] = []
  for (const name of KEPT) {
    if (!b.blobs[name]) continue
    const col = db(name)
    if (a && a.blobs[name] === b.blobs[name]) continue
    const then = parseDocs(readBlob(b.blobs[name]))
    const after: Record<ID, string> = {}
    if (a?.blobs[name]) for (const [id, doc] of Object.entries(parseDocs(readBlob(a.blobs[name])))) after[id] = JSON.stringify(doc)
    else for (const id of col.ids()) after[id] = col.jsonOf(id)!
    const ids = new Set([...Object.keys(then), ...Object.keys(after)])
    for (const id of ids) {
      // The chat the turn was in stays as it is (its messages are the record of what happened).
      if (name === 'chats' && id === ref.chatId) continue
      const was = then[id] === undefined ? undefined : JSON.stringify(then[id])
      if (was === after[id]) continue
      const now = col.jsonOf(id)
      const conflict = now !== after[id]
      // A render made in the turn stays in the library (it's not deleted by an undo).
      if (was === undefined && NO_REMOVE.includes(name)) continue
      docs.push({ collection: name, id, name: docName(then[id] ?? col.get(id) ?? { id }), conflict, was: was === undefined ? 'added' : after[id] === undefined ? 'deleted' : 'changed' })
      puts.push({ name, id, doc: then[id] })
    }
  }
  const sb = readBlob(b.blobs.settings)
  const sa = a ? readBlob(a.blobs.settings) : JSON.stringify(getSettings())
  const settings = sb === sa ? [] : settingsDiff(parseDocs(sb) as Record<string, unknown>, parseDocs(sa) as Record<string, unknown>)
  const settingsConflict = settings.length > 0 && settingsDiff(parseDocs(sa) as Record<string, unknown>, getSettings() as unknown as Record<string, unknown>).length > 0
  return { docs, puts, settings, settingsConflict, settingsBefore: settings.length ? sb : undefined }
}

function turnChanges(chatId: ID, turn?: string): TurnChanges | null {
  const ref = turnRef(chatId, turn)
  if (!ref || !loadManifests().has(ref.before)) return null
  const p = turnPlan(ref)
  if (!p.docs.length && !p.settings.length) return null
  return { chatId, turn: ref.turn, docs: p.docs, settings: p.settings, settingsConflict: p.settingsConflict }
}

async function undoTurn(chatId: ID, turn: string | undefined, force = false): Promise<RestoreResult> {
  const ref = turnRef(chatId, turn)
  if (!ref || !loadManifests().has(ref.before)) throw new Error('There’s no restore point for that turn.')
  const plan = turnPlan(ref)
  const before = makePoint('before-restore', 'user', 'Before undoing an agent’s changes', { chatId, turn: ref.turn }, false)
  await before.done
  let restored = 0
  let removed = 0
  let skipped = 0
  plan.puts.forEach((x, i) => {
    if (plan.docs[i].conflict && !force) {
      skipped++
      return
    }
    const col = db(x.name)
    if (x.doc === undefined) {
      col.delete(x.id)
      removed++
    } else {
      col.put(x.doc as never)
      restored++
    }
  })
  let settings = false
  if (plan.settingsBefore && (!plan.settingsConflict || force)) {
    replaceSettings(JSON.parse(plan.settingsBefore), PROTECTED_SETTINGS)
    settings = true
  } else if (plan.settingsBefore) skipped++
  return { before: before.point.id, restored, removed, settings, skipped, warnings: skipped ? [`${skipped} change${skipped === 1 ? ' was' : 's were'} left: changed again since the turn.`] : [] }
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

/** A point before an agent's first change in a turn (one per turn; nothing new when nothing changed since the last). */
function autoPoint(r: { chatId?: ID; turn: string; tool: string; reason?: string }): { id: string; created: boolean } {
  const key = `${r.chatId ?? '-'}|${r.turn}`
  const known = loadTurns().get(key)
  if (known && loadManifests().has(known.before)) return { id: known.before, created: false }
  if (!settingsOf().auto) return { id: '', created: false }
  const chat = r.chatId ? db('chats').get(r.chatId) : null
  const made = makePoint('auto', 'agent', r.reason ?? `Before ${r.tool}${chat?.title ? ` in “${chat.title}”` : ''}`, { chatId: r.chatId, turn: r.turn, tool: r.tool })
  if (r.chatId) {
    loadTurns().set(key, { before: made.point.id, at: Date.now(), chatId: r.chatId, turn: r.turn })
    void made.done.then(saveTurns).catch(() => {})
  }
  return { id: made.point.id, created: made.created }
}

function turnEnd(r: { chatId: ID; turn: string }): void {
  const key = `${r.chatId}|${r.turn}`
  const ref = loadTurns().get(key)
  if (!ref || ref.after) return
  const made = makePoint('after', 'agent', 'After an agent’s changes', { chatId: r.chatId, turn: r.turn })
  ref.after = made.point.id
  void made.done.then(saveTurns).catch(() => {})
}

/** For other services: a point before something big happens to the user's data (one a minute at most). */
let lastRisky = 0
export function riskyPoint(reason: string): void {
  if (Date.now() - lastRisky < 60_000 || !settingsOf().auto) return
  lastRisky = Date.now()
  makePoint('manual', 'app', reason)
}

export function registerBackups(): void {
  handle('backup:list', async () => {
    await chain
    await written()
    return sorted().map((m) => m.point)
  })
  handle('backup:create', (o) =>
    serial(async () => {
      const made = makePoint('manual', 'user', o?.label ? `“${o.label}”` : 'Made by you', o?.label ? { label: o.label } : {}, false)
      await made.done
      return made.point
    })
  )
  handle('backup:auto', (r) => serial(async () => autoPoint(r)))
  handle('backup:turnEnd', (r) => serial(async () => turnEnd(r)))
  handle('backup:diff', (id) => serial(async () => (await written(), diff(id))))
  handle('backup:restore', (id, o) => serial(async () => (await written(), restore(id, o ?? {}))))
  handle('backup:turnChanges', (chatId, turn) => serial(async () => (await written(), turnChanges(chatId, turn))))
  handle('backup:undoTurn', (chatId, turn, o) => serial(async () => (await written(), undoTurn(chatId, turn, !!o?.force))))
  handle('backup:delete', (id) =>
    serial(async () => {
      dropPoint(id)
      await prune()
    })
  )
  handle('backup:pin', (id, pinned) =>
    serial(async () => {
      const m = manifest(id)
      m.point.pinned = pinned || undefined
      writeAtomic(join(pointDir(), `${id}.json`), JSON.stringify(m))
      emit('backup:changed', sorted().map((x) => x.point))
    })
  )
  handle('backup:usage', async () => {
    await written()
    return { bytes: dirBytes(root()), points: loadManifests().size }
  })
  handle('backup:openFolder', async () => {
    mkdirSync(root(), { recursive: true })
    await shell.openPath(root())
  })
  // A point a day, a minute after start (it also warms the snapshots, so the first agent point is quick).
  setTimeout(() => {
    const newestDaily = sorted().find((m) => m.point.kind === 'daily')
    if (newestDaily && Date.now() - newestDaily.point.at < 20 * HOUR) return
    void serial(async () => {
      const made = makePoint('daily', 'app', 'Daily restore point')
      await made.done
    }).catch((err) => console.warn('[backups] daily point failed', err))
  }, 60_000)
}
