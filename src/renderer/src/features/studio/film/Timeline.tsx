// The Edit tab's timeline, laid out like Premiere's: caption tracks on top, video tracks V3…V1 above the divider and
// audio A1…A3 below it, track headers on the left (lock, output / mute, solo, name), the time ruler with in / out and
// markers, transitions on the cuts, and the tools beside it — Selection (V), Track Select Forward (A), Ripple (B),
// Rolling (N), Rate Stretch (R), Razor (C), Slip (Y), Slide (U), Pen (P), Hand (H), Type (T). Every gesture previews
// here and lands as one engine command on release (`timeline.move`, `timeline.trim`, `timeline.roll`, `timeline.slip`,
// `timeline.slide`, `timeline.rateStretch`, `timeline.razor`, `timeline.place`…); FilmCraft's answer redraws it.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import { motion } from 'motion/react'
import {
  ArrowRightToLine,
  ChevronsLeftRight,
  Eye,
  EyeOff,
  Hand,
  Link2,
  Lock,
  LockOpen,
  Magnet,
  MousePointer2,
  PenTool,
  Plus,
  Scissors,
  StretchHorizontal,
  Type,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { Asset, TimelineClip } from '@shared/types'
import { toTicks, type FilmCaptionTrack, type FilmClip, type FilmDoc, type FilmTrack, type FilmTransition } from '@shared/craft'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { MenuItem, MenuLabel, MenuSeparator, PointMenu, Tooltip } from '@/components/ui/overlay'
import { Kbd } from '@/components/ui/misc'
import { clock } from '../clock'
import { ClipView } from '../ClipView'
import { ASSET_MIME, dragState, useAssetMap } from '../helpers'
import { rulerLabel, timecode, type ClipKind } from '../model'
import { film, findClip, trackLabel, useFilm, type FilmTool } from './store'

export const ITEM_MIME = 'application/x-filmcraft-item'
export const EFFECT_MIME = 'application/x-filmcraft-effect'

const HEADER_W = 178
const RULER_H = 30
const ROW_H = { video: 58, audio: 50, caption: 26 } as const
const GAP = 2
const DIVIDER = 6
const SNAP_PX = 8
const INTRINSIC = new Set(['motion', 'opacity', 'time_remap', 'volume', 'channel_volume', 'panner', 'graphic_text'])

interface Row {
  kind: 'video' | 'audio' | 'caption'
  track?: FilmTrack
  caption?: FilmCaptionTrack
  label: string
  top: number
  h: number
}

/** What a gesture is doing right now (drawn here, sent on release). */
type Gesture =
  | { kind: 'move'; ids: number[]; dt: number; rowDelta: number; copy: boolean; insert: boolean }
  | { kind: 'trim'; id: number; edge: 'in' | 'out'; dt: number; mode: 'regular' | 'ripple' | 'rate' }
  | { kind: 'roll'; left: number; right: number; dt: number }
  | { kind: 'slip' | 'slide'; id: number; dt: number }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'caption'; id: number; dt: number; edge: 'in' | 'out' | null }

const TOOLS: { tool: FilmTool; label: string; key: string; icon: ReactNode }[] = [
  { tool: 'select', label: 'Selection Tool', key: 'V', icon: <MousePointer2 /> },
  { tool: 'trackForward', label: 'Track Select Forward Tool', key: 'A', icon: <ArrowRightToLine /> },
  { tool: 'ripple', label: 'Ripple Edit Tool', key: 'B', icon: <RippleGlyph /> },
  { tool: 'roll', label: 'Rolling Edit Tool', key: 'N', icon: <ChevronsLeftRight /> },
  { tool: 'rateStretch', label: 'Rate Stretch Tool', key: 'R', icon: <StretchHorizontal /> },
  { tool: 'razor', label: 'Razor Tool', key: 'C', icon: <Scissors /> },
  { tool: 'slip', label: 'Slip Tool', key: 'Y', icon: <SlipGlyph /> },
  { tool: 'slide', label: 'Slide Tool', key: 'U', icon: <SlideGlyph /> },
  { tool: 'pen', label: 'Pen Tool', key: 'P', icon: <PenTool /> },
  { tool: 'hand', label: 'Hand Tool', key: 'H', icon: <Hand /> },
  { tool: 'type', label: 'Type Tool', key: 'T', icon: <Type /> }
]

export const TOOL_KEYS: Record<string, FilmTool> = Object.fromEntries(TOOLS.map((t) => [t.key.toLowerCase(), t.tool]))

// ─── Panel ───────────────────────────────────────────────────────────────────

