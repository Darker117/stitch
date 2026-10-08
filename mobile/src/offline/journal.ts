// Edits made on the phone while its PC was away, kept on top of the mirror (which stays the PC's state).
// One entry per document: the phone's version (or null = deleted) and the hash of the PC version it started
// from, so the sync on reconnect can tell "changed only here" from "changed on both". Written to disk right
// away (and on pause), so a restart mid-way loses nothing.
import { create } from 'zustand'
import { readJson, writeJson } from './fsio'
import { mirror } from './mirror'
import { hashDoc, type Doc, type WritableCol } from './util'

export interface JournalEntry {
  col: WritableCol | 'assets'
  id: string
  /** Hash of the PC's document when the phone first changed it; null = it didn't exist on the PC (made here). */
  base: string | null
  /** The PC's version when the phone first changed it (for "last edit" on the PC side and Keep both). */
  baseAt?: number
  /** The phone's version; null = deleted on the phone. */
  doc: Doc | null
  at: number
  /** What the user chose in the sync sheet (saved before applying, so a restart resumes). */
  choice?: 'phone' | 'pc' | 'both'
}

const FILE = 'offline/journal.json'
const key = (col: string, id: string): string => `${col}:${id}`

interface JournalState {
  entries: Record<string, JournalEntry>
}

export const useJournal = create<JournalState>(() => ({ entries: {} }))

let loaded: Promise<void> | null = null
let saving: Promise<void> = Promise.resolve()
let timer: ReturnType<typeof setTimeout> | null = null

export function loadJournal(): Promise<void> {
  loaded ??= readJson<Record<string, JournalEntry>>(FILE).then((e) => {
    if (e) useJournal.setState({ entries: { ...e, ...useJournal.getState().entries } })
  })
  return loaded
}

export function saveJournal(): Promise<void> {
  if (timer) clearTimeout(timer)
  timer = null
  const snapshot = useJournal.getState().entries
  saving = saving.then(() => writeJson(FILE, snapshot)).catch((err) => console.warn('[offline] journal not saved', err))
  return saving
}

function scheduleSave(): void {
  if (timer) return
  timer = setTimeout(() => void saveJournal(), 250)
}

export function entry(col: string, id: string): JournalEntry | undefined {
  return useJournal.getState().entries[key(col, id)]
}

export function entries(): JournalEntry[] {
  return Object.values(useJournal.getState().entries)
}

/** The phone's current view of a document: its own edit, else the PC's copy. */
export function overlayGet(col: WritableCol | 'assets', id: string): Doc | null {
  const e = entry(col, id)
  if (e) return e.doc
  return (mirror.get(col, id) as Doc | undefined) ?? null
}

export function overlayList(col: WritableCol | 'assets'): Doc[] {
  const out = new Map<string, Doc>()
  for (const d of mirror.list(col)) out.set(d.id, d)
  for (const e of entries()) {
    if (e.col !== col) continue
    if (e.doc) out.set(e.id, e.doc)
    else out.delete(e.id)
  }
  return [...out.values()]
}

/** Record a write made on the phone. */
export function journalPut(col: WritableCol | 'assets', doc: Doc): void {
  const k = key(col, doc.id)
  const cur = useJournal.getState().entries[k]
  const pc = mirror.get(col, doc.id)
  const next: JournalEntry = cur
    ? { ...cur, doc, at: Date.now() }
    : { col, id: doc.id, base: pc ? hashDoc(pc) : null, baseAt: pc ? ((pc.updatedAt as number) ?? undefined) : undefined, doc, at: Date.now() }
  useJournal.setState((s) => ({ entries: { ...s.entries, [k]: next } }))
  scheduleSave()
}

/** Record a delete made on the phone (something made here and deleted here is simply forgotten). */
export function journalDelete(col: WritableCol | 'assets', id: string): void {
  const k = key(col, id)
  const cur = useJournal.getState().entries[k]
  const pc = mirror.get(col, id)
  if (!pc && (!cur || cur.base === null)) {
    if (cur) {
      useJournal.setState((s) => {
        const { [k]: _, ...rest } = s.entries
        return { entries: rest }
      })
      scheduleSave()
    }
    return
  }
  const next: JournalEntry = cur ? { ...cur, doc: null, at: Date.now() } : { col, id, base: pc ? hashDoc(pc) : null, baseAt: pc?.updatedAt as number | undefined, doc: null, at: Date.now() }
  useJournal.setState((s) => ({ entries: { ...s.entries, [k]: next } }))
  scheduleSave()
}

/** Done with an entry (synced either way). */
export function clearEntry(col: string, id: string): void {
  const k = key(col, id)
  if (!useJournal.getState().entries[k]) return
  useJournal.setState((s) => {
    const { [k]: _, ...rest } = s.entries
    return { entries: rest }
  })
  scheduleSave()
}

/**
 * The PC now has `pc` (what a sync just wrote, or kept), but the phone's edit moved on while it synced: the entry
 * stays, measured against that, so the next sync offers the newer edit.
 */
export function rebaseEntry(col: string, id: string, pc: Doc | null): void {
  const k = key(col, id)
  const cur = useJournal.getState().entries[k]
  if (!cur) return
  useJournal.setState((s) => ({ entries: { ...s.entries, [k]: { ...cur, base: pc ? hashDoc(pc) : null, baseAt: pc ? ((pc.updatedAt as number) ?? undefined) : undefined } } }))
  scheduleSave()
}

/** Replace an entry's document (e.g. ids remapped after uploading its pictures). */
export function rewriteEntry(col: string, id: string, doc: Doc | null): void {
  const k = key(col, id)
  const cur = useJournal.getState().entries[k]
  if (!cur) return
  useJournal.setState((s) => ({ entries: { ...s.entries, [k]: { ...cur, doc } } }))
  scheduleSave()
}
