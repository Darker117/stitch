// The Edit tab's session: the FilmCraft document of the open timeline (main's `services/craft/film.ts` runs the engine),
// what's selected, the tool, the workspace and the view. Every edit is an engine command (`film:run`) — undo / redo are
// the engine's own — and the answer is the new document; answers older than the one shown are dropped (`rev`).
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { FilmClip, FilmDoc, FilmRunResult, FilmStep, FilmTrack } from '@shared/craft'
import { errorText, invoke, on } from '@/lib/api'
import { toast } from '@/stores/toast'
import { clock } from '../clock'

/** Premiere's tools (the toolbar beside the timeline). */
export type FilmTool = 'select' | 'trackForward' | 'ripple' | 'roll' | 'rateStretch' | 'razor' | 'slip' | 'slide' | 'pen' | 'hand' | 'type'

/** Workspaces: the same panels, arranged for the job (Premiere's workspace bar). */
export type FilmWorkspace = 'editing' | 'color' | 'effects' | 'audio' | 'graphics' | 'captions'

/** The panel groups' tabs. */
export type UpperTab = 'source' | 'effectControls' | 'clipMixer'
export type LowerTab = 'project' | 'library' | 'effects' | 'markers' | 'history'
export type SideTab = 'lumetri' | 'graphics' | 'sound' | 'text' | 'mixer'

export interface FilmState {
  timelineId: ID | null
  doc: FilmDoc | null
  status: 'idle' | 'opening' | 'ready' | 'error'
  error?: string
  /** Engine clip ids. */
  selection: number[]
  /** A transition picked on the timeline (Effect Controls shows it). */
  transition: number | null
  captionSel: number[]
  tool: FilmTool
  workspace: FilmWorkspace
  upper: UpperTab
  lower: LowerTab
  side: SideTab | null
  /** px per second. */
  zoom: number
  snapping: boolean
  linked: boolean
  /** Program monitor resolution (1, 1/2, 1/4). */
  resolution: 1 | 0.5 | 0.25
  /** Edits on their way to the engine. */
  busy: number
  /** Program in / out (seconds). */
  markIn?: number
  markOut?: number
  /** The Source monitor's item (a library asset) and its marks. */
  source: { assetId: ID; in?: number; out?: number } | null
}

const WORKSPACE_LAYOUT: Record<FilmWorkspace, { upper: UpperTab; lower: LowerTab; side: SideTab | null }> = {
  editing: { upper: 'effectControls', lower: 'project', side: null },
  color: { upper: 'effectControls', lower: 'project', side: 'lumetri' },
  effects: { upper: 'effectControls', lower: 'effects', side: 'lumetri' },
  audio: { upper: 'clipMixer', lower: 'project', side: 'sound' },
  graphics: { upper: 'effectControls', lower: 'project', side: 'graphics' },
  captions: { upper: 'source', lower: 'project', side: 'text' }
}

const PREFS = 'stitch.studio.film'

interface Prefs {
  workspace: FilmWorkspace
  zoom: number
  snapping: boolean
  linked: boolean
  resolution: 1 | 0.5 | 0.25
}

function loadPrefs(): Partial<Prefs> {
  try {
    return JSON.parse(localStorage.getItem(PREFS) ?? '{}') as Partial<Prefs>
  } catch {
    return {}
  }
}

function savePrefs(): void {
  const s = useFilm.getState()
  try {
    localStorage.setItem(PREFS, JSON.stringify({ workspace: s.workspace, zoom: s.zoom, snapping: s.snapping, linked: s.linked, resolution: s.resolution } satisfies Prefs))
  } catch {
    // private window
  }
}

const prefs = loadPrefs()
const startWs = prefs.workspace ?? 'editing'

export const useFilm = create<FilmState>(() => ({
  timelineId: null,
  doc: null,
  status: 'idle',
  selection: [],
  transition: null,
  captionSel: [],
  tool: 'select',
  workspace: startWs,
  ...WORKSPACE_LAYOUT[startWs],
  zoom: prefs.zoom ?? 60,
  snapping: prefs.snapping ?? true,
  linked: prefs.linked ?? true,
  resolution: prefs.resolution ?? 0.5,
  busy: 0,
  source: null
}))

// ─── Lookups ─────────────────────────────────────────────────────────────────

export function allTracks(doc: FilmDoc): FilmTrack[] {
  return [...doc.video, ...doc.audio]
}

export function findClip(doc: FilmDoc | null, id: number): { clip: FilmClip; track: FilmTrack } | undefined {
  if (!doc) return undefined
  for (const t of allTracks(doc)) {
    const c = t.clips.find((x) => x.id === id)
    if (c) return { clip: c, track: t }
  }
  return undefined
}

/** The selection's first video clip (else any) — what Effect Controls and the side panels edit. */
export function primaryClip(doc: FilmDoc | null, selection: number[]): { clip: FilmClip; track: FilmTrack } | undefined {
  const all = selection.map((id) => findClip(doc, id)).filter((x): x is { clip: FilmClip; track: FilmTrack } => !!x)
  return all.find((x) => x.track.kind === 'video') ?? all[0]
}

/** Engine track names: V1… bottom-up, A1… top-down. */
export const trackLabel = (doc: FilmDoc, t: FilmTrack): string => (t.kind === 'video' ? `V${doc.video.indexOf(t) + 1}` : `A${doc.audio.indexOf(t) + 1}`)

// ─── Session ─────────────────────────────────────────────────────────────────

let offChanged: (() => void) | null = null
let openGen = 0