export function FilmTimeline(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const zoom = useFilm((s) => s.zoom)
  const tool = useFilm((s) => s.tool)
  const selection = useFilm((s) => s.selection)
  const transitionSel = useFilm((s) => s.transition)
  const captionSel = useFilm((s) => s.captionSel)
  const snapping = useFilm((s) => s.snapping)
  const linked = useFilm((s) => s.linked)
  const assets = useAssetMap()
  const scrollRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const lineRef = useRef<HTMLDivElement>(null)
  const [viewW, setViewW] = useState(800)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  gestureRef.current = gesture
  // A gesture's preview stays until the engine's answer redraws (no jump back in between).
  const [hold, setHold] = useState<{ g: Gesture; rev: number } | null>(null)
  const [snapAt, setSnapAt] = useState<number | null>(null)
  const [drop, setDrop] = useState<{ row: number; t: number; w: number } | null>(null)

  useEffect(() => {
    if (hold && doc && doc.rev > hold.rev) setHold(null)
  }, [doc, hold])
  useEffect(() => {
    if (!hold) return
    const t = setTimeout(() => setHold(null), 1500)
    return () => clearTimeout(t)
  }, [hold])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewW(el.clientWidth - HEADER_W))
    ro.observe(el)
    setViewW(el.clientWidth - HEADER_W)
    return () => ro.disconnect()
  }, [])

  const rows = useMemo<Row[]>(() => {
    if (!doc) return []
    const out: Row[] = []
    let y = 0
    for (const c of doc.captions) {
      out.push({ kind: 'caption', caption: c, label: c.label || 'C1', top: y, h: ROW_H.caption })
      y += ROW_H.caption + GAP
    }
    for (const t of [...doc.video].reverse()) {
      out.push({ kind: 'video', track: t, label: trackLabel(doc, t), top: y, h: ROW_H.video })
      y += ROW_H.video + GAP
    }
    y += DIVIDER
    for (const t of doc.audio) {
      out.push({ kind: 'audio', track: t, label: trackLabel(doc, t), top: y, h: ROW_H.audio })
      y += ROW_H.audio + GAP
    }
    return out
  }, [doc])
  const lanesH = rows.length ? rows[rows.length - 1].top + rows[rows.length - 1].h + 40 : 200
  const duration = doc?.sequence.duration ?? 0
  const contentW = Math.max(viewW, (duration + 20) * zoom)
  const fps = doc?.sequence.fps ?? 24
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  // Playhead: straight from the clock, no React.
  useEffect(
    () =>
      clock.onTime((t) => {
        const x = t * zoomRef.current
        if (headRef.current) headRef.current.style.transform = `translateX(${x}px)`
        if (lineRef.current) lineRef.current.style.transform = `translateX(${HEADER_W + x}px)`
        // Playing: the view pages along with the playhead.
        const el = scrollRef.current
        if (el && clock.playing) {
          const vx = x - el.scrollLeft
          if (vx > el.clientWidth - HEADER_W - 40 || vx < 0) el.scrollLeft = Math.max(0, x - 60)
        }
      }),
    []
  )
  useEffect(() => {
    const x = clock.time * zoom
    if (headRef.current) headRef.current.style.transform = `translateX(${x}px)`
    if (lineRef.current) lineRef.current.style.transform = `translateX(${HEADER_W + x}px)`
  }, [zoom, doc?.rev])

  // Zoom around the pointer with Alt / Ctrl + wheel (Premiere: Alt + wheel).
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.altKey && !e.ctrlKey) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const px = e.clientX - r.left - HEADER_W + el.scrollLeft
      const t = px / zoomRef.current
      const next = Math.min(900, Math.max(2, zoomRef.current * (e.deltaY < 0 ? 1.18 : 1 / 1.18)))
      film.setZoom(next)
      requestAnimationFrame(() => (el.scrollLeft = Math.max(0, t * next - (e.clientX - r.left - HEADER_W))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const fit = useCallback(() => {
    const d = useFilm.getState().doc?.sequence.duration ?? 0
    if (d > 0) film.setZoom((viewW - 40) / d)
    if (scrollRef.current) scrollRef.current.scrollLeft = 0
  }, [viewW])
  useEffect(() => {
    timelineFit.current = fit
  }, [fit])

  // ─── Geometry ──────────────────────────────────────────────────────────────

  const timeAt = (clientX: number): number => {
    const el = scrollRef.current!
    const r = el.getBoundingClientRect()
    return Math.max(0, (clientX - r.left - HEADER_W + el.scrollLeft) / zoom)
  }
  const rowAt = (clientY: number): number => {
    const el = scrollRef.current!
    const r = el.getBoundingClientRect()
    const y = clientY - r.top - RULER_H + el.scrollTop
    for (let i = 0; i < rows.length; i++) if (y >= rows[i].top && y < rows[i].top + rows[i].h + GAP) return i
    return y < 0 ? 0 : rows.length - 1
  }

  /** Edges to snap to: clip starts / ends, transitions, the playhead, in / out, markers. */
  const snapPoints = useCallback(
    (exclude: Set<number>): number[] => {
      if (!doc) return []
      const pts = [0, clock.time]
      for (const t of [...doc.video, ...doc.audio]) for (const c of t.clips) if (!exclude.has(c.id)) pts.push(c.start, c.end)
      if (doc.sequence.markIn !== undefined) pts.push(doc.sequence.markIn)
      if (doc.sequence.markOut !== undefined) pts.push(doc.sequence.markOut)
      for (const m of doc.markers) pts.push(m.time)
      return pts
    },
    [doc]
  )
  const snap = (edges: number[], exclude: Set<number>, free: boolean): { dt: number; at: number | null } => {
    if (!snapping || free) return { dt: 0, at: null }
    const pts = snapPoints(exclude)
    let best: { dt: number; at: number } | null = null
    for (const e of edges)
      for (const p of pts) {
        const d = p - e
        if (Math.abs(d) * zoom <= SNAP_PX && (!best || Math.abs(d) < Math.abs(best.dt))) best = { dt: d, at: p }
      }
    return best ?? { dt: 0, at: null }
  }
  const frame = (t: number): number => Math.round(t * fps) / fps

  // ─── Gestures ──────────────────────────────────────────────────────────────

  const onClipDown = (e: RPointerEvent, clip: FilmClip, track: FilmTrack, edge: 'in' | 'out' | null): void => {
    if (e.button !== 0 || !doc) return
    e.stopPropagation()
    const t0 = timeAt(e.clientX)
    if (tool === 'hand') return startHand(e)
    if (tool === 'razor') {
      const t = frame(t0)
      void film.run(e.shiftKey ? [{ id: 'sequence.addEditAllTracks', params: { time: toTicks(t) } }] : [{ id: 'timeline.razor', params: { time: toTicks(t), track: track.id, clip: clip.id } }])
      return
    }
    if (tool === 'type') return
    // Selection
    const additive = e.shiftKey || e.ctrlKey || e.metaKey
    const sel = useFilm.getState().selection
    let ids: number[]
    if (tool === 'trackForward') {
      ids = film.withLinks(track.clips.filter((c) => c.start >= clip.start - 1e-6).map((c) => c.id))
      film.select(ids)
    } else if (additive) {
      film.select(film.withLinks([clip.id]), 'toggle')
      ids = useFilm.getState().selection
    } else if (sel.includes(clip.id)) ids = sel
    else {
      ids = film.withLinks(e.altKey ? [clip.id] : [clip.id])
      film.select(ids)
    }
    if (track.locked) return
    const pid = e.pointerId
    const x0 = e.clientX
    const row0 = rowAt(e.clientY)
    let moved = false
    const startKind: Gesture['kind'] =
      edge && (tool === 'select' || tool === 'ripple' || tool === 'rateStretch' || tool === 'trackForward')
        ? 'trim'
        : edge && tool === 'roll'
          ? 'roll'
          : tool === 'slip'
            ? 'slip'
            : tool === 'slide'
              ? 'slide'
              : 'move'
    const neighbour = edge ? (edge === 'in' ? [...track.clips].reverse().find((c) => c.end <= clip.start + 1e-3) : track.clips.find((c) => c.start >= clip.end - 1e-3)) : undefined
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pid) return
      const raw = (ev.clientX - x0) / zoom
      if (!moved && Math.abs(ev.clientX - x0) < 3 && Math.abs(rowAt(ev.clientY) - row0) === 0) return
      moved = true
      const free = ev.shiftKey && startKind !== 'move'
      if (startKind === 'move') {
        const set = new Set(ids)
        const cl = ids.map((id) => findClip(doc, id)?.clip).filter((x): x is FilmClip => !!x)
        const edges = cl.flatMap((c) => [c.start + raw, c.end + raw])
        const s = snap(edges, set, ev.shiftKey && false)
        const minStart = Math.min(...cl.map((c) => c.start))
        const dt = frame(Math.max(-minStart, raw + s.dt))
        setSnapAt(s.at)
        setGesture({ kind: 'move', ids, dt, rowDelta: rowAt(ev.clientY) - row0, copy: ev.altKey, insert: ev.ctrlKey || ev.metaKey })
      } else if (startKind === 'trim') {
        const mode = tool === 'ripple' ? 'ripple' : tool === 'rateStretch' ? 'rate' : 'regular'
        const edgeT = edge === 'in' ? clip.start + raw : clip.end + raw
        const s = snap([edgeT], new Set([clip.id]), free)
        let dt = frame(raw + s.dt)
        // Bounds: the media's own length, a frame minimum, and (regular trims) the neighbour.
        const minLen = 1 / fps
        const item = doc.items.find((i) => i.id === clip.item)
        const mediaLen = clip.kind === 'media' && item?.duration ? item.duration : Infinity
        if (edge === 'in') {
          if (mode !== 'rate') dt = Math.max(dt, -clip.sourceIn / (clip.speed || 1))
          dt = Math.min(dt, clip.end - clip.start - minLen)
          if (mode === 'regular' && neighbour) dt = Math.max(dt, neighbour.end - clip.start)
        } else {
          if (mode !== 'rate') dt = Math.min(dt, (mediaLen - clip.sourceOut) / (clip.speed || 1))
          dt = Math.max(dt, -(clip.end - clip.start - minLen))
          if (mode === 'regular' && neighbour) dt = Math.min(dt, neighbour.start - clip.end)
        }
        setSnapAt(s.at)
        setGesture({ kind: 'trim', id: clip.id, edge: edge!, dt, mode })
      } else if (startKind === 'roll') {
        const other = neighbour
        if (!other) return
        const s = snap([edge === 'out' ? clip.end + raw : clip.start + raw], new Set([clip.id, other.id]), free)
        const dt = frame(raw + s.dt)
        setSnapAt(s.at)
        setGesture(edge === 'out' ? { kind: 'roll', left: clip.id, right: other.id, dt } : { kind: 'roll', left: other.id, right: clip.id, dt })
      } else {
        setGesture({ kind: startKind as 'slip' | 'slide', id: clip.id, dt: frame(raw) })
      }
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== pid) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      setSnapAt(null)
      const g = gestureRef.current
      setGesture(null)
      if (!moved || !g || !doc) {
        // A plain click parks the playhead there (Premiere doesn't, but selecting with the playhead elsewhere is how
        // people get lost — the Selection tool only selects).
        return
      }
      void commit(g, doc)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  /** A finished gesture as engine commands. */
  const commit = async (g: Gesture, d: FilmDoc): Promise<void> => {
    if (g.kind === 'move') {
      if (Math.abs(g.dt) < 1e-6 && g.rowDelta === 0) return
      const moves = g.ids
        .map((id) => findClip(d, id))
        .filter((x): x is { clip: FilmClip; track: FilmTrack } => !!x)
        // Linked partners follow the clip they're linked to (the engine moves them with `linked`).
        .filter((x) => !(linked && x.clip.link !== undefined && g.ids.includes(x.clip.link) && x.track.kind === 'audio' && g.ids.some((id) => findClip(d, id)?.track.kind === 'video')))
        .map(({ clip, track }) => {
          const list = track.kind === 'video' ? [...d.video].reverse() : d.audio
          const idx = list.indexOf(track)
          // Rows go top-down; video tracks are listed top-down here too (reversed), so the row delta maps straight.
          const target = list[Math.min(list.length - 1, Math.max(0, idx + (track.kind === 'video' || track.kind === 'audio' ? g.rowDelta : 0)))] ?? track
          return { clip: clip.id, track: target.id, time: toTicks(Math.max(0, clip.start + g.dt)) }
        })
      setHold({ g, rev: d.rev })
      await film.run([{ id: 'timeline.move', params: { moves, insert: g.insert, linked, copy: g.copy } }])
    } else if (g.kind === 'trim') {
      if (Math.abs(g.dt) < 1e-6) return
      setHold({ g, rev: d.rev })
      await film.run(
        g.mode === 'rate'
          ? [{ id: 'timeline.rateStretch', params: { clip: g.id, edge: g.edge, delta: toTicks(g.dt) } }]
          : [{ id: 'timeline.trim', params: { clip: g.id, edge: g.edge, mode: g.mode, delta: toTicks(g.dt) } }]
      )
    } else if (g.kind === 'roll') {
      if (Math.abs(g.dt) < 1e-6) return
      setHold({ g, rev: d.rev })
      await film.run([{ id: 'timeline.roll', params: { left: g.left, right: g.right, delta: toTicks(g.dt) } }])
    } else if (g.kind === 'slip' || g.kind === 'slide') {
      if (Math.abs(g.dt) < 1e-6) return
      setHold({ g, rev: d.rev })
      // Slip moves the media under the clip the other way from the drag (Premiere: drag right = earlier frames).
      await film.run([{ id: g.kind === 'slip' ? 'timeline.slip' : 'timeline.slide', params: { clip: g.id, delta: toTicks(g.kind === 'slip' ? -g.dt : g.dt) } }])
    }
  }

  const startHand = (e: RPointerEvent): void => {
    const el = scrollRef.current!
    const x0 = e.clientX
    const y0 = e.clientY
    const sl = el.scrollLeft
    const st = el.scrollTop
    const move = (ev: PointerEvent): void => {
      el.scrollLeft = sl - (ev.clientX - x0)
      el.scrollTop = st - (ev.clientY - y0)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  /** Empty lane: deselect and marquee-select (Selection tool), razor all tracks (Shift), hand. */
  const onLanesDown = (e: RPointerEvent): void => {
    if (e.button !== 0 || !doc) return
    if (tool === 'hand') return startHand(e)
    if (tool === 'razor') return
    const el = scrollRef.current!
    const r = el.getBoundingClientRect()
    const toLocal = (cx: number, cy: number): [number, number] => [cx - r.left - HEADER_W + el.scrollLeft, cy - r.top - RULER_H + el.scrollTop]
    const [x0, y0] = toLocal(e.clientX, e.clientY)
    if (!e.shiftKey) film.select([])
    useFilm.setState({ captionSel: [] })
    const pid = e.pointerId
    const base = useFilm.getState().selection
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pid) return
      const [x1, y1] = toLocal(ev.clientX, ev.clientY)
      setGesture({ kind: 'marquee', x0, y0, x1, y1 })
      const t0 = Math.min(x0, x1) / zoom
      const t1 = Math.max(x0, x1) / zoom
      const ya = Math.min(y0, y1)
      const yb = Math.max(y0, y1)
      const hit: number[] = []
      for (const row of rows) {
        if (!row.track || row.top + row.h < ya || row.top > yb) continue
        for (const c of row.track.clips) if (c.end > t0 && c.start < t1) hit.push(c.id)
      }
      useFilm.setState({ selection: [...new Set([...base, ...film.withLinks(hit)])], transition: null })
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== pid) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setGesture(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const scrub = (e: RPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    clock.pause()
    const pid = e.pointerId
    const set = (cx: number): void => clock.seek(frame(timeAt(cx)))
    set(e.clientX)
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId === pid) set(ev.clientX)
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== pid) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // ─── Drops: library media, project items, effects ─────────────────────────

  const onDragOver = (e: React.DragEvent): void => {
    const types = e.dataTransfer.types
    if (!types.includes(ASSET_MIME) && !types.includes(ITEM_MIME) && !types.includes(EFFECT_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (types.includes(EFFECT_MIME)) return setDrop(null)
    const row = rowAt(e.clientY)
    const t = frame(timeAt(e.clientX))
    const a = dragState.asset
    const len = a?.duration ?? (a?.kind === 'image' ? 5 : 5)
    setDrop({ row, t, w: len * zoom })
  }
  const onDrop = async (e: React.DragEvent): Promise<void> => {
    setDrop(null)
    if (!doc) return
    const row = rows[rowAt(e.clientY)]
    const t = frame(timeAt(e.clientX))
    const insert = e.ctrlKey || e.metaKey
    const fx = e.dataTransfer.getData(EFFECT_MIME)
    if (fx) {
      e.preventDefault()
      const { id, kind } = JSON.parse(fx) as { id: string; kind: string }
      const clip = row?.track?.clips.find((c) => t >= c.start - 0.1 && t <= c.end + 0.1)
      if (!clip) return
      if (kind === 'VideoTransition' || kind === 'AudioTransition') {
        // Dropped near the start = the clip's in edge, else its out edge.
        const edge = t - clip.start < (clip.end - clip.start) / 2 ? 'in' : 'out'
        await film.run([{ id: kind === 'VideoTransition' ? 'sequence.applyVideoTransition' : 'sequence.applyAudioTransition', params: { clip: clip.id, effect: id, edge, frames: Math.round(fps) } }])
      } else {
        const targets = useFilm.getState().selection.includes(clip.id) ? useFilm.getState().selection : [clip.id]
        await film.run([{ id: 'effects.apply', params: { clips: targets, effect: id } }], { select: () => [clip.id] })
      }
      return
    }
    const item = e.dataTransfer.getData(ITEM_MIME)
    const trackName = row?.track ? trackLabel(doc, row.track) : 'V1'
    if (item) {
      e.preventDefault()
      await film.run([{ id: 'timeline.place', params: { item: Number(item), track: trackName, seconds: t, insert, ...(row?.kind === 'audio' ? { video: false, audio: true } : {}) } }])
      return
    }
    const list = dragState.assets ?? (dragState.asset ? [dragState.asset] : [])
    if (!list.length) return
    e.preventDefault()
    const audioRow = row?.kind === 'audio'
    // A picture dropped on a sound track goes to V1; sound on a picture track goes to the first sound track.
    const track = audioRow ? (list.every((a) => a.kind === 'audio') ? trackName : 'V1') : list.every((a) => a.kind === 'audio') ? 'A1' : trackName
    await film.run([{ id: 'timeline.placeAssets', params: { assets: list.map((a) => a.id), track, seconds: t, insert } }])
  }

  if (!doc) return <div className="flex-1" />

  const rowOf = (track: FilmTrack): number => rows.findIndex((r) => r.track === track)
  const g = gesture ?? hold?.g ?? null

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <ToolsColumn tool={tool} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TimelineBar doc={doc} fit={fit} />
        <div
          ref={scrollRef}
          className={cn('relative min-h-0 flex-1 overflow-auto overscroll-contain', tool === 'hand' && 'cursor-grab', tool === 'razor' && 'cursor-crosshair')}
          onDragOver={onDragOver}
          onDragLeave={() => setDrop(null)}
          onDrop={(e) => void onDrop(e)}
        >
          <div className="relative" style={{ width: HEADER_W + contentW, height: RULER_H + lanesH }}>
            {/* Ruler */}
            <div className="sticky top-0 z-40 flex border-b border-line bg-solid" style={{ height: RULER_H }}>
              <div className="sticky left-0 z-10 flex shrink-0 items-center gap-1 border-r border-line bg-solid px-2.5" style={{ width: HEADER_W }}>
                <span className="font-mono text-[12px] text-accent tabular-nums [text-shadow:0_0_10px_var(--glow-soft)]">
                  <LiveTimecode fps={Math.round(fps)} />
                </span>
              </div>
              <div className="relative cursor-ew-resize touch-none" style={{ width: contentW }} onPointerDown={scrub}>
                <Ruler zoom={zoom} width={contentW} fps={fps} doc={doc} />
                <div ref={headRef} className="pointer-events-none absolute top-0 left-0 z-10 will-change-transform">
                  <div className="absolute top-[3px] -left-[7px] h-[15px] w-[15px] rounded-[4px] rounded-b-[8px] bg-accent shadow-[0_2px_10px_-2px_var(--accent)]" />
                  <div className="absolute top-[16px] left-[-0.5px] h-[14px] w-px bg-accent" />
                </div>
              </div>
            </div>

            {/* Lanes */}
            <div className="relative" style={{ height: lanesH }}>
              {rows.map((row, i) => (
                <div key={`${row.kind}-${row.track?.id ?? row.caption?.id}`} className="absolute inset-x-0 flex" style={{ top: row.top, height: row.h }}>
                  <TrackHeader row={row} />
                  <div
                    className={cn('relative', row.kind === 'caption' ? 'bg-white/[0.012]' : 'bg-white/[0.02]', row.track?.locked && 'bg-[repeating-linear-gradient(135deg,transparent_0_6px,rgb(255_255_255/0.025)_6px_7px)]')}
                    style={{ width: contentW }}
                    onPointerDown={onLanesDown}
                    onClick={(e) => {
                      if (tool === 'razor' && row.track && e.shiftKey) void film.run([{ id: 'sequence.addEditAllTracks', params: { time: toTicks(frame(timeAt(e.clientX))) } }])
                    }}
                  >
                    {row.track &&
                      row.track.clips.map((c) => (
                        <ClipBox
                          key={c.id}
                          clip={c}
                          track={row.track!}
                          asset={c.assetId ? assets.get(c.assetId) : undefined}
                          zoom={zoom}
                          height={row.h}
                          selected={selection.includes(c.id)}
                          preview={previewOf(g, c, row.track!, rowOf, rows)}
                          tool={tool}
                          onDown={onClipDown}
                        />
                      ))}
                    {row.track?.transitions.map((x) => <TransitionBox key={x.id} tr={x} zoom={zoom} height={row.h} selected={transitionSel === x.id} />)}
                    {row.caption && <CaptionLane track={row.caption} zoom={zoom} height={row.h} selected={captionSel} gesture={g?.kind === 'caption' ? g : null} setGesture={setGesture} frame={frame} />}
                    {drop && drop.row === i && (
                      <div
                        className="pointer-events-none absolute inset-y-[3px] rounded-[7px] border border-dashed border-[color-mix(in_oklab,var(--accent)_75%,transparent)] bg-[color-mix(in_oklab,var(--accent)_16%,transparent)]"
                        style={{ left: drop.t * zoom, width: Math.max(8, drop.w) }}
                      />
                    )}
                  </div>
                </div>
              ))}
              {/* the divider between pictures and sound */}
              {doc.video.length > 0 && doc.audio.length > 0 && (
                <div
                  className="pointer-events-none absolute inset-x-0 h-[2px] bg-[linear-gradient(90deg,color-mix(in_oklab,var(--accent)_45%,transparent),transparent)]"
                  style={{ top: (rows.find((r) => r.kind === 'audio')?.top ?? 0) - DIVIDER / 2 - 1 }}
                />
              )}
              {g?.kind === 'marquee' && (
                <div
                  className="pointer-events-none absolute z-30 rounded-[3px] border border-[color-mix(in_oklab,var(--accent)_70%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]"
                  style={{ left: HEADER_W + Math.min(g.x0, g.x1), top: Math.min(g.y0, g.y1), width: Math.abs(g.x1 - g.x0), height: Math.abs(g.y1 - g.y0) }}
                />
              )}
              <div className="sticky left-0 z-30 flex h-9 items-center gap-1 px-2" style={{ position: 'absolute', top: rows.length ? rows[rows.length - 1].top + rows[rows.length - 1].h + 6 : 0, width: HEADER_W }}>
                <AddTrack />
              </div>
            </div>

            {/* playhead line + snap guide */}
            <div ref={lineRef} className="pointer-events-none absolute top-0 z-20 w-0 will-change-transform" style={{ height: RULER_H + lanesH }}>
              <div className="absolute inset-y-0 -left-px w-[1.5px] bg-accent shadow-[0_0_10px_color-mix(in_oklab,var(--accent)_60%,transparent)]" />
            </div>
            {snapAt !== null && <div className="pointer-events-none absolute top-0 z-20 w-px bg-accent-2 shadow-[0_0_8px_var(--accent-2)]" style={{ left: HEADER_W + snapAt * zoom, height: RULER_H + lanesH }} />}
            {g && (g.kind === 'trim' || g.kind === 'move' || g.kind === 'roll' || g.kind === 'slip' || g.kind === 'slide') && gesture && <DeltaBadge g={g} doc={doc} zoom={zoom} fps={fps} />}
          </div>
        </div>
        <ZoomBar zoom={zoom} fit={fit} />
      </div>
    </div>
  )
}

/** The fit action, for the Edit tab's `\` key. */
export const timelineFit: { current: () => void } = { current: () => {} }

/** Where a clip draws during a gesture. */
function previewOf(g: Gesture | null, c: FilmClip, track: FilmTrack, rowOf: (t: FilmTrack) => number, rows: Row[]): { start: number; end: number; rowDelta?: number; slip?: number; ghost?: boolean } | undefined {
  if (!g) return undefined
  if (g.kind === 'move' && g.ids.includes(c.id)) {
    const target = rows[rowOf(track) + g.rowDelta]
    const ok = target?.track && target.kind === track.kind
    return { start: c.start + g.dt, end: c.end + g.dt, rowDelta: ok ? g.rowDelta : 0, ghost: g.copy }
  }
  if (g.kind === 'trim' && g.id === c.id) return g.edge === 'in' ? { start: c.start + g.dt, end: c.end } : { start: c.start, end: c.end + g.dt }
  if (g.kind === 'roll') {
    if (g.left === c.id) return { start: c.start, end: c.end + g.dt }
    if (g.right === c.id) return { start: c.start + g.dt, end: c.end }
  }
  if (g.kind === 'slide' && g.id === c.id) return { start: c.start + g.dt, end: c.end + g.dt }
  if (g.kind === 'slip' && g.id === c.id) return { start: c.start, end: c.end, slip: -g.dt }
  return undefined
}

// ─── Clips ───────────────────────────────────────────────────────────────────

function kindOf(c: FilmClip, track: FilmTrack, asset: Asset | undefined): ClipKind {
  if (c.kind === 'graphic') return 'text'
  if (track.kind === 'audio') return 'audio'
  if (asset?.kind === 'image') return 'image'
  return 'video'
}

const ClipBox = memo(function ClipBox({
  clip,
  track,
  asset,
  zoom,
  height,
  selected,
  preview,
  tool,
  onDown
}: {
  clip: FilmClip
  track: FilmTrack
  asset: Asset | undefined
  zoom: number
  height: number
  selected: boolean
  preview?: { start: number; end: number; rowDelta?: number; slip?: number; ghost?: boolean }
  tool: FilmTool
  onDown: (e: RPointerEvent, clip: FilmClip, track: FilmTrack, edge: 'in' | 'out' | null) => void
}): React.JSX.Element {
  const start = preview?.start ?? clip.start
  const end = preview?.end ?? clip.end
  const kind = kindOf(clip, track, asset)
  // ClipView draws Stitch's clip look; it reads a Stitch clip.
  const view = useMemo<TimelineClip>(
    () => ({
      id: String(clip.id),
      assetId: clip.assetId ?? '',
      trackId: String(track.id),
      start,
      in: clip.sourceIn + (preview?.slip ?? 0) + (preview && preview.start !== clip.start && !preview.slip ? (preview.start - clip.start) * clip.speed : 0),
      out: clip.sourceIn + (preview?.slip ?? 0) + (end - clip.start) * clip.speed,
      volume: 1,
      muted: track.kind === 'audio' ? track.muted : false,
      ...(clip.kind === 'graphic' ? { text: { content: clip.name || 'Graphic', size: 64, color: '#ffffff', x: 0.5, y: 0.5 } } : {})
    }),
    [clip, track, start, end, preview]
  )
  const fx = clip.effects.filter((e) => !INTRINSIC.has(e.effect))
  const animated = clip.effects.some((e) => Object.values(e.params).some((p) => p.keyframes > 0))
  const edgeW = tool === 'select' || tool === 'ripple' || tool === 'roll' || tool === 'rateStretch' || tool === 'trackForward' ? 7 : 0
  const edgeCursor = tool === 'ripple' ? 'cursor-[col-resize]' : tool === 'roll' ? 'cursor-col-resize' : 'cursor-ew-resize'
  return (
    <div
      role="button"
      aria-label={`${clip.name} ${timecode(clip.start, 30)}`}
      aria-pressed={selected}
      className={cn('absolute inset-y-[3px] touch-none', !clip.enabled && 'opacity-45', preview?.ghost && 'opacity-70', tool === 'slip' || tool === 'slide' ? 'cursor-ew-resize' : tool === 'razor' ? 'cursor-crosshair' : 'cursor-default')}
      style={{ left: start * zoom, width: Math.max(2, (end - start) * zoom), transform: preview?.rowDelta ? `translateY(${preview.rowDelta * (height + GAP)}px)` : undefined, zIndex: preview ? 5 : selected ? 2 : 1 }}
      onPointerDown={(e) => onDown(e, clip, track, null)}
      onContextMenu={(e) => {
        e.preventDefault()
        if (!useFilm.getState().selection.includes(clip.id)) film.select(film.withLinks([clip.id]))
        openClipMenu(e.clientX, e.clientY)
      }}
    >
      <ClipView clip={view} asset={asset} kind={kind} zoom={zoom} height={height - 6} selected={selected} dragging={!!preview} locked={track.locked} dimmed={!clip.enabled} />
      {(fx.length > 0 || animated || clip.speed !== 1 || clip.reverse) && (end - start) * zoom > 48 && (
        <div className="pointer-events-none absolute top-[3px] right-[8px] z-[2] flex items-center gap-1">
          {clip.speed !== 1 && <span className="rounded-full bg-black/65 px-1.5 text-[9.5px] leading-[15px] font-semibold text-white ring-1 ring-white/15">{Math.round(clip.speed * 100)}%</span>}
          {clip.reverse && <span className="rounded-full bg-black/65 px-1.5 text-[9.5px] leading-[15px] font-semibold text-white ring-1 ring-white/15">◀</span>}
          {(fx.length > 0 || animated) && (
            <span className={cn('rounded-full px-1.5 text-[9.5px] leading-[15px] font-bold tracking-wide ring-1', fx.length ? 'bg-[color-mix(in_oklab,var(--accent)_70%,black)] text-white ring-white/20' : 'bg-black/65 text-fg-2 ring-white/15')}>fx</span>
          )}
        </div>
      )}
      {edgeW > 0 && !track.locked && (
        <>
          <div className={cn('absolute inset-y-0 left-0 z-[3]', edgeCursor)} style={{ width: edgeW }} onPointerDown={(e) => onDown(e, clip, track, 'in')} />
          <div className={cn('absolute inset-y-0 right-0 z-[3]', edgeCursor)} style={{ width: edgeW }} onPointerDown={(e) => onDown(e, clip, track, 'out')} />
        </>
      )}
    </div>
  )
})

function TransitionBox({ tr, zoom, height, selected }: { tr: FilmTransition; zoom: number; height: number; selected: boolean }): React.JSX.Element {
  const w = Math.max(6, tr.duration * zoom)
  const name = tr.effect.replace(/_/g, ' ')
  return (
    <Tooltip content={<span className="capitalize">{name}</span>}>
      <button
        aria-label={`Transition ${name}`}
        aria-pressed={selected}
        className={cn(
          'absolute top-[3px] z-[4] overflow-hidden rounded-[6px] text-left ring-1 transition-[box-shadow] duration-150',
          selected ? 'ring-accent shadow-[0_0_12px_-2px_var(--glow)]' : 'ring-white/25 hover:ring-white/45'
        )}
        style={{ left: tr.start * zoom, width: w, height: Math.min(20, height - 6), background: 'linear-gradient(135deg, color-mix(in oklab, var(--accent) 55%, black) 0 50%, color-mix(in oklab, var(--accent-2) 55%, black) 50% 100%)' }}
        onPointerDown={(e) => {
          e.stopPropagation()
          useFilm.setState({ transition: tr.id, selection: [], upper: 'effectControls' })
        }}
        onKeyDown={(e) => {
          if (e.key === 'Delete' || e.key === 'Backspace') {
            e.stopPropagation()
            void film.run([{ id: 'sequence.removeTransition', params: { transitions: [tr.id] } }])
          }
        }}
      >
        {w > 46 && <span className="block truncate px-1 text-[9.5px] leading-[20px] font-semibold text-white capitalize drop-shadow-[0_1px_1px_rgb(0_0_0/0.8)]">{name}</span>}
      </button>
    </Tooltip>
  )
}

// ─── Captions lane ───────────────────────────────────────────────────────────

function CaptionLane({
  track,
  zoom,
  height,
  selected,
  gesture,
  setGesture,
  frame
}: {
  track: FilmCaptionTrack
  zoom: number
  height: number
  selected: number[]
  gesture: Extract<Gesture, { kind: 'caption' }> | null
  setGesture: (g: Gesture | null) => void
  frame: (t: number) => number
}): React.JSX.Element {
  const down = (e: RPointerEvent, id: number, edge: 'in' | 'out' | null): void => {
    e.stopPropagation()
    if (e.button !== 0) return
    useFilm.setState({ captionSel: e.shiftKey ? [...new Set([...useFilm.getState().captionSel, id])] : [id], selection: [], side: 'text' })
    if (track.locked) return
    const x0 = e.clientX
    let g: Extract<Gesture, { kind: 'caption' }> | null = null
    const move = (ev: PointerEvent): void => {
      if (Math.abs(ev.clientX - x0) < 3 && !g) return
      g = { kind: 'caption', id, dt: frame((ev.clientX - x0) / zoom), edge }
      setGesture(g)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setGesture(null)
      if (!g || Math.abs(g.dt) < 1e-6) return
      void film.run([g.edge ? { id: 'captions.trim', params: { caption: id, edge: g.edge, delta: toTicks(g.dt) } } : { id: 'captions.move', params: { captions: [id], delta: toTicks(g.dt) } }])
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <>
      {track.captions.map((c) => {
        const gs = gesture?.id === c.id ? gesture : null
        const s = c.start + (gs && gs.edge !== 'out' ? gs.dt : 0)
        const e = c.end + (gs && gs.edge !== 'in' ? gs.dt : 0)
        const on = selected.includes(c.id)
        return (
          <div
            key={c.id}
            role="button"
            aria-label={`Caption ${c.text}`}
            aria-pressed={on}
            className={cn(
              'absolute inset-y-[3px] overflow-hidden rounded-[5px] px-1.5 text-[10.5px] leading-[20px] font-medium whitespace-nowrap ring-1 touch-none',
              on ? 'bg-[color-mix(in_oklab,var(--accent)_32%,#0b0a10)] text-fg ring-accent' : 'bg-[color-mix(in_oklab,var(--accent)_14%,#0b0a10)] text-fg-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]'
            )}
            style={{ left: s * zoom, width: Math.max(4, (e - s) * zoom), height: height - 6 }}
            onPointerDown={(ev) => down(ev, c.id, null)}
          >
            <span className="pointer-events-none block truncate">{c.text}</span>
            <div className="absolute inset-y-0 left-0 w-[6px] cursor-ew-resize" onPointerDown={(ev) => down(ev, c.id, 'in')} />
            <div className="absolute inset-y-0 right-0 w-[6px] cursor-ew-resize" onPointerDown={(ev) => down(ev, c.id, 'out')} />
          </div>
        )
      })}
    </>
  )
}

// ─── Track headers ───────────────────────────────────────────────────────────

function TrackHeader({ row }: { row: Row }): React.JSX.Element {
  const t = row.track
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(t?.name ?? row.caption?.name ?? '')
  useEffect(() => setName(t?.name ?? row.caption?.name ?? ''), [t?.name, row.caption?.name])
  const set = (patch: Record<string, unknown>): void => {
    if (t) void film.run([{ id: 'timeline.setTrack', params: { track: t.id, ...patch } }], { quiet: true })
    else if (row.caption) void film.run([{ id: 'captions.setTrack', params: { track: row.caption.id, ...patch } }], { quiet: true })
  }
  const locked = t?.locked ?? row.caption?.locked ?? false
  return (
    <div
      className="group/th sticky left-0 z-30 flex shrink-0 items-center gap-1 border-r border-line bg-solid pr-1.5 pl-1.5"
      style={{ width: HEADER_W }}
      onContextMenu={(e) => {
        e.preventDefault()
        if (t) openTrackMenu(e.clientX, e.clientY, t, row.label)
      }}
    >
      <span
        className={cn(
          'grid h-[22px] w-[26px] shrink-0 place-items-center rounded-md text-[10.5px] font-bold tabular-nums',
          row.kind === 'video' ? 'clay-btn glow-accent' : row.kind === 'audio' ? 'clay-btn text-[color-mix(in_oklab,var(--accent-2)_80%,white)]' : 'clay-btn text-fg-2'
        )}
      >
        {row.label}
      </span>
      <HeaderToggle label={locked ? 'Unlock track' : 'Lock track'} on={locked} onClick={() => set({ locked: !locked })}>
        {locked ? <Lock /> : <LockOpen />}
      </HeaderToggle>
      {row.kind === 'video' && t && (
        <HeaderToggle label={t.enabled ? 'Toggle track output (on)' : 'Toggle track output (off)'} on={!t.enabled} onClick={() => set({ enabled: !t.enabled })}>
          {t.enabled ? <Eye /> : <EyeOff />}
        </HeaderToggle>
      )}
      {row.kind === 'audio' && t && (
        <>
          <HeaderToggle label="Mute track" on={t.muted} onClick={() => set({ muted: !t.muted })}>
            <span className="text-[10px] font-bold">M</span>
          </HeaderToggle>
          <HeaderToggle label="Solo track" on={t.solo} onClick={() => set({ solo: !t.solo })}>
            <span className="text-[10px] font-bold">S</span>
          </HeaderToggle>
        </>
      )}
      {row.kind === 'caption' && row.caption && (
        <HeaderToggle label={row.caption.enabled ? 'Hide captions' : 'Show captions'} on={!row.caption.enabled} onClick={() => set({ enabled: !row.caption!.enabled })}>
          {row.caption.enabled ? <Eye /> : <EyeOff />}
        </HeaderToggle>
      )}
      {editing ? (
        <input
          autoFocus
          value={name}
          aria-label="Track name"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            setEditing(false)
            if (name.trim() && name !== (t?.name ?? row.caption?.name)) set({ name: name.trim() })
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            if (e.key === 'Escape') setEditing(false)
          }}
          className="milled-field h-6 min-w-0 flex-1 rounded-md px-1.5 text-[11px]"
        />
      ) : (
        <button className="min-w-0 flex-1 truncate text-left text-[11px] font-medium text-fg-2 hover:text-fg" onDoubleClick={() => setEditing(true)} title="Double-click to rename">
          {t?.name ?? row.caption?.name ?? ''}
        </button>
      )}
      {row.kind === 'audio' && t && <TrackMeter muted={t.muted} />}
    </div>
  )
}

function HeaderToggle({ label, on, onClick, children }: { label: string; on: boolean; onClick: () => void; children: ReactNode }): React.JSX.Element {
  return (
    <button
      aria-label={label}
      aria-pressed={on}
      title={label}
      data-on={on ? 'true' : undefined}
      onClick={onClick}
      className={cn('clay-ghost grid size-[22px] shrink-0 place-items-center rounded-md [&>svg]:size-3', on ? 'glow-accent' : 'text-fg-3 hover:text-fg')}
    >
      {children}
    </button>
  )
}

/** A quiet level hint per sound track (the real meters are in the Audio Track Mixer). */
function TrackMeter({ muted }: { muted: boolean }): React.JSX.Element {
  return <span className={cn('h-4 w-[3px] shrink-0 rounded-full', muted ? 'bg-white/10' : 'bg-[linear-gradient(0deg,var(--accent)_0%,var(--accent-2)_70%,transparent_100%)] opacity-60')} />
}

function AddTrack(): React.JSX.Element {
  return (
    <>
      <button onClick={() => void film.run([{ id: 'sequence.addTracks', params: { video: 1, audio: 0 } }])} className="clay-ghost flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-fg-3 hover:text-fg">
        <Plus className="size-3" /> V
      </button>
      <button onClick={() => void film.run([{ id: 'sequence.addTracks', params: { video: 0, audio: 1 } }])} className="clay-ghost flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-fg-3 hover:text-fg">
        <Plus className="size-3" /> A
      </button>
      <button onClick={() => void film.run([{ id: 'captions.newTrack', params: { format: 'Subtitle', name: 'Subtitles' } }])} className="clay-ghost flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-fg-3 hover:text-fg">
        <Plus className="size-3" /> C
      </button>
    </>
  )
}

// ─── Ruler ───────────────────────────────────────────────────────────────────

function Ruler({ zoom, width, fps, doc }: { zoom: number; width: number; fps: number; doc: FilmDoc }): React.JSX.Element {
  // Label spacing: the smallest step that leaves ~90 px between labels.
  const steps = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = steps.find((s) => s * zoom >= 90) ?? 600
  const minor = step / 5
  const n = Math.ceil(width / zoom / minor)
  const ticks: ReactNode[] = []
  for (let i = 0; i <= Math.min(n, 4000); i++) {
    const t = i * minor
    const major = i % 5 === 0
    ticks.push(<div key={i} className={cn('absolute bottom-0 w-px', major ? 'h-2.5 bg-white/30' : 'h-1.5 bg-white/12')} style={{ left: t * zoom }} />)
    if (major)
      ticks.push(
        <span key={`l${i}`} className="absolute top-[3px] font-mono text-[10px] text-fg-3 tabular-nums" style={{ left: t * zoom + 4 }}>
          {rulerLabel(t, Math.round(fps), step < 1)}
        </span>
      )
  }
  const { markIn, markOut } = doc.sequence
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      {(markIn !== undefined || markOut !== undefined) && (
        <div
          className="absolute inset-y-0 bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] shadow-[inset_1px_0_0_var(--accent),inset_-1px_0_0_var(--accent)]"
          style={{ left: (markIn ?? 0) * zoom, width: Math.max(1, ((markOut ?? doc.sequence.duration) - (markIn ?? 0)) * zoom) }}
        />
      )}
      {ticks}
      {doc.markers.map((m, i) => (
        <div key={m.id ?? i} title={m.name || 'Marker'} className="absolute top-0 -translate-x-1/2" style={{ left: m.time * zoom }}>
          <div className="h-[11px] w-[9px] rounded-b-[4px] rounded-t-[2px] bg-accent-2 shadow-[0_0_8px_var(--accent-2)]" />
          {m.duration > 0 && <div className="absolute top-[3px] left-[9px] h-[5px] rounded-r-full bg-[color-mix(in_oklab,var(--accent-2)_45%,transparent)]" style={{ width: m.duration * zoom }} />}
        </div>
      ))}
    </div>
  )
}

