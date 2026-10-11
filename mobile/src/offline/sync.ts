// Back online: settle the phone's offline edits with the PC. Every journaled document is compared with the
// PC's current copy — changed only here (push), changed on both (ask), made here (add), deleted here (ask),
// deleted on the PC while edited here (ask) — plus documents only the PC changed meanwhile (pull, listed so
// either side can be kept). The user picks per item in the sync sheet; then each item is applied on its own:
// its phone-made pictures upload first, their ids are remapped, the document is written, the journal entry
// cleared. Choices are saved before applying, so a restart mid-way resumes where it stopped.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { AppSettings, Asset, DbSince } from '@shared/types'
import { errorText } from '@/lib/api'
import { loadCollection, pcCopy, reloadLoaded } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { link, useLink } from '@mobile/bridge/connection'
import { clearEntry, entries, entry, journalPut, rebaseEntry, rewriteEntry, saveJournal, useJournal, type JournalEntry } from './journal'
import { isLocalId, localAssets, retireUploaded, uploadLocal, uploadedMap, useLocalAssets } from './local-assets'
import { want } from './media-cache'
import { assetRefs, mirror } from './mirror'
import { clearSettingsQueue, hasPendingSettings, pendingSettings } from './settings-queue'
import { useOfflineMode } from './state'
import { hashDoc, localIdsIn, previewOf, remap, timeOf, titleOf, WRITABLE, type Doc, type WritableCol } from './util'

export type SyncKind =
  /** Changed on this phone only. */
  | 'phone'
  /** Changed on both. */
  | 'both'
  /** Made on this phone. */
  | 'new'
  /** Deleted on this phone. */
  | 'deleted-phone'
  /** Deleted on the PC while this phone changed it. */
  | 'deleted-pc'
  /** Changed on the PC only. */
  | 'pc'

export type SyncChoice = 'phone' | 'pc' | 'both'

export interface SyncSide {
  doc: Doc | null
  at: number
  preview: string
}

export interface SyncItem {
  key: string
  col: WritableCol
  id: string
  kind: SyncKind
  title: string
  phone: SyncSide
  pc: SyncSide
  /** Needs a decision (no safe default). */
  ask: boolean
  choice?: SyncChoice
  status?: 'working' | 'done' | 'error'
  note?: string
}

interface SyncState {
  items: SyncItem[]
  /** Offline edits settled or not, when the user put the sheet away. */
  dismissed: boolean
  done: number
}

export const useSync = create<SyncState>(() => ({ items: [], dismissed: false, done: 0 }))

type Lists = Record<WritableCol | 'connectors' | 'assets' | 'skills', Doc[]>

// ─── Pulling from the PC ─────────────────────────────────────────────────────

/** Where each collection of the copy stood on the PC at the last pull (`db:since`; this session only). */
const marks: Partial<Record<string, { epoch: string; version: number }>> = {}

/**
 * The PC's current list of one collection — every reconnect used to pull all eight whole (all of a big library's
 * assets twice, with the app's own reload). It comes from the app's cache (`pcCopy`: read once, catching up after a
 * reconnect with only what changed); against an older PC, the whole list as before.
 */
async function pull(col: (typeof PULLED)[number]): Promise<Doc[]> {
  // Read once, into the app's cache (which db:changed keeps current): the copy takes it from there. (The app reads
  // these lists at start anyway — leaving it to the app pulled each twice, measured 7.5 vs 14.8 MB with a big library.)
  await loadCollection(col).catch(() => {})
  const cached = (await pcCopy(col)) as Doc[] | null
  if (cached) return cached
  const mark = col === 'assets' ? undefined : marks[col]
  try {
    const r = (await link.call('db:since', [col, mark?.epoch ?? null, mark?.version ?? 0])) as DbSince
    marks[col] = { epoch: r.epoch, version: r.version }
    if (r.full || !mark) return r.docs as Doc[]
    const docs = new Map(mirror.list(col).map((d) => [d.id, d]))
    for (const d of r.docs as Doc[]) docs.set(d.id, d)
    for (const id of r.deleted) docs.delete(id)
    return [...docs.values()]
  } catch {
    delete marks[col]
    return ((await link.call('db:list', [col])) as Doc[]) ?? []
  }
}
const PULLED = ['connectors', 'scripts', 'skills', 'characters', 'scenarios', 'adventures', 'chats', 'assets'] as const

