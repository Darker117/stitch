// The DAW session: the open project's working copy, undo/redo (label-merged steps, gestures), debounced
// autosave to `dawProjects`, automatic version snapshots in `dawVersions`, selection, transport and panel.
// Transport calls go to the Web Audio engine (engine.ts), which writes playback state back here.
import { create } from 'zustand'
import { nanoid } from 'nanoid'
import type { DawClip, DawEffect, DawProject, DawTrack, DawVersion } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { invoke, on } from '@/lib/api'
import { useToasts } from '@/stores/toast'
import type { DawPanel, DawState, DawTransport, FxTarget } from './contract'
import { fxRegistry, instruments } from './fx/registry'
import { engine } from './engine'
import { makeTrack, midiLength, migrate, share, syncTakes } from './model'
import { setStudioSettings, useStudioSettings } from './settings'

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

export interface DawStore extends DawState {
  saveState: SaveState
  /** load() found no such project. */
  missing: boolean
  /** While recording: the track, where the take starts on the timeline. */
  rec: { trackId: ID; from: number } | null
  setTransport(patch: Partial<DawTransport>): void
  /** Drags: changes preview freely and land as one undo step on `endGesture`. */
  beginGesture(): void
  endGesture(): void
  cancelGesture(): void
  /** View state kept with the project (zoom, scroll, header width) — saved, never an undo step. */
  setView(patch: NonNullable<DawProject['view']>): void
  unload(): Promise<void>
  /** Write the working copy now. */
  flush(): Promise<void>
}

const HISTORY = 300
const MERGE_MS = 600
const AUTO_VERSION_MS = 4 * 60_000
const AUTO_VERSIONS_KEPT = 40
export const AUTO_LABEL = 'Autosave'

let past: DawProject[] = []
let future: DawProject[] = []
let lastLabel: string | undefined
let lastAt = 0
let gestureBase: DawProject | null = null
let gestureDepth = 0
let loading: { id: ID; p: Promise<void> } | null = null

let saveTimer: ReturnType<typeof setTimeout> | null = null
let saving: Promise<void> = Promise.resolve()
let lastVersionAt = 0
let editedSinceVersion = false

const settings = useStudioSettings.getState()