function LiveTimecode({ fps }: { fps: number }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => clock.onTime((t) => ref.current && (ref.current.textContent = timecode(t, fps))), [fps])
  return <span ref={ref}>00:00:00:00</span>
}

// ─── Bars ────────────────────────────────────────────────────────────────────

function TimelineBar({ doc, fit }: { doc: FilmDoc; fit: () => void }): React.JSX.Element {
  const snapping = useFilm((s) => s.snapping)
  const linked = useFilm((s) => s.linked)
  const busy = useFilm((s) => s.busy)
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line px-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className={cn('size-1.5 shrink-0 rounded-full', busy ? 'bg-accent shadow-[0_0_8px_var(--accent)]' : 'bg-white/20')} />
        <span className="label-caps shrink-0 text-fg-2">Timeline</span>
        <span className="truncate text-[11.5px] text-fg-3">{doc.sequence.name}</span>
      </div>
      <div className="flex-1" />
      <Tooltip content={tipKey('Snap in Timeline', 'S')}>
        <button aria-label="Snap in Timeline" aria-pressed={snapping} data-on={snapping || undefined} onClick={() => film.set({ snapping: !snapping })} className={cn('clay-ghost grid size-7 place-items-center rounded-lg [&>svg]:size-3.5', snapping ? 'glow-accent' : 'text-fg-3 hover:text-fg')}>
          <Magnet />
        </button>
      </Tooltip>
      <Tooltip content="Linked Selection">
        <button aria-label="Linked Selection" aria-pressed={linked} data-on={linked || undefined} onClick={() => film.set({ linked: !linked })} className={cn('clay-ghost grid size-7 place-items-center rounded-lg [&>svg]:size-3.5', linked ? 'glow-accent' : 'text-fg-3 hover:text-fg')}>
          <Link2 />
        </button>
      </Tooltip>
      <Tooltip content={tipKey('Add Marker', 'M')}>
        <button aria-label="Add Marker" onClick={() => void film.run([{ id: 'markers.add', params: { target: 'program', time: toTicks(clock.time) } }], { quiet: true })} className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-3 hover:text-fg">
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round">
            <path d="M7 3h10v12l-5 5-5-5z" />
          </svg>
        </button>
      </Tooltip>
      <Tooltip content={tipKey('Zoom to sequence', '\\')}>
        <button aria-label="Zoom to sequence" onClick={fit} className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-3 hover:text-fg [&>svg]:size-3.5">
          <ChevronsLeftRight />
        </button>
      </Tooltip>
    </div>
  )
}