async function fetchPc(): Promise<{ lists: Lists; settings: AppSettings }> {
  const lists = {} as Lists
  // One at a time: the link stays free for whatever the user does meanwhile.
  for (const col of PULLED) lists[col] = await pull(col)
  const settings = (await link.call('settings:get', [])) as AppSettings
  return { lists, settings }
}

/** Put the PC's state into the mirror; keep only the assets something points at; cache their pictures. */
function commit(lists: Lists, settings: AppSettings): void {
  for (const col of ['connectors', 'skills', ...WRITABLE] as const) mirror.replace(col, lists[col])
  mirror.setSettings(settings)
  // Assets last: they're filtered by what the documents (and the phone's pending edits) point at.
  const refs = mirror.referencedAssets()
  for (const e of entries()) for (const id of assetRefs(e.col, e.doc)) refs.add(id)
  const assets = lists.assets.filter((a) => refs.has(a.id))
  mirror.replace('assets', assets)
  const pairing = useLink.getState().pairing
  mirror.setMeta({ syncedAt: Date.now(), pcId: pairing?.pcId, pcName: pairing?.pcName })
  void mirror.flush()
  queuePictures()
}

/** Pictures for the offline copy, most useful first: covers, then recently played stories, then characters. */
export function queuePictures(): void {
  const asset = (id: unknown): Asset | undefined => (typeof id === 'string' ? mirror.asset(id) : undefined)
  const advs = mirror.list('adventures').sort((a, b) => timeOf(b) - timeOf(a)) as unknown as {
    coverAssetId?: string
    cards?: { imageAssetId?: string }[]
    actions?: { media?: { assetId: string }[] }[]
    scene?: { places?: { stillAssetId?: string }[] }
  }[]
  const scs = mirror.list('scenarios') as unknown as { coverAssetId?: string; cards?: { imageAssetId?: string }[] }[]
  const chars = mirror.list('characters') as unknown as { referenceAssetId?: string; sheet?: Record<string, string> }[]
  const order: (Asset | undefined)[] = [
    ...advs.map((a) => asset(a.coverAssetId)),
    ...scs.map((s) => asset(s.coverAssetId)),
    ...chars.map((c) => asset(c.sheet?.front ?? c.referenceAssetId)),
    asset(mirror.settings?.persona?.avatarAssetId),
    // Recent turns first within each story.
    ...advs.flatMap((a) => [...(a.actions ?? [])].reverse().flatMap((x) => (x.media ?? []).map((m) => asset(m.assetId)))),
    ...advs.flatMap((a) => [...(a.cards ?? []).map((c) => asset(c.imageAssetId)), ...(a.scene?.places ?? []).map((p) => asset(p.stillAssetId))]),
    ...scs.flatMap((s) => (s.cards ?? []).map((c) => asset(c.imageAssetId))),
    ...chars.flatMap((c) => [asset(c.referenceAssetId), ...Object.values(c.sheet ?? {}).map(asset)])
  ]
  want(order)
}

// ─── Building the review ─────────────────────────────────────────────────────

const side = (col: WritableCol, doc: Doc | null | undefined): SyncSide => ({ doc: doc ?? null, at: timeOf(doc), preview: previewOf(col, doc) })

function classify(e: JournalEntry & { col: WritableCol }, pc: Doc | undefined): SyncItem | null {
  const pcChanged = e.base === null ? !!pc : !pc || hashDoc(pc) !== e.base
  const base = { key: `${e.col}:${e.id}`, col: e.col, id: e.id, title: titleOf(e.col, e.doc ?? pc), phone: side(e.col, e.doc), pc: side(e.col, pc) }
  const saved = e.choice
  if (e.doc === null) {
    if (!pc) return null // Gone on both.
    return { ...base, kind: 'deleted-phone', ask: true, choice: saved }
  }
  if (e.base === null && !pc) return { ...base, kind: 'new', ask: false, choice: saved ?? 'phone' }
  if (!pc) return { ...base, kind: 'deleted-pc', ask: true, choice: saved }
  if (hashDoc(pc) === hashDoc(e.doc)) return null // Same on both.
  return pcChanged ? { ...base, kind: 'both', ask: true, choice: saved } : { ...base, kind: 'phone', ask: false, choice: saved ?? 'phone' }
}