export const useDaw = create<DawStore>((set, get) => {
  function commit(next: DawProject, label?: string): void {
    const cur = get().project
    if (!cur || next === cur) return
    if (!gestureBase) {
      const now = Date.now()
      const merge = !!label && label === lastLabel && now - lastAt < MERGE_MS
      if (!merge) past = [...past, cur].slice(-HISTORY)
      lastLabel = label
      lastAt = now
      future = []
    }
    set({ project: next, canUndo: past.length > 0 || !!gestureBase, canRedo: false })
    editedSinceVersion = true
    scheduleSave()
  }

  function pruneSelection(p: DawProject): void {
    const sel = get().selection
    const clipIds = new Set(p.tracks.flatMap((t) => t.clips.map((c) => c.id)))
    const kept = sel.clipIds.filter((id) => clipIds.has(id))
    const trackOk = !sel.trackId || sel.trackId === 'master' || p.tracks.some((t) => t.id === sel.trackId)
    if (kept.length !== sel.clipIds.length || !trackOk) set({ selection: { ...sel, clipIds: kept, trackId: trackOk ? sel.trackId : undefined } })
  }

  async function loadProject(id: ID): Promise<void> {
    await get().unload()
    const doc = db.get('dawProjects', id) ?? ((await invoke('db:get', 'dawProjects', id)) as DawProject | null)
    if (!doc) {
      set({ project: null, missing: true })
      return
    }
    const project = migrate(doc)
    orphaned = false
    written.clear()
    past = []
    future = []
    lastLabel = undefined
    gestureBase = null
    gestureDepth = 0
    lastVersionAt = Date.now()
    editedSinceVersion = false
    set({
      project,
      missing: false,
      selection: { clipIds: [], trackId: project.tracks[0]?.id },
      panel: project.view?.panel ?? null,
      canUndo: false,
      canRedo: false,
      saveState: 'saved',
      rec: null,
      transport: { ...get().transport, playing: false, recording: false, time: project.view?.playhead ?? 0 }
    })
    engine.attach()
    // The project as it was opened is always one restore away.
    void loadCollection('dawVersions').then(() => {
      if (get().project?.id !== id) return
      if (!db.all('dawVersions').some((v) => v.projectId === id)) void saveVersion('Opened', project)
    })
  }

  function fxList(d: DawProject, target: FxTarget): DawEffect[] | undefined {
    return target === 'master' ? d.master.effects : d.tracks.find((t) => t.id === target)?.effects
  }

  return {
    project: null,
    selection: { clipIds: [] },
    transport: { playing: false, recording: false, time: 0, metronome: settings.metronome, countIn: settings.countIn, follow: settings.follow },
    panel: null,
    canUndo: false,
    canRedo: false,
    saveState: 'saved',
    missing: false,
    rec: null,

    load(id) {
      if (get().project?.id === id) return Promise.resolve()
      if (loading?.id === id) return loading.p
      const p = loadProject(id).finally(() => {
        if (loading?.p === p) loading = null
      })
      loading = { id, p }
      return p
    },

    update(fn, label) {
      const cur = get().project
      if (!cur) return
      const draft = structuredClone(cur)
      fn(draft)
      for (const t of draft.tracks) syncTakes(t)
      commit(share(cur, draft), label)
    },

    undo() {
      if (gestureBase) get().endGesture()
      const cur = get().project
      if (!cur || !past.length) return
      const prev = { ...past[past.length - 1], view: cur.view }
      past = past.slice(0, -1)
      future = [cur, ...future].slice(0, HISTORY)
      lastLabel = undefined
      set({ project: prev, canUndo: past.length > 0, canRedo: true })
      pruneSelection(prev)
      scheduleSave()
    },

    redo() {
      const cur = get().project
      if (!cur || !future.length) return
      const next = { ...future[0], view: cur.view }
      future = future.slice(1)
      past = [...past, cur].slice(-HISTORY)
      lastLabel = undefined
      set({ project: next, canUndo: true, canRedo: future.length > 0 })
      pruneSelection(next)
      scheduleSave()
    },

    beginGesture() {
      if (gestureDepth++ === 0) gestureBase = get().project
    },
    endGesture() {
      if (gestureDepth > 1) {
        gestureDepth--
        return
      }
      gestureDepth = 0
      const base = gestureBase
      gestureBase = null
      const cur = get().project
      if (!base || !cur || base === cur) return
      past = [...past, base].slice(-HISTORY)
      future = []
      lastLabel = undefined
      set({ canUndo: true, canRedo: false })
    },
    cancelGesture() {
      const base = gestureBase
      gestureBase = null
      gestureDepth = 0
      if (base) set({ project: { ...base, view: get().project?.view ?? base.view } })
    },

    select(sel) {
      set({ selection: { ...get().selection, ...sel } })
    },

    setPanel(panel: DawPanel) {
      set({ panel })
      get().setView({ panel })
    },

    setView(patch) {
      const cur = get().project
      if (!cur) return
      set({ project: { ...cur, view: { ...cur.view, ...patch } } })
      scheduleSave(1500)
    },

    setTransport(patch) {
      set({ transport: { ...get().transport, ...patch } })
      const keep: Partial<typeof settings> = {}
      if (patch.metronome !== undefined) keep.metronome = patch.metronome
      if (patch.countIn !== undefined) keep.countIn = patch.countIn
      if (patch.follow !== undefined) keep.follow = patch.follow
      if (Object.keys(keep).length) setStudioSettings(keep)
    },

    play: (from) => engine.play(from),
    pause: () => engine.pause(),
    stop: () => engine.stop(),
    seek: (time) => engine.seek(time),
    toggleRecord: () => void engine.toggleRecord(),

    addTrack(track, index) {
      const p = get().project
      if (!p) return ''
      const t = makeTrack(track, p.tracks.length)
      if (t.kind === 'midi' && !t.instrument) {
        const type = instruments.list()[0]?.id ?? 'synth'
        t.instrument = { type, params: instruments.defaults(type) }
      }
      get().update((d) => {
        const at = index === undefined ? d.tracks.length : Math.max(0, Math.min(d.tracks.length, index))
        d.tracks.splice(at, 0, t)
      })
      get().select({ trackId: t.id, clipIds: [] })
      return t.id
    },

    removeTrack(id) {
      get().update((d) => {
        d.tracks = d.tracks.filter((t) => t.id !== id)
      })
      const sel = get().selection
      if (sel.trackId === id) get().select({ trackId: undefined })
      pruneSelection(get().project!)
    },

    async addClip(trackId, clip) {
      const p = get().project
      if (!p) return ''
      let duration = clip.duration
      let name = clip.name
      if ('assetId' in clip && clip.assetId && !clip.notes) {
        const asset = db.get('assets', clip.assetId) ?? ((await invoke('db:get', 'assets', clip.assetId)) as Asset | null)
        name ??= asset?.name?.replace(/\.[a-z0-9]+$/i, '')
        if (!duration) {
          let src = asset?.duration
          if (!src) src = (await engine.api.buffer(clip.assetId)).duration
          duration = Math.max(0.05, src - (clip.offset ?? 0))
        }
      } else if (clip.notes && !duration) {
        duration = midiLength(p, clip.notes)
      }
      const c: DawClip = { ...clip, id: clip.id ?? nanoid(10), name, start: Math.max(0, clip.start ?? get().transport.time), duration: duration ?? 1, offset: clip.offset ?? 0 }
      let added = false
      get().update((d) => {
        const t = d.tracks.find((x) => x.id === trackId)
        if (!t) return
        t.clips.push(c)
        added = true
      }, undefined)
      return added ? c.id : ''
    },

    updateClip(clipId, patch, label) {
      get().update((d) => {
        for (const t of d.tracks) {
          const i = t.clips.findIndex((c) => c.id === clipId)
          if (i >= 0) {
            t.clips[i] = { ...t.clips[i], ...patch, id: clipId }
            return
          }
        }
      }, label)
    },

    removeClips(ids) {
      const drop = new Set(ids)
      get().update((d) => {
        for (const t of d.tracks) t.clips = t.clips.filter((c) => !drop.has(c.id))
      })
      pruneSelection(get().project!)
    },

    addEffect(target, type, params, index) {
      const effect: DawEffect = { id: nanoid(10), type, on: true, params: { ...fxRegistry.defaults(type), ...(params ?? {}) } }
      get().update((d) => {
        const list = fxList(d, target)
        if (!list) return
        list.splice(index === undefined ? list.length : Math.max(0, Math.min(list.length, index)), 0, effect)
      })
      return effect.id
    },

    setEffect(target, effectId, patch) {
      get().update((d) => {
        const list = fxList(d, target)
        const i = list?.findIndex((e) => e.id === effectId) ?? -1
        if (list && i >= 0) list[i] = { ...list[i], ...patch, id: effectId, params: { ...list[i].params, ...(patch.params ?? {}) } }
      })
    },

    setEffectParam(target, effectId, key, value) {
      get().update((d) => {
        const e = fxList(d, target)?.find((x) => x.id === effectId)
        if (e) e.params[key] = value
      }, `fx:${effectId}:${key}`)
    },

    removeEffect(target, effectId) {
      get().update((d) => {
        const owner: { effects: DawEffect[]; automation: DawTrack['automation'] } | undefined = target === 'master' ? d.master : d.tracks.find((t) => t.id === target)
        if (!owner) return
        owner.effects = owner.effects.filter((e) => e.id !== effectId)
        owner.automation = owner.automation.filter((a) => !a.target.startsWith(`fx:${effectId}:`))
      })
    },

    moveEffect(target, effectId, toIndex) {
      get().update((d) => {
        const list = fxList(d, target)
        if (!list) return
        const i = list.findIndex((e) => e.id === effectId)
        if (i < 0) return
        const [e] = list.splice(i, 1)
        list.splice(Math.max(0, Math.min(list.length, toIndex)), 0, e)
      })
    },

    async unload() {
      const p = get().project
      if (!p) return
      // A take being recorded lands in this project before it closes.
      await engine.finishRecording().catch(() => {})
      engine.detach()
      engine.release()
      // Only the playhead moved: it's kept without writing the whole project over (another device may have changed
      // it, or deleted it — a patch never brings a deleted project back).
      const playhead = get().transport.time
      if (get().saveState === 'saved' && !orphaned) void db.patch('dawProjects', p.id, { view: { ...get().project?.view, playhead } }).catch(() => {})
      else if (!orphaned) {
        get().setView({ playhead })
        await get().flush()
      }
      past = []
      future = []
      gestureBase = null
      gestureDepth = 0
      set({ project: null, selection: { clipIds: [] }, canUndo: false, canRedo: false, rec: null })
    },

    flush: () => flushSave()
  }
})

