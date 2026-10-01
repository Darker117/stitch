// A clip on the timeline: its waveform (or MIDI notes) drawn only for the part on screen, the name, fade
// handles, trim edges and a menu. Dragging moves the selection across time and tracks (Alt copies,
// Shift ignores the grid); edges trim; the top corners draw fades. Every drag is one undo step.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import type { DawClip, DawTrack } from '@shared/music'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { dawEngine, knownDuration } from './engine'
import { useDaw } from './store'
import { useStudioSettings } from './settings'
import { useDawUi } from './ui'
import { clipRate, gridStep, quarterSec, snapTime, trimEnd, trimStart } from './model'
import { copySelection, duplicateSelection, reverseClips, splitAtPlayhead, toggleClipMute } from './actions'

// ─── Visible window ──────────────────────────────────────────────────────────

const CHUNK = 512

/** The lane-space pixel range worth drawing (the viewport plus a margin, in 512 px steps). */
export function useDrawWindow(): [number, number] {
  const a = useDawUi((s) => Math.floor(s.scrollLeft / CHUNK))
  const w = useDawUi((s) => Math.ceil(s.viewW / CHUNK))
  return [(a - 1) * CHUNK, (a + w + 2) * CHUNK]
}

// ─── Waveform / notes ────────────────────────────────────────────────────────

interface PeakSet {
  data: Float32Array
  perSec: number
}

function usePeaks(assetId: ID | undefined, fine: boolean): PeakSet | null {
  const [set, setSet] = useState<PeakSet | null>(null)
  useEffect(() => {
    if (!assetId) return
    let live = true
    const perSec = fine ? 800 : 200
    const eng = dawEngine()
    void eng
      .buffer(assetId)
      .then((buf) => {
        const n = Math.max(1, Math.ceil(buf.duration * perSec))
        return eng.peaks(assetId, n).then((data) => ({ data, perSec: data.length / buf.duration }))
      })
      .then((s) => live && setSet(s))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [assetId, fine])
  return set
}

export function WaveCanvas({ clip, zoom, height, top = 0, bpm, ink = 'rgba(0,0,0,0.5)' }: { clip: DawClip; zoom: number; height: number; top?: number; bpm: number; ink?: string }): React.JSX.Element | null {
  const [w0, w1] = useDrawWindow()
  const left = clip.start * zoom
  const right = left + clip.duration * zoom
  const a = Math.max(left, w0)
  const b = Math.min(right, w1)
  const ref = useRef<HTMLCanvasElement>(null)
  const rate = clip.notes ? 1 : clipRate(clip, bpm)
  const peaks = usePeaks(clip.notes ? undefined : clip.assetId, zoom * rate > 200)
  const w = Math.max(0, Math.round(b - a))

  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv || w <= 0) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    cv.width = Math.max(1, Math.round(w * dpr))
    cv.height = Math.max(1, Math.round(height * dpr))
    const g = cv.getContext('2d')!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, height)
    g.fillStyle = ink
    if (clip.notes) {
      const notes = clip.notes
      if (!notes.length) return
      const q = quarterSec({ bpm })
      let lo = 127
      let hi = 0
      for (const n of notes) {
        lo = Math.min(lo, n.pitch)
        hi = Math.max(hi, n.pitch)
      }
      lo -= 2
      hi += 2
      const rows = Math.max(12, hi - lo + 1)
      const rowH = Math.max(1.5, Math.min(6, (height - 4) / rows))
      const span = rows * rowH
      const y0 = (height - span) / 2
      const base = clip.start - clip.offset
      for (const n of notes) {
        const t0 = base + n.startBeats * q
        const t1 = t0 + n.lengthBeats * q
        const s = Math.max(t0, clip.start) * zoom
        const e = Math.min(t1, clip.start + clip.duration) * zoom
        if (e <= s || e < a || s > b) continue
        const y = y0 + (hi - n.pitch) * rowH
        g.globalAlpha = 0.55 + 0.45 * n.velocity
        g.beginPath()
        g.roundRect(s - a, y, Math.max(1.5, e - s - 1), Math.max(1.5, rowH - 0.8), Math.min(2, rowH / 2))
        g.fill()
      }
      g.globalAlpha = 1
      return
    }
    if (!peaks) return
    const { data, perSec } = peaks
    const mid = height / 2
    const amp = (height / 2 - 1) * Math.min(1.8, clip.gain ?? 1)
    const fi = clip.fadeIn ?? 0
    const fo = clip.fadeOut ?? 0
    const fwd = (u: number): number => (clip.reverse ? clip.offset + (clip.duration - u) * rate : clip.offset + u * rate)
    for (let x = 0; x < w; x++) {
      const u0 = (a + x) / zoom - clip.start
      const u1 = (a + x + 1) / zoom - clip.start
      const s0 = fwd(u0)
      const s1 = fwd(u1)
      let i0 = Math.floor(Math.min(s0, s1) * perSec)
      const i1 = Math.max(i0 + 1, Math.ceil(Math.max(s0, s1) * perSec))
      if (i0 >= data.length || i1 <= 0) continue
      i0 = Math.max(0, i0)
      let m = 0
      for (let i = i0; i < i1 && i < data.length; i++) if (data[i] > m) m = data[i]
      const um = (u0 + u1) / 2
      const env = (fi > 0 ? Math.min(1, um / fi) : 1) * (fo > 0 ? Math.min(1, Math.max(0, (clip.duration - um) / fo)) : 1)
      const h = Math.max(0.5, m * amp * env)
      g.fillRect(x, mid - h, 1, h * 2)
    }
  }, [peaks, a, b, w, zoom, height, bpm, ink, rate, clip.start, clip.duration, clip.offset, clip.reverse, clip.gain, clip.fadeIn, clip.fadeOut, clip.notes])

  if (w <= 0) return null
  return <canvas ref={ref} className="pointer-events-none absolute" style={{ left: a - left, top, width: w, height }} />
}