let offlineSince = 0
let lastOutageMs = 0

export function noteOutage(start: number | null): void {
  if (start) offlineSince = start
  else if (offlineSince) {
    lastOutageMs = Date.now() - offlineSince
    offlineSince = 0
  }
}

let running: Promise<void> | null = null

/** Reconnected: settle offline edits (or just refresh the copy when there are none). */
export function startSync(): Promise<void> {
  running ??= runSync().finally(() => {
    running = null
  })
  return running
}

async function runSync(): Promise<void> {
  const mode = useOfflineMode.getState()
  const journaled = entries()
  if (!journaled.length && !hasPendingSettings()) {
    // Nothing to settle: back to the PC right away, refresh the copy in the background.
    await release(mode.dataLocal)
    setTimeout(() => void refresh(), 1500)
    return
  }
  // While the phone's edits wait for a decision, they are what the app shows.
  useOfflineMode.setState({ sync: 'checking', dataLocal: true })
  if (!mode.dataLocal) void reloadLoaded().catch(() => undefined)
  try {
    await pushSettings()
    const { lists, settings } = await fetchPc()
    // Journal entries for PC pictures' metadata: the phone's edit wins quietly (not worth a question).
    for (const e of journaled.filter((x) => x.col === 'assets')) {
      const pc = lists.assets.find((a) => a.id === e.id)
      if (pc && e.doc) await link.call('db:put', ['assets', e.doc]).catch(() => undefined)
      clearEntry('assets', e.id)
    }
    const items: SyncItem[] = []
    for (const e of entries()) {
      if (e.col === 'assets') continue
      const pc = lists[e.col as WritableCol].find((d) => d.id === e.id)
      const item = classify(e as JournalEntry & { col: WritableCol }, pc)
      if (item) items.push(item)
      else clearEntry(e.col, e.id)
    }
    // What changed only on the PC meanwhile (compared with the copy the phone had).
    for (const col of WRITABLE) {
      for (const pc of lists[col]) {
        if (items.some((i) => i.col === col && i.id === pc.id)) continue
        const had = mirror.get(col, pc.id)
        if (had && hashDoc(had) !== hashDoc(pc)) items.push({ key: `${col}:${pc.id}`, col, id: pc.id, kind: 'pc', title: titleOf(col, pc), phone: side(col, had), pc: side(col, pc), ask: false, choice: 'pc' })
      }
    }
    const fromPhone = items.filter((i) => i.kind !== 'pc')
    if (!fromPhone.length) {
      commit(lists, settings)
      await release(true)
      return
    }
    useSync.setState({ items: sortItems(items), dismissed: false, done: 0 })
    // Choices saved before a restart: carry on without asking again.
    const decided = fromPhone.every((i) => !!entries().find((e) => `${e.col}:${e.id}` === i.key)?.choice)
    // A short blip with only this phone's edits (nothing to decide): apply them quietly.
    const quiet = !mode.coldStart && lastOutageMs > 0 && lastOutageMs < 60_000 && fromPhone.every((i) => !i.ask) && items.every((i) => i.kind !== 'pc')
    if (decided || quiet) {
      await apply(lists, settings)
      return
    }
    pendingLists = { lists, settings }
    useOfflineMode.setState({ sync: 'review', sheet: true })
  } catch (err) {
    console.warn('[offline] sync check failed', err)
    useOfflineMode.setState({ sync: 'idle' })
    // Try again on the next connection (or from the PC pill); meanwhile the PC's data is shown and the edits wait.
    await release(true)
  }
}

let pendingLists: { lists: Lists; settings: AppSettings } | null = null

const KIND_ORDER: Record<SyncKind, number> = { both: 0, 'deleted-pc': 1, 'deleted-phone': 2, phone: 3, new: 4, pc: 5 }
function sortItems(items: SyncItem[]): SyncItem[] {
  return items.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || Math.max(b.phone.at, b.pc.at) - Math.max(a.phone.at, a.pc.at))
}