function syncClock(doc: FilmDoc): void {
  clock.duration = Math.max(doc.sequence.duration, 0)
  clock.fps = doc.sequence.fps
  if (clock.time > clock.duration) clock.seek(clock.duration)
}

function take(doc: FilmDoc): void {
  const cur = useFilm.getState().doc
  if (cur && cur.timelineId === doc.timelineId && doc.rev < cur.rev) return
  const ids = new Set(allTracks(doc).flatMap((t) => t.clips.map((c) => c.id)))
  const trIds = new Set(allTracks(doc).flatMap((t) => t.transitions.map((x) => x.id)))
  const capIds = new Set(doc.captions.flatMap((t) => t.captions.map((c) => c.id)))
  useFilm.setState((s) => ({
    doc,
    status: 'ready',
    error: undefined,
    selection: s.selection.filter((id) => ids.has(id)),
    transition: s.transition !== null && trIds.has(s.transition) ? s.transition : null,
    captionSel: s.captionSel.filter((id) => capIds.has(id))
  }))
  syncClock(doc)
}

export const film = {
  async open(timelineId: ID): Promise<void> {
    const gen = ++openGen
    if (useFilm.getState().timelineId !== timelineId) useFilm.setState({ timelineId, doc: null, status: 'opening', error: undefined, selection: [], transition: null, captionSel: [], source: null, markIn: undefined, markOut: undefined })
    offChanged?.()
    offChanged = on('film:changed', (e) => {
      if (e.timelineId !== useFilm.getState().timelineId) return
      if (e.closed) {
        // The engine closed (idle, or it stopped): it opens again on the next look.
        if (useFilm.getState().status === 'ready') void film.reload()
        return
      }
      const cur = useFilm.getState().doc
      if (e.rev !== undefined && cur && e.rev <= cur.rev) return
      void film.reload()
    })
    try {
      const doc = await invoke('film:open', timelineId)
      if (gen !== openGen) return
      take(doc)
    } catch (err) {
      if (gen !== openGen) return
      useFilm.setState({ status: 'error', error: errorText(err) })
    }
  },

  async reload(): Promise<void> {
    const id = useFilm.getState().timelineId
    if (!id) return
    try {
      take(await invoke('film:doc', id))
    } catch (err) {
      useFilm.setState({ status: 'error', error: errorText(err) })
    }
  },

  /** Leave the session (the engine keeps it a while for a quick return; main closes it when idle). */
  close(): void {
    openGen++
    offChanged?.()
    offChanged = null
    useFilm.setState({ timelineId: null, doc: null, status: 'idle', selection: [], transition: null, captionSel: [] })
  },

  /**
   * Engine commands in order. Failures are toasted (once, with the engine's words) unless `quiet`; the result is
   * returned either way so callers can read the engine's answers (new clip ids…).
   */
  async run(steps: FilmStep[], opts: { quiet?: boolean; select?: (r: FilmRunResult) => number[] | undefined } = {}): Promise<FilmRunResult | undefined> {
    const id = useFilm.getState().timelineId
    if (!id || !steps.length) return undefined
    useFilm.setState((s) => ({ busy: s.busy + 1 }))
    try {
      const r = await invoke('film:run', id, steps)
      if (useFilm.getState().timelineId !== id) return r
      take(r.doc)
      const sel = opts.select?.(r)
      if (sel) useFilm.setState({ selection: sel })
      if (r.errors.length && !opts.quiet) toast.error(r.errors.length === 1 ? r.errors[0].error : `${r.errors.length} edits didn’t go through — ${r.errors[0].error}`)
      return r
    } catch (err) {
      if (!opts.quiet) toast.error(errorText(err))
      return undefined
    } finally {
      useFilm.setState((s) => ({ busy: Math.max(0, s.busy - 1) }))
    }
  },

  undo(): void {
    void film.run([{ id: 'edit.undo' }], { quiet: true })
  },

  redo(): void {
    void film.run([{ id: 'edit.redo' }], { quiet: true })
  },

  select(ids: number[], mode: 'set' | 'add' | 'toggle' = 'set'): void {
    const cur = useFilm.getState().selection
    const next = mode === 'set' ? ids : mode === 'add' ? [...new Set([...cur, ...ids])] : ids.reduce((acc, id) => (acc.includes(id) ? acc.filter((x) => x !== id) : [...acc, id]), cur)
    useFilm.setState({ selection: next, transition: null })
  },

  /** A clip and its linked partner (picture ↔ sound) when linked selection is on. */
  withLinks(ids: number[]): number[] {
    const { doc, linked } = useFilm.getState()
    if (!linked || !doc) return ids
    const out = new Set(ids)
    for (const id of ids) {
      const link = findClip(doc, id)?.clip.link
      if (link !== undefined) out.add(link)
    }
    return [...out]
  },

  setWorkspace(ws: FilmWorkspace): void {
    useFilm.setState({ workspace: ws, ...WORKSPACE_LAYOUT[ws] })
    savePrefs()
  },

  setZoom(z: number): void {
    useFilm.setState({ zoom: Math.min(900, Math.max(2, z)) })
    savePrefs()
  },

  set(patch: Partial<Pick<FilmState, 'tool' | 'snapping' | 'linked' | 'resolution' | 'upper' | 'lower' | 'side'>>): void {
    useFilm.setState(patch)
    if ('snapping' in patch || 'linked' in patch || 'resolution' in patch) savePrefs()
  }
}

// Dev hook for driving the Edit tab from STITCH_DEBUG_JS captures.
if (import.meta.env.DEV || import.meta.env.MODE === 'development') (window as unknown as Record<string, unknown>).__film = { film, useFilm, clock }