// ─── Gestures ────────────────────────────────────────────────────────────────

type Mode = 'move' | 'trim-start' | 'trim-end' | 'fade-in' | 'fade-out'

function laneUnder(x: number, y: number): ID | undefined {
  const el = document.elementFromPoint(x, y)?.closest('[data-lane]') as HTMLElement | null
  return el?.dataset.lane
}

export function startClipDrag(e: React.PointerEvent, clip: DawClip, trackId: ID, mode: Mode): void {
  if (e.button !== 0) return
  e.stopPropagation()
  const s = useDaw.getState()
  const p = s.project
  if (!p) return
  const zoom = p.view?.zoom ?? 40
  const step = gridStep(p, useStudioSettings.getState().snap, zoom)
  let ids = s.selection.clipIds
  const multi = e.shiftKey || e.ctrlKey || e.metaKey
  const wasSelected = ids.includes(clip.id)
  if (mode === 'move' && multi) {
    ids = wasSelected ? ids.filter((x) => x !== clip.id) : [...ids, clip.id]
    s.select({ clipIds: ids, trackId })
    if (wasSelected) return
  } else if (!wasSelected) {
    ids = [clip.id]
    s.select({ clipIds: ids, trackId, range: undefined })
  } else s.select({ trackId })
  const base = p
  const baseIndex = p.tracks.findIndex((t) => t.id === trackId)
  const copy = mode === 'move' && e.altKey
  const copyIds = new Map(ids.map((id) => [id, Math.random().toString(36).slice(2, 12)]))
  const x0 = e.clientX
  const y0 = e.clientY
  let moved = false
  let hover = baseIndex
  const srcDur = knownDuration(clip.assetId)

  const move = (ev: PointerEvent): void => {
    const dx = ev.clientX - x0
    if (!moved && Math.abs(dx) < 3 && Math.abs(ev.clientY - y0) < 3) return
    if (!moved) {
      moved = true
      useDaw.getState().beginGesture()
      document.body.style.cursor = mode === 'move' ? 'grabbing' : 'ew-resize'
    }
    const snap = (t: number): number => (ev.shiftKey ? Math.max(0, t) : snapTime(t, step))
    const dt = dx / zoom
    const st = useDaw.getState()
    if (mode === 'move') {
      const lane = laneUnder(ev.clientX, ev.clientY)
      const li = lane ? base.tracks.findIndex((t) => t.id === lane) : -1
      if (li >= 0) hover = li
      const delta = hover - baseIndex
      const shift = snap(clip.start + dt) - clip.start
      st.update((d) => {
        d.tracks = structuredClone(base.tracks)
        const moving: { ti: number; c: DawClip }[] = []
        for (const id of ids) {
          const ti = d.tracks.findIndex((t) => t.clips.some((c) => c.id === id))
          if (ti < 0) continue
          const c = d.tracks[ti].clips.find((x) => x.id === id)!
          if (!copy) d.tracks[ti].clips = d.tracks[ti].clips.filter((x) => x.id !== id)
          moving.push({ ti, c })
        }
        for (const { ti, c } of moving) {
          let to = Math.max(0, Math.min(d.tracks.length - 1, ti + delta))
          if (d.tracks[to].kind !== d.tracks[ti].kind) to = ti
          d.tracks[to].clips.push({ ...c, id: copy ? copyIds.get(c.id)! : c.id, start: Math.max(0, c.start + shift) })
        }
      })
      return
    }
    st.update((d) => {
      d.tracks = structuredClone(base.tracks)
      for (const t of d.tracks) {
        const i = t.clips.findIndex((c) => c.id === clip.id)
        if (i < 0) continue
        const c = t.clips[i]
        if (mode === 'trim-start') t.clips[i] = trimStart(c, snap(c.start + dt), d.bpm, srcDur)
        else if (mode === 'trim-end') t.clips[i] = trimEnd(c, snap(c.start + c.duration + dt), d.bpm, srcDur)
        else if (mode === 'fade-in') t.clips[i] = { ...c, fadeIn: Math.max(0, Math.min(c.duration - (c.fadeOut ?? 0), (c.fadeIn ?? 0) + dt)) }
        else t.clips[i] = { ...c, fadeOut: Math.max(0, Math.min(c.duration - (c.fadeIn ?? 0), (c.fadeOut ?? 0) - dt)) }
      }
    })
  }
  const up = (): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    document.body.style.cursor = ''
    const st = useDaw.getState()
    if (moved) {
      st.endGesture()
      if (copy) st.select({ clipIds: ids.map((id) => copyIds.get(id)!) })
    } else if (mode === 'move' && !multi && wasSelected && ids.length > 1) st.select({ clipIds: [clip.id] })
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
}