// ─── Saving ──────────────────────────────────────────────────────────────────

function scheduleSave(ms = 700): void {
  if (useDaw.getState().saveState !== 'dirty') useDaw.setState({ saveState: 'dirty' })
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void flushSave(), ms)
}

async function flushSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const p = useDaw.getState().project
  // Deleted on another device: nothing is written back unless the user keeps it.
  if (!p || orphaned || useDaw.getState().saveState === 'saved') return saving
  useDaw.setState({ saveState: 'saving' })
  const doc: DawProject = { ...p, updatedAt: Date.now() }
  written.add(doc.updatedAt)
  saving = saving
    .then(() => db.put('dawProjects', doc))
    .then(() => {
      if (useDaw.getState().project === p) useDaw.setState({ saveState: 'saved' })
      if (editedSinceVersion && Date.now() - lastVersionAt >= AUTO_VERSION_MS) void saveVersion(AUTO_LABEL, doc)
    })
    .catch(() => useDaw.setState({ saveState: 'error' }))
  return saving
}

// Leaving the page / closing the window: write what's pending.
if (typeof window !== 'undefined') window.addEventListener('beforeunload', () => void flushSave())

/** `updatedAt` of this window's own writes (their `db:changed` echoes aren't outside changes). */
const written = new Set<number>()
/** The open project was deleted elsewhere: this window writes nothing until the user keeps it. */
let orphaned = false