function ZoomBar({ zoom, fit }: { zoom: number; fit: () => void }): React.JSX.Element {
  return (
    <div className="flex h-7 shrink-0 items-center gap-2 border-t border-line px-2.5">
      <button aria-label="Zoom out" onClick={() => film.setZoom(zoom / 1.4)} className="text-fg-3 hover:text-fg">
        <ZoomOut className="size-3.5" />
      </button>
      <input
        type="range"
        aria-label="Timeline zoom"
        min={0}
        max={1000}
        value={Math.round((Math.log(zoom / 2) / Math.log(900 / 2)) * 1000)}
        onChange={(e) => film.setZoom(2 * Math.pow(900 / 2, Number(e.target.value) / 1000))}
        className="h-1 w-40 accent-[var(--accent)]"
      />
      <button aria-label="Zoom in" onClick={() => film.setZoom(zoom * 1.4)} className="text-fg-3 hover:text-fg">
        <ZoomIn className="size-3.5" />
      </button>
      <button onClick={fit} className="ml-1 text-[11px] font-medium text-fg-3 hover:text-fg">
        Fit
      </button>
    </div>
  )
}

function DeltaBadge({ g, doc, zoom, fps }: { g: Gesture; doc: FilmDoc; zoom: number; fps: number }): React.JSX.Element | null {
  const dt = 'dt' in g ? g.dt : 0
  const id = g.kind === 'move' ? g.ids[0] : g.kind === 'roll' ? g.left : 'id' in g ? g.id : undefined
  const c = id !== undefined ? findClip(doc, id)?.clip : undefined
  if (!c) return null
  const x = HEADER_W + (g.kind === 'trim' && g.edge === 'out' ? c.end + dt : g.kind === 'roll' ? c.end + dt : c.start + dt) * zoom
  const sign = dt >= 0 ? '+' : '−'
  const label = g.kind === 'move' && g.insert ? 'Insert' : g.kind === 'move' && g.copy ? 'Copy' : g.kind === 'trim' && g.mode === 'ripple' ? 'Ripple' : g.kind === 'trim' && g.mode === 'rate' ? 'Rate' : null
  return (
    <div className="pointer-events-none absolute z-50 -translate-x-1/2 rounded-md border border-line-strong bg-[rgb(14_12_21/0.92)] px-1.5 py-0.5 font-mono text-[10.5px] whitespace-nowrap text-fg shadow-[0_6px_16px_-6px_rgb(0_0_0/0.8)]" style={{ left: x, top: RULER_H + 2 }}>
      {label && <span className="mr-1 text-accent">{label}</span>}
      {sign}
      {timecode(Math.abs(dt), Math.round(fps))}
    </div>
  )
}