// ─── Clip ────────────────────────────────────────────────────────────────────

/** A track colour (hex) mixed towards white by `t` — the bright ink of a clip's waveform / notes (canvas colours). */
export function lighten(hex: string, t: number): string {
  const m = /^#?([\da-f]{6})$/i.exec(hex)
  if (!m) return 'rgba(255,255,255,0.8)'
  const n = parseInt(m[1], 16)
  const ch = (shift: number): number => Math.round(((n >> shift) & 255) + (255 - ((n >> shift) & 255)) * t)
  return `rgb(${ch(16)}, ${ch(8)}, ${ch(0)})`
}

/**
 * A clip in the app's glass: a tint of the track's colour over the dark lane, a lit edge in that colour (brighter
 * along the top), the waveform / notes drawn bright in it — as the app's own timeline art draws clips. Selected =
 * the edge lit near white with a soft glow in the colour.
 */
export function clipLook(color: string, selected: boolean): React.CSSProperties {
  const edge = `color-mix(in oklab, ${color} ${selected ? 92 : 58}%, ${selected ? 'white' : 'transparent'})`
  return {
    background: `linear-gradient(180deg, color-mix(in oklab, ${color} 34%, rgb(14 12 22 / 0.72)), color-mix(in oklab, ${color} 20%, rgb(14 12 22 / 0.66)))`,
    boxShadow: [`inset 0 0 0 1px ${edge}`, `inset 0 1px 0 color-mix(in oklab, ${color} 55%, white)`, selected ? `0 0 0 1px ${edge}, 0 0 18px -3px color-mix(in oklab, ${color} 75%, transparent), 0 6px 16px -8px rgb(0 0 0 / 0.7)` : '0 4px 12px -8px rgb(0 0 0 / 0.6)'].join(', ')
  }
}