async function pushSettings(): Promise<void> {
  if (!hasPendingSettings()) return
  try {
    const s = (await link.call('settings:update', [pendingSettings()])) as AppSettings
    await clearSettingsQueue()
    useSettings.setState({ settings: s })
  } catch (err) {
    console.warn('[offline] settings not sent yet', err)
  }
}

/** Documents back to the PC; the renderer re-reads what it shows. */
async function release(reload: boolean): Promise<void> {
  useOfflineMode.setState({ dataLocal: false, sync: 'idle', sheet: false })
  if (reload) await reloadLoaded().catch(() => undefined)
}

/** Refresh the copy from the PC (the mirror is always the PC's state; offline edits live in the journal). */
export async function refresh(): Promise<void> {
  if (useLink.getState().state !== 'ready' || useOfflineMode.getState().sync !== 'idle') return
  try {
    const { lists, settings } = await fetchPc()
    if (useLink.getState().state !== 'ready' || useOfflineMode.getState().engaged) return
    commit(lists, settings)
    await uploadLeftovers()
  } catch (err) {
    console.warn('[offline] refresh failed', err)
  }
}

// ─── The user's choices ──────────────────────────────────────────────────────

export function choose(key: string, choice: SyncChoice): void {
  useSync.setState((s) => ({ items: s.items.map((i) => (i.key === key ? { ...i, choice } : i)) }))
}

export function chooseAll(choice: 'phone' | 'pc'): void {
  useSync.setState((s) => ({ items: s.items.map((i) => (i.status === 'done' ? i : { ...i, choice })) }))
}

/** Put the sheet away: the PC's data shows again; the phone's edits wait (the PC pill offers them again). */
export async function later(): Promise<void> {
  useSync.setState({ dismissed: true })
  await release(true)
}

/** Open the sheet again (PC pill / link sheet). */
export async function reopen(): Promise<void> {
  if (useLink.getState().state !== 'ready') {
    toast.info('Your PC is away', 'The changes sync when it’s back.')
    return
  }
  useSync.setState({ dismissed: false })
  useOfflineMode.setState({ dataLocal: true })
  await reloadLoaded().catch(() => undefined)
  await startSync()
  if (useOfflineMode.getState().sync === 'idle' && !entries().length) toast.success('Everything is in sync')
}

/** Apply the choices, one document at a time. */
export async function applyChoices(): Promise<void> {
  const ctx = pendingLists ?? (await fetchPc().catch(() => null))
  if (!ctx) {
    toast.error("Couldn't reach your PC", 'Try again in a moment.')
    return
  }
  await apply(ctx.lists, ctx.settings)
}

async function apply(lists: Lists, settings: AppSettings): Promise<void> {
  useOfflineMode.setState({ sync: 'applying' })
  // Remember every choice first: a restart mid-way resumes instead of asking again.
  for (const i of useSync.getState().items) {
    if (!i.choice) continue
    const cur = entries().find((e) => e.col === i.col && e.id === i.id)
    if (cur) useJournal.setState((s) => ({ entries: { ...s.entries, [i.key]: { ...cur, choice: i.choice } as JournalEntry } }))
    // Keeping this phone's older copy of something only the PC changed: make it an edit to push.
    else if (i.kind === 'pc' && i.choice !== 'pc' && i.phone.doc) {
      journalPut(i.col, i.phone.doc)
      const e = entries().find((x) => x.col === i.col && x.id === i.id)
      if (e) useJournal.setState((s) => ({ entries: { ...s.entries, [i.key]: { ...e, base: hashDoc(i.pc.doc), choice: i.choice } as JournalEntry } }))
    }
  }
  await saveJournal()

  let ok = 0
  let failed = 0
  for (const item of useSync.getState().items) {
    if (!item.choice || item.status === 'done') continue
    mark(item.key, { status: 'working', note: undefined })
    try {
      await applyOne(item, lists)
      mark(item.key, { status: 'done', note: undefined })
      ok++
    } catch (err) {
      failed++
      mark(item.key, { status: 'error', note: errorText(err) })
    }
  }
  const left = useSync.getState().items.filter((i) => i.status !== 'done' && i.kind !== 'pc')
  if (failed || left.some((i) => !i.choice)) {
    // Keep the sheet open with what's left (errors show on their rows).
    pendingLists = { lists: await fetchPc().then((x) => x.lists).catch(() => lists), settings }
    useOfflineMode.setState({ sync: 'review' })
    if (failed) toast.error(`${failed} item${failed === 1 ? '' : 's'} didn't sync`, 'Check your connection and try again.')
    return
  }
  // All settled: refresh the copy from the PC and hand documents back to it.
  pendingLists = null
  try {
    const fresh = await fetchPc()
    commit(fresh.lists, fresh.settings)
  } catch {
    /* next connection */
  }
  await uploadLeftovers()
  useSync.setState({ items: [], done: ok })
  await release(true)
  const n = ok
  if (n) toast.success(`Synced ${n} item${n === 1 ? '' : 's'} with your PC`)
}

