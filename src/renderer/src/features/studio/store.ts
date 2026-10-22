// Editor session state: the working copy of the timeline, undo/redo, selection,
// zoom and the source (clip viewer) asset. Saves back to the document store.
import { create } from 'zustand'
import type { ID, Timeline, TimelinePending } from '@shared/types'
import { db } from '@/stores/db'
import { clock } from './clock'
import { timelineDuration } from './model'

const HISTORY = 200

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

/** What the Extend dialog continues: a clip on the timeline, or a library clip (appended when it's queued). */
export interface ExtendTarget {
  assetId: ID
  clipId?: ID
  /** Start from this source time instead of the clip's last frame. */
  from?: number
}

interface EditorState {
  tl: Timeline | null
  past: Timeline[]
  future: Timeline[]
  selection: ID[]
  /** px per second */
  zoom: number
  snapping: boolean
  sourceId: ID | null
  /** In/out marks per source asset. */
  marks: Record<ID, { in?: number; out?: number }>
  saveState: SaveState
  /**
   * Gen Space, the Edit tab (FilmCraft) and the Effects tab (EffectCraft); `editor` = Stitch's classic editor, used
   * where ArtCraft's engines aren't (an older PC behind a phone, a build without them) and on phones.
   */
  tab: 'editor' | 'gen' | 'edit' | 'effects'
  inspector: boolean
  /** Which monitor answers Space / J K L. */
  focus: 'program' | 'source'
  /** The Extend dialog's clip, while it's open. */
  extend: ExtendTarget | null
}

export const useEditor = create<EditorState>(() => ({
  tl: null,
  past: [],
  future: [],
  selection: [],
  zoom: 60,
  snapping: true,
  sourceId: null,
  marks: {},
  saveState: 'saved',
  tab: 'editor',
  inspector: true,
  focus: 'program',
  extend: null
}))

// ─── Persistence ─────────────────────────────────────────────────────────────

let saveTimer: ReturnType<typeof setTimeout> | null = null
let saving: Promise<void> = Promise.resolve()
/** The timeline as the document last had it (loaded, saved from here — once the write is in — or taken from elsewhere): the merge base. */
let base: Timeline | null = null
/** `updatedAt`s this editor wrote or already took, so their echoes aren't taken as changes from elsewhere. */
const seen = new Set<number>()
const remember = (at: number): void => {
  seen.add(at)
  if (seen.size > 40) seen.delete(seen.values().next().value as number)
}

function scheduleSave(): void {
  useEditor.setState({ saveState: 'dirty' })
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void flushSave(), 650)
}

/** Write the working copy now (used before export and when leaving). */
export async function flushSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const tl = useEditor.getState().tl
  if (!tl || useEditor.getState().saveState === 'saved') return saving
  useEditor.setState({ saveState: 'saving' })
  const snapshot = tl
  const at = Date.now()
  remember(at)
  const written = { ...snapshot, updatedAt: at }
  saving = saving
    .then(() => db.update('timelines', snapshot.id, () => written))
    .then(() => {
      if (base?.id === written.id) base = written
      if (useEditor.getState().tl === snapshot) useEditor.setState({ saveState: 'saved' })
    })
    .catch(() => useEditor.setState({ saveState: 'error' }))
  return saving
}

/** History steps restore clips and tracks, never the extensions still on their way (they'd land twice or not at all). */
function keepPending(snapshot: Timeline, cur: Timeline): Timeline {
  return snapshot.pending === cur.pending ? snapshot : { ...snapshot, pending: cur.pending }
}

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

/** Items by id, three ways: what the other side changed is taken unless this side changed the same item too. */
function mergeById<T extends { id: ID }>(base: T[], mine: T[], theirs: T[]): T[] {
  const b = new Map(base.map((x) => [x.id, x]))
  const t = new Map(theirs.map((x) => [x.id, x]))
  const out: T[] = []
  for (const m of mine) {
    const was = b.get(m.id)
    const now = t.get(m.id)
    if (!now) {
      // Removed there: gone here too, unless it's new here or edited here since.
      if (!was || !same(was, m)) out.push(m)
    } else out.push(was && same(was, m) ? now : m)
  }
  const kept = new Set(mine.map((x) => x.id))
  for (const x of theirs) if (!kept.has(x.id) && !b.has(x.id)) out.push(x)
  return out
}

/** The working copy with the changes made elsewhere since `base`; this side's own edits win where both changed something. */
function mergeTimeline(base: Timeline, mine: Timeline, theirs: Timeline): Timeline {
  const out = { ...mine } as Record<string, unknown>
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (k === 'clips' || k === 'tracks' || k === 'updatedAt') continue
    const key = k as keyof Timeline
    if (same(base[key], mine[key])) out[k] = theirs[key]
  }
  const t = out as unknown as Timeline
  return { ...t, tracks: mergeById(base.tracks, mine.tracks, theirs.tracks), clips: mergeById(base.clips, mine.clips, theirs.clips), updatedAt: theirs.updatedAt }
}