export const ClipView = memo(function ClipView({ clip, track, zoom, height, selected, bpm }: { clip: DawClip; track: DawTrack; zoom: number; height: number; selected: boolean; bpm: number }): React.JSX.Element {
  const left = clip.start * zoom
  const width = Math.max(3, clip.duration * zoom)
  const color = clip.color ?? track.color
  const h = height - 6
  const fi = (clip.fadeIn ?? 0) * zoom
  const fo = (clip.fadeOut ?? 0) * zoom
  const narrow = width < 36
  return (
    <div
      data-clip={clip.id}
      data-learn="clip"
      className={cn('group/clip absolute top-[3px] cursor-grab overflow-hidden rounded-[8px] transition-[box-shadow,filter,opacity] duration-150 active:cursor-grabbing', clip.muted && 'opacity-45 saturate-0')}
      style={{ left, width, height: h, ...clipLook(color, selected) }}
      onPointerDown={(e) => startClipDrag(e, clip, track.id, 'move')}
      onDoubleClick={(e) => {
        e.stopPropagation()
        useDaw.getState().select({ clipIds: [clip.id], trackId: track.id })
        useDaw.getState().setPanel('editor')
      }}
    >
      <WaveCanvas clip={clip} zoom={zoom} height={Math.max(8, h - 18)} top={16} bpm={bpm} ink={lighten(color, selected ? 0.55 : 0.35)} />
      {/* Fades */}
      {fi > 1 && (
        <svg className="pointer-events-none absolute top-0 left-0" width={fi} height={h} preserveAspectRatio="none" viewBox={`0 0 ${fi} ${h}`}>
          <path d={`M0 0 L${fi} 0 L0 ${h} Z`} fill="rgb(10 8 16 / 0.45)" />
          <line x1="0" y1={h} x2={fi} y2="0" stroke={lighten(color, 0.5)} strokeOpacity="0.8" strokeWidth="1" />
        </svg>
      )}
      {fo > 1 && (
        <svg className="pointer-events-none absolute top-0 right-0" width={fo} height={h} preserveAspectRatio="none" viewBox={`0 0 ${fo} ${h}`}>
          <path d={`M0 0 L${fo} 0 L${fo} ${h} Z`} fill="rgb(10 8 16 / 0.45)" />
          <line x1="0" y1="0" x2={fo} y2={h} stroke={lighten(color, 0.5)} strokeOpacity="0.8" strokeWidth="1" />
        </svg>
      )}
      {!narrow && (
        <ClipLabel left={left} width={width}>
          <span className="truncate">{clip.name || (clip.notes ? 'MIDI' : 'Audio')}</span>
          {clip.reverse && <span className="shrink-0 rounded bg-black/25 px-1 text-[9px]">REV</span>}
          {clip.warp?.on && <span className="shrink-0 rounded bg-black/25 px-1 text-[9px]">WARP</span>}
        </ClipLabel>
      )}
      {/* Trim edges */}
      <div data-edge="start" className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-white/25" onPointerDown={(e) => startClipDrag(e, clip, track.id, 'trim-start')} />
      <div data-edge="end" className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize hover:bg-white/25" onPointerDown={(e) => startClipDrag(e, clip, track.id, 'trim-end')} />
      {/* Fade handles */}
      {!narrow && (
        <>
          <div
            title="Fade in"
            className={cn('absolute top-0.5 size-2.5 -translate-x-1/2 cursor-ew-resize rounded-full border border-black/40 bg-white shadow transition-opacity', selected ? 'opacity-100' : 'opacity-0 group-hover/clip:opacity-100')}
            style={{ left: Math.max(6, fi) }}
            onPointerDown={(e) => startClipDrag(e, clip, track.id, 'fade-in')}
          />
          <div
            title="Fade out"
            className={cn('absolute top-0.5 size-2.5 translate-x-1/2 cursor-ew-resize rounded-full border border-black/40 bg-white shadow transition-opacity', selected ? 'opacity-100' : 'opacity-0 group-hover/clip:opacity-100')}
            style={{ right: Math.max(6, fo) }}
            onPointerDown={(e) => startClipDrag(e, clip, track.id, 'fade-out')}
          />
        </>
      )}
      {width > 70 && <ClipMenu clip={clip} trackId={track.id} selected={selected} />}
    </div>
  )
})