// The open project changed on another device (a rename, its own DAW) or was deleted there.
if (typeof window !== 'undefined')
  on('db:changed', (e) => {
    if (e.collection !== 'dawProjects') return
    const p = useDaw.getState().project
    if (!p || e.id !== p.id) return
    if (e.op === 'delete') {
      if (orphaned) return
      orphaned = true
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = null
      useToasts.getState().push({
        title: 'This project was deleted',
        body: `“${p.name}” was deleted on another device. It's still open here — keep it to save it again.`,
        ms: 20_000,
        action: {
          label: 'Keep it',
          run: () => {
            orphaned = false
            useDaw.setState({ saveState: 'dirty' })
            void flushSave()
          }
        }
      })
      return
    }
    const doc = e.doc as DawProject | undefined
    if (!doc || written.has(doc.updatedAt) || doc.updatedAt <= p.updatedAt) return
    // Newer, from elsewhere: taken in when nothing here is unsaved (one undo step); else this window's edits win.
    if (useDaw.getState().saveState === 'saved') {
      past.push(p)
      if (past.length > HISTORY) past.shift()
      future = []
      useDaw.setState({ project: migrate(doc), canUndo: true, canRedo: false })
    }
  })

// ─── Versions ────────────────────────────────────────────────────────────────

/** Snapshot the project into `dawVersions` (Version History). */
export async function saveVersion(label?: string, project?: DawProject): Promise<DawVersion | undefined> {
  const p = project ?? useDaw.getState().project
  if (!p) return undefined
  const { id: _id, createdAt: _c, ...snapshot } = p
  void _id
  void _c
  const v: DawVersion = { id: nanoid(10), projectId: p.id, label, snapshot: structuredClone(snapshot), createdAt: Date.now() }
  lastVersionAt = Date.now()
  editedSinceVersion = false
  await db.put('dawVersions', v)
  if (label === AUTO_LABEL) {
    const autos = db
      .all('dawVersions')
      .filter((x) => x.projectId === p.id && x.label === AUTO_LABEL)
      .sort((a, b) => b.createdAt - a.createdAt)
    for (const old of autos.slice(AUTO_VERSIONS_KEPT)) void db.remove('dawVersions', old.id)
  }
  return v
}

/** Bring back a version (undoable; the current state is kept as a version first). */
export async function restoreVersion(versionId: ID): Promise<void> {
  const v = db.get('dawVersions', versionId)
  const s = useDaw.getState()
  if (!v || !s.project || v.projectId !== s.project.id) return
  await saveVersion('Before restoring')
  const restored = migrate({ ...structuredClone(v.snapshot), id: s.project.id, createdAt: s.project.createdAt })
  s.update((d) => {
    const view = d.view
    for (const k of Object.keys(d)) if (!(k in restored)) delete (d as unknown as Record<string, unknown>)[k]
    Object.assign(d, { ...restored, view })
  }, 'restore-version')
}
