// MIDI piano roll: draw, move, resize, delete and multi-select notes on a snapping grid, a velocity lane,
// quantize, and a keyboard that auditions the track's instrument. Drum tracks label rows with the General
// MIDI drum names. Every change is one `updateClip(…, 'notes:<clip>')` (drags merge into one undo step).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { AlignHorizontalJustifyStart, ArrowDown, ArrowUp, BarChart3, Maximize2, Minus, MousePointer2, Pencil, Plus, Trash2 } from 'lucide-react'
import type { DawClip, DawTrack, MidiNote } from '@shared/music'
import { cn } from '@/lib/utils'
import { LiquidGroup } from '@/components/ui/liquid'
import { spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { Tooltip } from '@/components/ui/overlay'
import { dawEngine } from '../engine'
import { useDaw } from '../store'
import { GM_DRUMS } from '../fx/instruments'
import { MiniSelect } from '../fx/ui'
import { duplicateNotes, floorTo, isBlack, moveNotes, noteName, notesInRect, quantize, removeNotes, resizeNotes, snapBeats, snapTo, SNAPS } from './midi'

const KEY_W = 56
const RULER_H = 20
const LENGTHS = [
  { value: '0', label: 'Grid' },
  { value: '0.25', label: '1/16' },
  { value: '0.5', label: '1/8' },
  { value: '1', label: '1/4' },
  { value: '2', label: '1/2' },
  { value: 'bar', label: '1 bar' }
]

type Drag =
  | { kind: 'move'; base: MidiNote[]; idx: number[]; x0: number; y0: number; anchor: MidiNote; lastPitch: number }
  | { kind: 'resize'; base: MidiNote[]; idx: number[]; x0: number; anchor: MidiNote }
  | { kind: 'marquee'; b0: number; p0: number; b1: number; p1: number; add: number[] }
  | { kind: 'velocity'; base: MidiNote[] }

function ToolButton({ active, label, onClick, children, keys, liquid }: { active?: boolean; label: string; onClick: () => void; children: React.ReactNode; keys?: string; liquid?: string }): React.JSX.Element {
  return (
    <Tooltip content={keys ? `${label} · ${keys}` : label}>
      <button
        aria-label={label}
        data-liquid={liquid}
        onClick={onClick}
        className={cn('relative grid size-7 place-items-center rounded-lg text-fg-3 transition-colors hover:text-fg [&>svg]:size-3.5', active && 'text-fg')}
      >
        <span className="relative">{children}</span>
      </button>
    </Tooltip>
  )
}

export function PianoRoll({ track, clip }: { track: DawTrack; clip: DawClip }): React.JSX.Element {
  const compact = useCompact()
  const bpm = useDaw((s) => s.project?.bpm ?? 120)
  const ts = useDaw((s) => s.project?.timeSignature) ?? [4, 4]
  const q = 60 / bpm
  const barBeats = (ts[0] * 4) / ts[1]
  const notes = useMemo(() => clip.notes ?? [], [clip.notes])
  const drums = track.instrument?.type === 'drums'
  const color = clip.color ?? track.color
  const rowH = drums ? 16 : 12
  const [tool, setTool] = useState<'draw' | 'select'>('draw')
  const [snap, setSnap] = useState('1/16')
  const [lenChoice, setLenChoice] = useState('0.25')
  const [sel, setSel] = useState<number[]>([])
  const [ppb, setPpb] = useState(compact ? 40 : 56)
  const [showVel, setShowVel] = useState(!compact)
  const [marquee, setMarquee] = useState<{ b0: number; p0: number; b1: number; p1: number } | null>(null)
  const grid = snapBeats(snap)
  const newLen = lenChoice === 'bar' ? barBeats : Number(lenChoice) || grid || 0.25
  const offsetBeats = clip.offset / q
  const clipBeats = clip.duration / q
  const lastEnd = notes.reduce((m, n) => Math.max(m, n.startBeats + n.lengthBeats), 0)
  const endBeats = Math.max(offsetBeats + clipBeats, lastEnd) + barBeats * 2
  const width = endBeats * ppb
  const height = 128 * rowH
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const velRow = useRef<HTMLDivElement>(null)
  const playhead = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const raf = useRef(0)
  const pending = useRef<MidiNote[] | null>(null)

  // Keep the selection valid when notes change elsewhere (undo, agent).
  useEffect(() => setSel((s) => s.filter((i) => i < notes.length)), [notes.length])
  useEffect(() => setSel([]), [clip.id])

  // Start scrolled to the notes (or middle C) and to the clip's first bar.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const mean = notes.length ? notes.reduce((s, n) => s + n.pitch, 0) / notes.length : drums ? 42 : 60
    el.scrollTop = Math.max(0, (127 - mean) * rowH - el.clientHeight / 2 + RULER_H)
    el.scrollLeft = Math.max(0, offsetBeats * ppb - 8)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip.id, drums])

  // Playhead.
  useEffect(() => {
    let id = 0
    const tick = (): void => {
      const t = useDaw.getState().transport.time
      const beats = (t - clip.start + clip.offset) / q
      const el = playhead.current
      if (el) {
        const inside = t >= clip.start && t <= clip.start + clip.duration
        el.style.opacity = inside ? '1' : '0'
        el.style.transform = `translateX(${beats * ppb}px)`
      }
      id = requestAnimationFrame(tick)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [clip.start, clip.offset, clip.duration, q, ppb])

  const commit = (next: MidiNote[]): void => {
    pending.current = next
    if (raf.current) return
    raf.current = requestAnimationFrame(() => {
      raf.current = 0
      if (pending.current) useDaw.getState().updateClip(clip.id, { notes: pending.current }, `notes:${clip.id}`)
      pending.current = null
    })
  }
  const flush = (): void => {
    if (raf.current) cancelAnimationFrame(raf.current)
    raf.current = 0
    if (pending.current) useDaw.getState().updateClip(clip.id, { notes: pending.current }, `notes:${clip.id}`)
    pending.current = null
  }
  const audition = (pitch: number, velocity = 0.8): void => {
    try {
      dawEngine().previewNote(track.id, pitch, velocity, 0.35)
    } catch {
      /* engine not ready */
    }
  }

  const at = (e: { clientX: number; clientY: number }): { beats: number; pitch: number } => {
    const r = content.current!.getBoundingClientRect()
    return { beats: Math.max(0, (e.clientX - r.left) / ppb), pitch: Math.max(0, Math.min(127, 127 - Math.floor((e.clientY - r.top) / rowH))) }
  }
  const hitNote = (beats: number, pitch: number): number => {
    for (let i = notes.length - 1; i >= 0; i--) {
      const n = notes[i]
      if (n.pitch === pitch && beats >= n.startBeats && beats <= n.startBeats + n.lengthBeats) return i
    }
    return -1
  }

  const onDown = (e: React.PointerEvent): void => {
    if (e.button === 2) return
    const { beats, pitch } = at(e)
    const i = hitNote(beats, pitch)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    scroller.current?.focus({ preventScroll: true })
    if (i >= 0) {
      const n = notes[i]
      const edge = (n.startBeats + n.lengthBeats) * ppb - beats * ppb < 7
      let idx = sel.includes(i) ? sel : [i]
      if (e.shiftKey || e.ctrlKey || e.metaKey) idx = sel.includes(i) ? sel.filter((x) => x !== i) : [...sel, i]
      let base = notes
      // Alt-drag copies the selection and moves the copies.
      if (e.altKey && !edge) {
        const copies = idx.map((k) => ({ ...notes[k] }))
        base = [...notes, ...copies]
        idx = copies.map((_, k) => notes.length + k)
      }
      setSel(idx)
      if (edge) drag.current = { kind: 'resize', base, idx, x0: beats, anchor: n }
      else {
        drag.current = { kind: 'move', base, idx, x0: beats, y0: pitch, anchor: n, lastPitch: n.pitch }
        audition(n.pitch, n.velocity)
      }
      return
    }
    if (tool === 'draw' && !e.shiftKey) {
      const start = floorTo(beats, grid)
      const n: MidiNote = { pitch, startBeats: start, lengthBeats: newLen, velocity: 0.8 }
      const next = [...notes, n]
      const idx = [next.length - 1]
      setSel(idx)
      commit(next)
      audition(pitch)
      drag.current = { kind: 'resize', base: next, idx, x0: start + newLen, anchor: n }
      return
    }
    drag.current = { kind: 'marquee', b0: beats, p0: pitch, b1: beats, p1: pitch, add: e.shiftKey ? sel : [] }
    setMarquee({ b0: beats, p0: pitch, b1: beats, p1: pitch })
  }

  const onMove = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    const { beats, pitch } = at(e)
    if (d.kind === 'move') {
      const target = snapTo(d.anchor.startBeats + (beats - d.x0), grid)
      const dp = pitch - d.y0
      commit(moveNotes(d.base, d.idx, target - d.anchor.startBeats, dp))
      const p = d.anchor.pitch + dp
      if (p !== d.lastPitch) {
        d.lastPitch = p
        audition(p, d.anchor.velocity)
      }
    } else if (d.kind === 'resize') {
      const end = snapTo(d.anchor.startBeats + d.anchor.lengthBeats + (beats - d.x0), grid)
      commit(resizeNotes(d.base, d.idx, end - (d.anchor.startBeats + d.anchor.lengthBeats), grid || 1 / 32))
    } else if (d.kind === 'marquee') {
      d.b1 = beats
      d.p1 = pitch
      setMarquee({ b0: d.b0, p0: d.p0, b1: beats, p1: pitch })
      setSel([...new Set([...d.add, ...notesInRect(notes, d.b0, beats, d.p0, pitch)])])
    }
  }

  const onUp = (): void => {
    drag.current = null
    setMarquee(null)
    flush()
  }

  const remove = (idx: number[]): void => {
    if (!idx.length) return
    useDaw.getState().updateClip(clip.id, { notes: removeNotes(notes, idx) }, 'Delete notes')
    setSel([])
  }

  const onKey = (e: React.KeyboardEvent): void => {
    const mod = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    let handled = true
    if (k === 'delete' || k === 'backspace') remove(sel)
    else if (mod && k === 'a') setSel(notes.map((_, i) => i))
    else if (mod && k === 'd') {
      const r = duplicateNotes(notes, sel, grid || barBeats)
      useDaw.getState().updateClip(clip.id, { notes: r.notes }, 'Duplicate notes')
      setSel(r.idx)
    } else if (k === 'q' && !mod) useDaw.getState().updateClip(clip.id, { notes: quantize(notes, sel.length ? sel : null, grid || 0.25) }, 'Quantize')
    else if (k === 'escape') setSel([])
    else if ((k === 'arrowup' || k === 'arrowdown') && sel.length) {
      const dp = (k === 'arrowup' ? 1 : -1) * (e.shiftKey ? 12 : 1)
      useDaw.getState().updateClip(clip.id, { notes: moveNotes(notes, sel, 0, dp) }, `notes:${clip.id}`)
      audition(Math.min(127, Math.max(0, notes[sel[0]].pitch + dp)))
    } else if ((k === 'arrowleft' || k === 'arrowright') && sel.length) {
      const step = (grid || 0.25) * (e.shiftKey ? barBeats / (grid || 0.25) : 1)
      useDaw.getState().updateClip(clip.id, { notes: moveNotes(notes, sel, k === 'arrowleft' ? -step : step, 0) }, `notes:${clip.id}`)
    } else if (k === 'b' && !mod) setTool('draw')
    else if (k === 'v' && !mod) setTool('select')
    else handled = false
    if (handled) {
      // Keep the studio's own shortcuts (delete clip, select all clips…) out of it.
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const zoom = (f: number, anchorClientX?: number): void => {
    const el = scroller.current
    const next = Math.max(12, Math.min(320, ppb * f))
    if (el && anchorClientX !== undefined) {
      const r = el.getBoundingClientRect()
      const x = anchorClientX - r.left - KEY_W + el.scrollLeft
      const beat = x / ppb
      requestAnimationFrame(() => (el.scrollLeft = beat * next - (anchorClientX - r.left - KEY_W)))
    }
    setPpb(next)
  }

  const fitClip = (): void => {
    const bars = Math.max(1, Math.ceil((lastEnd - offsetBeats) / barBeats - 1e-6))
    useDaw.getState().updateClip(clip.id, { duration: bars * barBeats * q }, 'Fit clip to notes')
  }

  // Velocity lane painting.
  const velAt = (e: React.PointerEvent): { beats: number; v: number } => {
    const r = velRow.current!.getBoundingClientRect()
    return { beats: (e.clientX - r.left) / ppb, v: Math.max(0.02, Math.min(1, 1 - (e.clientY - r.top - 4) / (r.height - 8))) }
  }
  const paintVel = (e: React.PointerEvent): void => {
    const { beats, v } = velAt(e)
    const cur = pending.current ?? notes
    let best = -1
    let dist = 8 / ppb
    cur.forEach((n, i) => {
      const dd = Math.abs(n.startBeats - beats)
      if (dd < dist) [best, dist] = [i, dd]
    })
    if (best < 0) return
    const targets = sel.includes(best) && sel.length > 1 && e.shiftKey ? sel : [best]
    commit(cur.map((n, i) => (targets.includes(i) ? { ...n, velocity: v } : n)))
  }

  const outside = notes.length > 0 && lastEnd > offsetBeats + clipBeats + 1e-6
  const bgGrid = {
    backgroundImage: [
      `repeating-linear-gradient(to right, rgb(255 255 255 / 0.12) 0 1px, transparent 1px ${barBeats * ppb}px)`,
      `repeating-linear-gradient(to right, rgb(255 255 255 / 0.055) 0 1px, transparent 1px ${ppb}px)`,
      grid > 0 && grid * ppb >= 7 ? `repeating-linear-gradient(to right, rgb(255 255 255 / 0.025) 0 1px, transparent 1px ${grid * ppb}px)` : ''
    ]
      .filter(Boolean)
      .join(','),
    backgroundSize: `${barBeats * ppb}px 100%, ${ppb}px 100%${grid > 0 && grid * ppb >= 7 ? `, ${grid * ppb}px 100%` : ''}`
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-2 max-md:gap-0.5">
        <LiquidGroup active={tool} round={8} surface="bg-white/[0.1]" className="flex items-center rounded-lg border border-line bg-white/[0.03] p-0.5">
          <ToolButton liquid="draw" active={tool === 'draw'} label="Draw notes" keys="B" onClick={() => setTool('draw')}>
            <Pencil />
          </ToolButton>
          <ToolButton liquid="select" active={tool === 'select'} label="Select" keys="V" onClick={() => setTool('select')}>
            <MousePointer2 />
          </ToolButton>
        </LiquidGroup>
        <MiniSelect label="Grid" value={snap} options={SNAPS.map((s) => ({ value: s.value, label: s.label }))} onChange={setSnap} />
        <MiniSelect label="Note" value={lenChoice} options={LENGTHS} onChange={setLenChoice} />
        <Tooltip content="Quantize the selection (or every note) to the grid · Q">
          <button
            onClick={() => useDaw.getState().updateClip(clip.id, { notes: quantize(notes, sel.length ? sel : null, grid || 0.25) }, 'Quantize')}
            className="inline-flex h-5.5 items-center gap-1 rounded-md border border-line px-1.5 text-[10px] font-semibold text-fg-2 hover:border-line-strong hover:text-fg"
          >
            <AlignHorizontalJustifyStart className="size-3" /> Quantize
          </button>
        </Tooltip>
        <div className="flex items-center">
          <ToolButton label="Down a semitone (Shift: octave)" keys="↓" onClick={() => sel.length && useDaw.getState().updateClip(clip.id, { notes: moveNotes(notes, sel, 0, -1) }, `notes:${clip.id}`)}>
            <ArrowDown />
          </ToolButton>
          <ToolButton label="Up a semitone (Shift: octave)" keys="↑" onClick={() => sel.length && useDaw.getState().updateClip(clip.id, { notes: moveNotes(notes, sel, 0, 1) }, `notes:${clip.id}`)}>
            <ArrowUp />
          </ToolButton>
          <ToolButton label="Delete selected notes" keys="Del" onClick={() => remove(sel)}>
            <Trash2 />
          </ToolButton>
          <ToolButton active={showVel} label="Velocity lane" onClick={() => setShowVel((v) => !v)}>
            <BarChart3 />
          </ToolButton>
        </div>
        <div className="flex items-center">
          <ToolButton label="Zoom out" onClick={() => zoom(1 / 1.25)}>
            <Minus />
          </ToolButton>
          <ToolButton label="Zoom in" onClick={() => zoom(1.25)}>
            <Plus />
          </ToolButton>
        </div>
        {outside && (
          <button onClick={fitClip} className="inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md border border-[color-mix(in_oklab,var(--warning)_45%,transparent)] px-1.5 text-[10px] font-semibold text-warning">
            <Maximize2 className="size-3" /> Fit clip to notes
          </button>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-[11px] text-fg-3">
          <span className="size-2 rounded-full" style={{ background: clip.color ?? track.color }} />
          <span className="max-w-[160px] truncate font-medium text-fg-2">{clip.name ?? track.name}</span>
          <span className="tabular-nums">
            {notes.length} note{notes.length === 1 ? '' : 's'}
            {sel.length ? ` · ${sel.length} selected` : ''}
          </span>
        </div>
      </div>

      <div
        ref={scroller}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => {
          if (velRow.current) velRow.current.style.transform = `translateX(${-(e.currentTarget as HTMLDivElement).scrollLeft}px)`
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault()
            zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX)
          }
        }}
        className="relative min-h-0 flex-1 overflow-auto outline-none"
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="relative" style={{ width: KEY_W + width, height: RULER_H + height }}>
          {/* Ruler */}
          <div className="sticky top-0 z-20 flex h-5 border-b border-line bg-[var(--panel-strong)] backdrop-blur" style={{ width: KEY_W + width }}>
            <div className="sticky left-0 z-10 h-full shrink-0 border-r border-line bg-[var(--panel-strong)]" style={{ width: KEY_W }} />
            <div className="relative h-full" style={{ width }}>
              {Array.from({ length: Math.ceil(endBeats / barBeats) }, (_, b) => (
                <span key={b} className="absolute top-0.5 pl-1 font-mono text-[9.5px] text-fg-3" style={{ left: b * barBeats * ppb }}>
                  {Math.floor(b + (clip.start - clip.offset) / (barBeats * q)) + 1}
                </span>
              ))}
            </div>
          </div>
          {/* Keyboard */}
          <div className="sticky left-0 z-10 border-r border-line bg-[var(--panel-solid)]" style={{ width: KEY_W, height, marginTop: 0 }}>
            {Array.from({ length: 128 }, (_, r) => {
              const pitch = 127 - r
              const black = !drums && isBlack(pitch)
              const label = drums ? GM_DRUMS[pitch] : pitch % 12 === 0 ? noteName(pitch) : ''
              return (
                <button
                  key={pitch}
                  onPointerDown={() => audition(pitch)}
                  className={cn(
                    'absolute right-0 left-0 flex items-center justify-end border-b pr-1 text-[8.5px] font-semibold transition-colors',
                    black ? 'border-black/40 bg-[color-mix(in_oklab,var(--panel-solid),black_25%)] text-fg-3 hover:bg-[color-mix(in_oklab,var(--panel-solid),var(--accent)_18%)]' : 'border-black/30 bg-[color-mix(in_oklab,var(--fg)_74%,var(--panel-solid))] text-[var(--panel-solid)] hover:bg-[color-mix(in_oklab,var(--fg)_88%,var(--accent))]',
                    drums && (GM_DRUMS[pitch] ? 'bg-white/[0.06] text-fg-2 hover:bg-white/[0.12]' : 'bg-transparent text-transparent'),
                    drums && 'border-line justify-start pl-1.5 text-left'
                  )}
                  style={{ top: r * rowH, height: rowH }}
                  title={drums ? `${GM_DRUMS[pitch] ?? noteName(pitch)} (${pitch})` : noteName(pitch)}
                >
                  <span className="truncate">{label}</span>
                </button>
              )
            })}
          </div>
          {/* Grid + notes */}
          <div
            ref={content}
            className={cn('absolute', tool === 'draw' ? 'cursor-crosshair' : 'cursor-default', 'touch-none')}
            style={{ left: KEY_W, top: RULER_H, width, height }}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onDoubleClick={(e) => {
              const { beats, pitch } = at(e)
              const i = hitNote(beats, pitch)
              if (i >= 0) remove([i])
            }}
            onContextMenu={(e) => {
              const { beats, pitch } = at(e)
              const i = hitNote(beats, pitch)
              if (i >= 0) remove(sel.includes(i) ? sel : [i])
            }}
          >
            {/* Rows (black keys darker; drum rows every other) */}
            {Array.from({ length: 128 }, (_, r) => {
              const pitch = 127 - r
              const dark = drums ? !GM_DRUMS[pitch] : isBlack(pitch)
              return dark ? <div key={r} className="pointer-events-none absolute inset-x-0 bg-black/25" style={{ top: r * rowH, height: rowH }} /> : pitch % 12 === 0 && !drums ? <div key={r} className="pointer-events-none absolute inset-x-0 border-b border-white/[0.08]" style={{ top: r * rowH, height: rowH }} /> : null
            })}
            <div className="pointer-events-none absolute inset-0" style={bgGrid} />
            {/* Outside the clip */}
            <div className="pointer-events-none absolute inset-y-0 left-0 bg-black/35" style={{ width: offsetBeats * ppb }} />
            <div className="pointer-events-none absolute inset-y-0 right-0 bg-black/35" style={{ left: (offsetBeats + clipBeats) * ppb }} />
            <div className="pointer-events-none absolute inset-y-0 w-px bg-[color-mix(in_oklab,var(--accent)_60%,transparent)]" style={{ left: (offsetBeats + clipBeats) * ppb }} />
            {/* Notes */}
            {notes.map((n, i) => {
              const s = sel.includes(i)
              return (
                <div
                  key={i}
                  className="pointer-events-none absolute rounded-[4px]"
                  style={{
                    left: n.startBeats * ppb,
                    top: (127 - n.pitch) * rowH + 0.5,
                    width: Math.max(3, n.lengthBeats * ppb - 1),
                    height: rowH - 1,
                    // The clips' glass: a tint of the colour (stronger with velocity) and a lit edge; selected glows.
                    background: `color-mix(in oklab, ${color} ${Math.round(32 + n.velocity * 40)}%, rgb(14 12 22 / 0.6))`,
                    boxShadow: s
                      ? `inset 0 0 0 1px color-mix(in oklab, ${color} 85%, white), 0 0 12px -2px color-mix(in oklab, ${color} 80%, transparent)`
                      : `inset 0 0 0 1px color-mix(in oklab, ${color} 70%, transparent), inset 0 1px 0 color-mix(in oklab, ${color} 50%, white)`
                  }}
                >
                  {n.lengthBeats * ppb > 26 && rowH >= 12 && <span className="absolute top-1/2 left-1 -translate-y-1/2 text-[8.5px] leading-none font-semibold text-fg/85">{drums ? '' : noteName(n.pitch)}</span>}
                  <span className="absolute inset-y-[2px] right-[2px] w-[3px] rounded-full" style={{ background: `color-mix(in oklab, ${color} 60%, white)`, opacity: 0.55 }} />
                </div>
              )
            })}
            {marquee && (
              <div
                className="pointer-events-none absolute rounded-sm border border-[color-mix(in_oklab,var(--accent)_80%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)]"
                style={{
                  left: Math.min(marquee.b0, marquee.b1) * ppb,
                  top: (127 - Math.max(marquee.p0, marquee.p1)) * rowH,
                  width: Math.abs(marquee.b1 - marquee.b0) * ppb,
                  height: (Math.abs(marquee.p1 - marquee.p0) + 1) * rowH
                }}
              />
            )}
            <div ref={playhead} className="pointer-events-none absolute inset-y-0 left-0 w-[1.5px] bg-accent opacity-0 shadow-[0_0_10px_color-mix(in_oklab,var(--accent)_60%,transparent)]" />
            {!notes.length && (
              <div className="pointer-events-none absolute w-max rounded-xl border border-line bg-[var(--panel-strong)] px-3 py-2 text-[11.5px] text-fg-3 backdrop-blur" style={{ left: offsetBeats * ppb + 16, top: (127 - (drums ? 46 : 64)) * rowH }}>
                {tool === 'draw' ? 'Click to draw a note, drag to set its length.' : 'Switch to the pencil (B) to draw notes.'}
              </div>
            )}
          </div>
        </div>
      </div>

      {showVel && (
        <div className="relative flex h-[58px] shrink-0 border-t border-line">
          <div className="flex shrink-0 items-center justify-end border-r border-line bg-[var(--panel-solid)] pr-1.5 text-[9.5px] font-semibold tracking-wide text-fg-3 uppercase" style={{ width: KEY_W }}>
            Vel
          </div>
          <div className="relative min-w-0 flex-1 overflow-hidden">
            <div
              ref={velRow}
              className="absolute inset-y-0 left-0 cursor-ns-resize touch-none"
              style={{ width }}
              onPointerDown={(e) => {
                ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
                drag.current = { kind: 'velocity', base: notes }
                paintVel(e)
              }}
              onPointerMove={(e) => drag.current?.kind === 'velocity' && paintVel(e)}
              onPointerUp={onUp}
              onPointerCancel={onUp}
            >
              {notes.map((n, i) => (
                <div
                  key={i}
                  className="pointer-events-none absolute bottom-1 w-[5px] -translate-x-1/2 rounded-t-sm"
                  style={{ left: n.startBeats * ppb + 2, height: `calc(${n.velocity * 100}% - 8px)`, background: sel.includes(i) ? `color-mix(in oklab, ${color} 80%, white)` : `color-mix(in oklab, ${color} 55%, transparent)`, boxShadow: sel.includes(i) ? `0 0 8px color-mix(in oklab, ${color} 70%, transparent)` : undefined }}
                >
                  <span className="absolute -top-1 left-1/2 size-[7px] -translate-x-1/2 rounded-full bg-inherit" />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