function syncClock(tl: Timeline): void {
  clock.duration = timelineDuration(tl)
  clock.fps = tl.fps
  if (clock.time > clock.duration) clock.seek(clock.duration)
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export const editor = {
  get: () => useEditor.getState(),
  tl: (): Timeline => useEditor.getState().tl!,

  load(tl: Timeline): void {
    const prev = useEditor.getState().tl
    if (prev?.id === tl.id) return
    useEditor.setState({ tl, past: [], future: [], selection: [], saveState: 'saved' })
    base = tl
    remember(tl.updatedAt)
    clock.pause()
    syncClock(tl)
    clock.seek(0)
  },

  /**
   * The open timeline's document changed somewhere else — another device (the PC landing a Director shot while a
   * tablet has the timeline open), an agent there: take it as one undo step, merged with edits here that aren't
   * saved yet (those win where both touched the same clip), so neither side's save drops the other's work.
   */
  adopt(doc: Timeline): void {
    const { tl, past, selection, saveState } = useEditor.getState()
    if (!tl || doc.id !== tl.id || seen.has(doc.updatedAt)) return
    remember(doc.updatedAt)
    const clean = saveState === 'saved' && !!base && same({ ...base, updatedAt: 0 }, { ...tl, updatedAt: 0 })
    const next = clean || !base ? doc : mergeTimeline(base, tl, doc)
    base = doc
    if (same({ ...next, updatedAt: 0 }, { ...tl, updatedAt: 0 })) return
    const ids = new Set(next.clips.map((c) => c.id))
    useEditor.setState({ tl: next, past: [...past, tl].slice(-HISTORY), future: [], selection: selection.filter((id) => ids.has(id)) })
    syncClock(next)
    // What's merged here isn't in the document yet.
    if (next !== doc) scheduleSave()
  },

  unload(): void {
    void flushSave()
    clock.pause()
    useEditor.setState({ tl: null, past: [], future: [], selection: [], extend: null })
  },

  /** Apply an edit as one undo step. */
  commit(fn: (tl: Timeline) => Timeline, selection?: ID[]): void {
    const { tl, past } = useEditor.getState()
    if (!tl) return
    const next = fn(tl)
    if (next === tl) return
    useEditor.setState({
      tl: next,
      past: [...past, tl].slice(-HISTORY),
      future: [],
      ...(selection ? { selection } : {})
    })
    syncClock(next)
    scheduleSave()
  },

  // Gestures (drag/trim): preview freely, then land as a single undo step.
  gestureBase: null as Timeline | null,
  begin(): void {
    editor.gestureBase = useEditor.getState().tl
  },
  preview(fn: (tl: Timeline) => Timeline): void {
    const { tl } = useEditor.getState()
    if (!tl) return
    const next = fn(tl)
    useEditor.setState({ tl: next })
    syncClock(next)
  },
  end(finalize?: (tl: Timeline) => Timeline): void {
    const base = editor.gestureBase
    editor.gestureBase = null
    let { tl } = useEditor.getState()
    if (!tl || !base) return
    if (finalize) {
      tl = finalize(tl)
      useEditor.setState({ tl })
      syncClock(tl)
    }
    if (tl === base) return
    useEditor.setState((s) => ({ past: [...s.past, base].slice(-HISTORY), future: [] }))
    scheduleSave()
  },
  cancelGesture(): void {
    const base = editor.gestureBase
    editor.gestureBase = null
    const cur = useEditor.getState().tl
    if (base) {
      const restored = cur ? keepPending(base, cur) : base
      useEditor.setState({ tl: restored })
      syncClock(restored)
    }
  },

  undo(): void {
    const { tl, past, future } = useEditor.getState()
    if (!tl || !past.length) return
    const prev = keepPending(past[past.length - 1], tl)
    useEditor.setState({ tl: prev, past: past.slice(0, -1), future: [tl, ...future].slice(0, HISTORY) })
    editor.pruneSelection()
    syncClock(prev)
    scheduleSave()
  },

  redo(): void {
    const { tl, past, future } = useEditor.getState()
    if (!tl || !future.length) return
    const next = keepPending(future[0], tl)
    useEditor.setState({ tl: next, past: [...past, tl].slice(-HISTORY), future: future.slice(1) })
    editor.pruneSelection()
    syncClock(next)
    scheduleSave()
  },

  pruneSelection(): void {
    const { tl, selection } = useEditor.getState()
    if (!tl) return
    const ids = new Set(tl.clips.map((c) => c.id))
    const kept = selection.filter((id) => ids.has(id))
    if (kept.length !== selection.length) useEditor.setState({ selection: kept })
  },

  select(ids: ID[]): void {
    useEditor.setState({ selection: ids })
  },

  toggleSelect(id: ID): void {
    const { selection } = useEditor.getState()
    useEditor.setState({ selection: selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id] })
  },

  setZoom(z: number): void {
    useEditor.setState({ zoom: z })
  },

  /** Add, update or drop extensions on their way — saved, but outside undo history. */
  setPending(fn: (pending: TimelinePending[]) => TimelinePending[]): void {
    const { tl } = useEditor.getState()
    if (!tl) return
    const pending = fn(tl.pending ?? [])
    useEditor.setState({ tl: { ...tl, pending: pending.length ? pending : undefined } })
    scheduleSave()
  },

  openExtend(target: ExtendTarget): void {
    useEditor.setState({ extend: target })
  },

  closeExtend(): void {
    useEditor.setState({ extend: null })
  },

  setSource(id: ID | null): void {
    useEditor.setState({ sourceId: id, focus: id ? 'source' : 'program' })
  },

  setMark(assetId: ID, which: 'in' | 'out', t: number | undefined): void {
    const { marks } = useEditor.getState()
    const cur = { ...(marks[assetId] ?? {}) }
    cur[which] = t
    if (cur.in !== undefined && cur.out !== undefined && cur.out <= cur.in) {
      if (which === 'in') cur.out = undefined
      else cur.in = undefined
    }
    useEditor.setState({ marks: { ...marks, [assetId]: cur } })
  }
}