/** The clip's name, kept in view while the clip's start is scrolled off to the left. */
function ClipLabel({ left, width, children }: { left: number; width: number; children: React.ReactNode }): React.JSX.Element {
  const shift = useDawUi((s) => (left < s.scrollLeft && left + width > s.scrollLeft + 80 ? Math.round(Math.min(s.scrollLeft - left, width - 120)) : 0))
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 flex h-[17px] items-center gap-1 px-2 text-[10.5px] leading-none font-semibold text-fg [text-shadow:0_1px_2px_rgb(0_0_0/0.5)]" style={{ transform: shift > 0 ? `translateX(${shift}px)` : undefined }}>
      {children}
    </div>
  )
}

function ClipMenu({ clip, trackId, selected }: { clip: DawClip; trackId: ID; selected: boolean }): React.JSX.Element {
  const ids = (): ID[] => {
    const sel = useDaw.getState().selection.clipIds
    return sel.includes(clip.id) ? sel : [clip.id]
  }
  const focus = (): void => {
    if (!useDaw.getState().selection.clipIds.includes(clip.id)) useDaw.getState().select({ clipIds: [clip.id], trackId })
  }
  return (
    <Menu
      align="end"
      trigger={
        <button
          aria-label="Clip menu"
          onPointerDown={(e) => {
            e.stopPropagation()
            focus()
          }}
          className={cn('absolute top-0.5 right-3 grid size-4 place-items-center rounded bg-black/30 text-white/90 transition-opacity hover:bg-black/50', selected ? 'opacity-100' : 'opacity-0 group-hover/clip:opacity-100')}
        >
          <MoreHorizontal className="size-3" />
        </button>
      }
    >
      <MenuItem onSelect={() => useDaw.getState().setPanel('editor')}>Open in clip editor</MenuItem>
      <MenuItem hint="S" onSelect={splitAtPlayhead}>
        Split at playhead
      </MenuItem>
      <MenuItem hint="Ctrl D" onSelect={duplicateSelection}>
        Duplicate
      </MenuItem>
      <MenuItem hint="Ctrl C" onSelect={() => copySelection()}>
        Copy
      </MenuItem>
      <MenuItem hint="Ctrl X" onSelect={() => copySelection(true)}>
        Cut
      </MenuItem>
      {clip.assetId && <MenuItem onSelect={() => reverseClips(ids())}>{clip.reverse ? 'Play forwards' : 'Reverse'}</MenuItem>}
      <MenuItem onSelect={() => toggleClipMute(ids())}>{clip.muted ? 'Unmute clip' : 'Mute clip'}</MenuItem>
      <MenuItem onSelect={() => useDaw.getState().updateClip(clip.id, { fadeIn: 0, fadeOut: 0 })} disabled={!clip.fadeIn && !clip.fadeOut}>
        Remove fades
      </MenuItem>
      <MenuSeparator />
      <MenuItem danger hint="Del" onSelect={() => useDaw.getState().removeClips(ids())}>
        Delete
      </MenuItem>
    </Menu>
  )
}