function mark(key: string, p: Partial<SyncItem>): void {
  useSync.setState((s) => ({ items: s.items.map((i) => (i.key === key ? { ...i, ...p } : i)) }))
}

/** Upload the phone-made pictures a document points at, then swap their ids for the PC's. */
async function withPcIds(doc: Doc, onProgress?: (n: number, of: number) => void): Promise<Doc> {
  const ids = [...localIdsIn(doc, isLocalId)]
  for (const [i, id] of ids.entries()) {
    onProgress?.(i, ids.length)
    await uploadLocal(id)
  }
  return remap(doc, uploadedMap())
}

async function applyOne(item: SyncItem, lists: Lists): Promise<void> {
  const { col, id } = item
  const pcNow = lists[col].find((d) => d.id === id) ?? null
  // The phone's edit as it is now, not as it was when the review was built: a still or a turn that landed while the
  // sheet was open is part of it.
  const before = entry(col, id)
  const phone = before ? before.doc : item.phone.doc
  // What the PC holds once this item is applied (the entry is measured against it if the phone moved on meanwhile).
  let pcAfter: Doc | null = pcNow
  const progress = (n: number, of: number): void => mark(item.key, { note: `Uploading pictures ${n + 1}/${of}` })
  if (item.choice === 'pc') {
    // The PC's version stays; the mirror follows it.
    if (pcNow) mirror.put(col, pcNow)
    else mirror.remove(col, id)
  } else if (item.choice === 'phone') {
    if (!phone) {
      await link.call('db:delete', [col, id])
      mirror.remove(col, id)
      pcAfter = null
    } else {
      const doc = await withPcIds(phone, progress)
      // Pictures uploading take a while: an edit made meanwhile stays in the journal (not overwritten by this copy).
      if (entry(col, id)?.at === before?.at) rewriteEntry(col, id, doc)
      await link.call('db:put', [col, doc])
      mirror.put(col, doc)
      pcAfter = doc
    }
  } else if (item.choice === 'both' && phone) {
    // Keep both: the phone's becomes a copy next to the PC's.
    const copyId = nanoid(10)
    const title = `${titleOf(col, phone)} (phone copy)`
    const named = 'title' in phone ? { title } : 'name' in phone ? { name: title } : {}
    const doc = await withPcIds({ ...phone, ...named, id: copyId, updatedAt: Date.now() }, progress)
    await link.call('db:put', [col, doc])
    mirror.put(col, doc)
    if (pcNow) mirror.put(col, pcNow)
  }
  // Edited again on the phone while this ran: keep that edit for the next sync instead of dropping it.
  const now = entry(col, id)
  if (now && before && now.at !== before.at) rebaseEntry(col, id, pcAfter)
  else clearEntry(col, id)
  await saveJournal()
}

/** Pictures made on the phone that nothing synced points at (a still in Create, a discarded version's): into the library anyway. */
async function uploadLeftovers(): Promise<void> {
  const used = new Set<string>()
  for (const e of entries()) if (e.doc) for (const id of localIdsIn(e.doc, isLocalId)) used.add(id)
  for (const a of localAssets()) {
    if (useLocalAssets.getState().items[a.id]?.pcId) continue
    try {
      await uploadLocal(a.id)
    } catch (err) {
      console.warn('[offline] could not upload', a.id, err)
    }
  }
  await retireUploaded(used)
}