// ─── Tools ───────────────────────────────────────────────────────────────────

function ToolsColumn({ tool }: { tool: FilmTool }): React.JSX.Element {
  return (
    <div role="toolbar" aria-label="Tools" aria-orientation="vertical" className="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-line py-2">
      {TOOLS.map((t) => (
        <Tooltip key={t.tool} side="right" content={tipKey(t.label, t.key)}>
          <motion.button
            whileTap={{ scale: 0.9 }}
            transition={spring}
            aria-label={t.label}
            aria-pressed={tool === t.tool}
            data-on={tool === t.tool ? 'true' : undefined}
            onClick={() => film.set({ tool: t.tool })}
            className={cn('clay-ghost grid size-7.5 place-items-center rounded-lg [&>svg]:size-3.5', tool === t.tool ? 'glow-accent' : 'text-fg-3 hover:text-fg')}
          >
            {t.icon}
          </motion.button>
        </Tooltip>
      ))}
    </div>
  )
}

function tipKey(label: string, key: string): ReactNode {
  return (
    <span className="flex items-center gap-2">
      {label}
      <Kbd>{key}</Kbd>
    </span>
  )
}

function RippleGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 5v14" />
      <path d="M12 9l4 3-4 3" />
      <path d="M18 5v14" opacity={0.5} />
    </svg>
  )
}

function SlipGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 7h16v10H4z" />
      <path d="M9 12h6M9 12l2-2M9 12l2 2M15 12l-2-2M15 12l-2 2" />
    </svg>
  )
}

function SlideGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7v10M21 7v10" />
      <path d="M8 8h8v8H8z" />
      <path d="M5 12h2M17 12h2" />
    </svg>
  )
}

// ─── Context menus ───────────────────────────────────────────────────────────

type MenuState = { x: number; y: number; kind: 'clip' } | { x: number; y: number; kind: 'track'; track: FilmTrack; label: string }
let setMenu: ((m: MenuState | null) => void) | null = null
function openClipMenu(x: number, y: number): void {
  setMenu?.({ x, y, kind: 'clip' })
}
function openTrackMenu(x: number, y: number, track: FilmTrack, label: string): void {
  setMenu?.({ x, y, kind: 'track', track, label })
}

/** Premiere's clip and track context menus, at the pointer. */
export function TimelineMenus(): React.JSX.Element {
  const [menu, set] = useState<MenuState | null>(null)
  useEffect(() => {
    setMenu = set
    return () => {
      setMenu = null
    }
  }, [])
  const sel = useFilm((s) => s.selection)
  const doc = useFilm((s) => s.doc)
  const clips = sel.map((id) => findClip(doc, id)?.clip).filter((x): x is FilmClip => !!x)
  const first = clips[0]
  const run = (id: string, params: Record<string, unknown> = {}): void => void film.run([{ id, params: { clips: sel, ...params } }])
  // Commands that act on the engine's own selection get it first.
  const onSel = (id: string, params: Record<string, unknown> = {}): void => void film.run([{ id: 'timeline.select', params: { clips: sel, add: false, toggle: false } }, { id, params }])
  return (
    <PointMenu at={menu ? { x: menu.x, y: menu.y } : null} onClose={() => set(null)}>
      {menu?.kind === 'clip' && (
        <>
          <MenuLabel>{clips.length > 1 ? `${clips.length} clips` : (first?.name ?? 'Clip')}</MenuLabel>
          <MenuItem onSelect={() => run('edit.clear')} hint="⌫">
            Clear
          </MenuItem>
          <MenuItem onSelect={() => run('edit.rippleDelete')} hint="⇧⌫">
            Ripple Delete
          </MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => run('clip.enable')} hint="⇧E">
            {first?.enabled === false ? 'Enable' : 'Disable'}
          </MenuItem>
          <MenuItem onSelect={() => run('clip.link')}>{first?.link !== undefined ? 'Unlink' : 'Link'}</MenuItem>
          <MenuItem onSelect={() => onSel('clip.group')}>Group</MenuItem>
          <MenuItem onSelect={() => onSel('clip.ungroup')}>Ungroup</MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => openSpeed(sel)} hint="Ctrl+R">
            Speed/Duration…
          </MenuItem>
          <MenuItem onSelect={() => openGain(sel)} hint="G">
            Audio Gain…
          </MenuItem>
          <MenuItem onSelect={() => run('clip.frameHold', { time: toTicks(clock.time) })}>Add Frame Hold</MenuItem>
          <MenuItem onSelect={() => run('clip.insertFrameHoldSegment', { clip: sel[0], time: toTicks(clock.time) })}>Insert Frame Hold Segment</MenuItem>
          <MenuItem onSelect={() => run('clip.setTimeInterpolation', { mode: 'opticalFlow' })}>Optical Flow</MenuItem>
          <MenuItem onSelect={() => run('clip.setTimeInterpolation', { mode: 'frameBlending' })}>Frame Blending</MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => run('clip.fitToFrame')}>Fit to Frame</MenuItem>
          <MenuItem onSelect={() => run('clip.fillFrame')}>Fill Frame</MenuItem>
          <MenuItem onSelect={() => onSel('clip.nest', { name: 'Nested Sequence' })}>Nest…</MenuItem>
          <MenuItem onSelect={() => run('clip.sceneEditDetection', { applyCuts: true, wait: true })}>Scene Edit Detection</MenuItem>
          <MenuItem onSelect={() => run('clip.remix', { clip: sel[0] })}>Remix to Length</MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => useFilm.setState({ side: 'lumetri', upper: 'effectControls' })}>Lumetri Color</MenuItem>
          <MenuItem onSelect={() => useFilm.setState({ side: 'sound' })}>Essential Sound</MenuItem>
          <MenuItem onSelect={() => run('edit.removeAttributes')}>Remove Attributes</MenuItem>
        </>
      )}
      {menu?.kind === 'track' && (
        <>
          <MenuLabel>{`Track ${menu.label}`}</MenuLabel>
          <MenuItem onSelect={() => void film.run([{ id: 'sequence.addTracks', params: menu.track.kind === 'video' ? { video: 1, audio: 0 } : { video: 0, audio: 1 } }])}>Add Track</MenuItem>
          <MenuItem danger onSelect={() => void film.run([{ id: 'sequence.deleteTrack', params: { track: menu.track.id } }])}>
            Delete Track
          </MenuItem>
        </>
      )}
    </PointMenu>
  )
}

// Small dialogs the menus open (Speed/Duration, Audio Gain) live in Dialogs.tsx.
let speedOpener: ((ids: number[]) => void) | null = null
let gainOpener: ((ids: number[]) => void) | null = null
export function registerClipDialogs(speed: (ids: number[]) => void, gain: (ids: number[]) => void): void {
  speedOpener = speed
  gainOpener = gain
}
export function openSpeed(ids: number[]): void {
  speedOpener?.(ids)
}
export function openGain(ids: number[]): void {
  gainOpener?.(ids)
}
