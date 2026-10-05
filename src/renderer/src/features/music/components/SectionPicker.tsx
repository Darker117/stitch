// Pick a part of a song on its waveform: a range (crop, remove, replace, sample) or a cut point (extend from here).
// Drag the handles or the selection, drag across empty waveform for a new one, click to move the playhead.
// Snaps to 0.1 s; a focused handle nudges with ←/→ (Shift = 1 s). "Play selection" plays just that part.
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import { motion } from 'motion/react'
import { Pause, Play, Repeat } from 'lucide-react'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { IconButton } from '@/components/ui/button'
import { fmtTime, parseTime, snap, useSongAudio, Waveform, type SongAudio } from './Waveform'

export interface Section {
  start: number
  end: number
}

type Drag = { kind: 'start' | 'end' | 'move' | 'new' | 'point'; x0: number; v0: Section; moved: boolean } | null

export function SectionPicker({
  assetId,
  duration,
  mode = 'range',
  value,
  onChange,
  audio: shared,
  height = 96,
  minLength = 0.5,
  maxLength,
  className,
  tail
}: {
  assetId: ID
  duration: number
  /** 'point': `value.start` is a cut point (Extend); everything after it is drawn as replaced. */
  mode?: 'range' | 'point'
  value: Section
  onChange: (v: Section) => void
  /** A player shared with the dialog (else the picker has its own). */
  audio?: SongAudio
  height?: number
  minLength?: number
  /** The longest the range may be (a video clip's longest take): dragging past it moves the other end along. */
  maxLength?: number
  className?: string
  /** Extra controls at the end of the readout row. */
  tail?: React.ReactNode
}): React.JSX.Element {
  const own = useSongAudio(shared ? undefined : assetId, duration)
  const audio = shared ?? own
  const box = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag>(null)
  const [loop, setLoop] = useState(false)
  const d = Math.max(0.1, duration || audio.duration)
  const clamp = (t: number): number => snap(Math.max(0, Math.min(d, t)))
  const at = (clientX: number): number => {
    const r = box.current?.getBoundingClientRect()
    if (!r) return 0
    return ((clientX - r.left) / r.width) * d
  }
  const set = (next: Section): void => {
    if (mode === 'point') return onChange({ start: clamp(next.start), end: d })
    let { start, end } = next
    start = clamp(start)
    end = clamp(end)
    if (end - start < minLength) {
      if (drag.current?.kind === 'start') start = Math.max(0, end - minLength)
      else end = Math.min(d, start + minLength)
    }
    if (maxLength && end - start > maxLength) {
      const g = drag.current
      // The handle being dragged leads; a new selection grows from where the drag began.
      const fromStart = g?.kind === 'start' || (g?.kind === 'new' && g.x0 <= start + 0.05)
      if (fromStart) end = start + maxLength
      else start = end - maxLength
    }
    onChange({ start: snap(start), end: snap(end) })
  }

  // Loop the selection while "loop" is on.
  useEffect(() => {
    if (!loop || !audio.playing || mode !== 'range') return
    if (audio.time >= value.end - 0.03) audio.play(value.start, value.end + 0.05)
  }, [loop, audio, value.start, value.end, mode])

  const down = (e: RPointerEvent, kind: NonNullable<Drag>['kind']): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    drag.current = { kind, x0: at(e.clientX), v0: value, moved: false }
    if (kind === 'point') set({ start: at(e.clientX), end: d })
  }
  const move = (e: RPointerEvent): void => {
    const g = drag.current
    if (!g) return
    const t = at(e.clientX)
    const dt = t - g.x0
    if (Math.abs(dt) > d * 0.004) g.moved = true
    if (!g.moved) return
    if (g.kind === 'start') set({ start: Math.min(t, g.v0.end - minLength), end: g.v0.end })
    else if (g.kind === 'end') set({ start: g.v0.start, end: Math.max(t, g.v0.start + minLength) })
    else if (g.kind === 'move') {
      const len = g.v0.end - g.v0.start
      const s = Math.max(0, Math.min(d - len, g.v0.start + dt))
      onChange({ start: snap(s), end: snap(s + len) })
    } else if (g.kind === 'new') set({ start: Math.min(g.x0, t), end: Math.max(g.x0, t) })
    else if (g.kind === 'point') set({ start: t, end: d })
  }
  const up = (e: RPointerEvent): void => {
    const g = drag.current
    drag.current = null
    // A click on empty waveform moves the playhead.
    if (g && !g.moved && g.kind === 'new') audio.seek(at(e.clientX))
  }
  const nudge = (e: KeyboardEvent, which: 'start' | 'end'): void => {
    const step = e.shiftKey ? 1 : 0.1
    const delta = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -step : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? step : 0
    if (!delta) return
    e.preventDefault()
    if (mode === 'point') return set({ start: value.start + delta, end: d })
    if (which === 'start') set({ start: Math.min(value.start + delta, value.end - minLength), end: value.end })
    else set({ start: value.start, end: Math.max(value.end + delta, value.start + minLength) })
  }

  const pct = (t: number): string => `${(Math.max(0, Math.min(d, t)) / d) * 100}%`
  const playSel = (): void => {
    if (audio.playing) return audio.pause()
    if (mode === 'point') audio.play(Math.max(0, value.start - 6), value.start)
    else audio.play(value.start, value.end)
  }
  const dim: [number, number][] = mode === 'point' ? [[value.start, d]] : [[0, value.start], [value.end, d]]

  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      <div className="milled relative rounded-xl px-2 py-2">
        <div ref={box} className="relative" onPointerDown={(e) => mode === 'point' ? down(e, 'point') : down(e, 'new')} onPointerMove={move} onPointerUp={up} onPointerCancel={() => (drag.current = null)}>
          <Waveform assetId={assetId} duration={d} time={audio.time} height={height} dim={dim} passive hoverTime />
          {mode === 'range' ? (
            <>
              <motion.div
                className="absolute inset-y-0 cursor-grab rounded-md border-y-2 border-[color-mix(in_oklab,var(--accent)_75%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] active:cursor-grabbing"
                style={{ left: pct(value.start), width: `calc(${pct(value.end)} - ${pct(value.start)})` }}
                onPointerDown={(e) => down(e, 'move')}
                layout={false}
              />
              <Handle label="Selection start" pos={pct(value.start)} value={value.start} max={d} onPointerDown={(e) => down(e, 'start')} onKeyDown={(e) => nudge(e, 'start')} side="start" />
              <Handle label="Selection end" pos={pct(value.end)} value={value.end} max={d} onPointerDown={(e) => down(e, 'end')} onKeyDown={(e) => nudge(e, 'end')} side="end" />
            </>
          ) : (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 right-0 overflow-hidden border-l border-dashed border-white/25 bg-[repeating-linear-gradient(135deg,transparent_0_6px,rgb(255_255_255/0.035)_6px_12px)]"
                style={{ left: pct(value.start) }}
              >
                {d - value.start > d * 0.18 && <span className="absolute top-1.5 left-2 text-[10.5px] font-medium whitespace-nowrap text-fg-3 max-md:hidden">New music from here</span>}
              </div>
              <Handle label="Extend from" pos={pct(value.start)} value={value.start} max={d} onPointerDown={(e) => down(e, 'point')} onKeyDown={(e) => nudge(e, 'start')} side="point" />
            </>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <IconButton label={mode === 'point' ? 'Play up to the cut' : 'Play selection'} size="sm" variant="secondary" onClick={playSel}>
          {audio.playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />}
        </IconButton>
        {mode === 'range' && (
          <IconButton label={loop ? 'Loop on' : 'Loop selection'} size="sm" variant={loop ? 'secondary' : 'ghost'} active={loop} onClick={() => setLoop((l) => !l)}>
            <Repeat className={cn('size-3.5', loop && 'text-accent')} />
          </IconButton>
        )}
        <TimeInput label={mode === 'point' ? 'From' : 'Start'} value={value.start} onCommit={(t) => set({ start: t, end: mode === 'point' ? d : Math.max(value.end, t + minLength) })} />
        {mode === 'range' && (
          <>
            <TimeInput label="End" value={value.end} onCommit={(t) => set({ start: Math.min(value.start, t - minLength), end: t })} />
            <span className="text-[11.5px] text-fg-3 tabular-nums">
              {fmtTime(value.end - value.start, true)} <span className="max-md:hidden">selected</span>
            </span>
          </>
        )}
        {mode === 'point' && <span className="text-[11.5px] text-fg-3 tabular-nums">keeps {fmtTime(value.start, true)} of {fmtTime(d)}</span>}
        <span className="ml-auto text-[11px] text-fg-3 tabular-nums">
          {fmtTime(audio.time, true)} / {fmtTime(d)}
        </span>
        {tail}
      </div>
    </div>
  )
}

function Handle({
  label,
  pos,
  value,
  max,
  side,
  onPointerDown,
  onKeyDown
}: {
  label: string
  pos: string
  value: number
  max: number
  side: 'start' | 'end' | 'point'
  onPointerDown: (e: RPointerEvent) => void
  onKeyDown: (e: KeyboardEvent) => void
}): React.JSX.Element {
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={fmtTime(value, true)}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      className="group absolute inset-y-[-6px] z-10 w-4 -translate-x-1/2 cursor-ew-resize outline-none"
      style={{ left: pos }}
    >
      <div className={cn('absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 rounded-full bg-grad shadow-[0_0_10px_color-mix(in_oklab,var(--accent)_70%,transparent)]', side === 'point' && 'w-[3px]')} />
      <motion.div
        whileHover={{ scale: 1.15 }}
        transition={spring}
        className="absolute top-1/2 left-1/2 grid h-6 w-3.5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white shadow-[0_2px_10px_rgb(0_0_0/0.45)] ring-0 ring-[color-mix(in_oklab,var(--accent)_35%,transparent)] transition-[box-shadow] group-focus-visible:ring-4"
      >
        <span className="h-2.5 w-[3px] rounded-full bg-[repeating-linear-gradient(to_bottom,rgb(0_0_0/0.45)_0_1px,transparent_1px_3px)]" />
      </motion.div>
    </div>
  )
}

function TimeInput({ label, value, onCommit }: { label: string; value: number; onCommit: (t: number) => void }): React.JSX.Element {
  const [text, setText] = useState(fmtTime(value, true))
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!editing) setText(fmtTime(value, true))
  }, [value, editing])
  const commit = (): void => {
    setEditing(false)
    const t = parseTime(text)
    if (Number.isFinite(t)) onCommit(t)
    else setText(fmtTime(value, true))
  }
  return (
    <label className="milled-field flex h-7.5 items-center gap-1.5 rounded-lg pr-1 pl-2 text-[11px] text-fg-3">
      {label}
      <input
        value={text}
        onFocus={() => setEditing(true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') {
            setText(fmtTime(value, true))
            ;(e.target as HTMLInputElement).blur()
          }
        }}
        className="w-[52px] bg-transparent font-mono text-[11.5px] text-fg tabular-nums outline-none"
      />
    </label>
  )
}
