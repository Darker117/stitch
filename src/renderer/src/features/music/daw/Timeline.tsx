// The arrangement: bar ruler (click = playhead, drag = range / loop, loop band), track rows (sticky headers
// + lanes with clips), automation and take lanes, "+ Add new track", the Main bus row and the time ruler
// pinned to the bottom, the playhead (drawn every frame from the engine clock), zoom (Ctrl+wheel,
// buttons, fit) and drops from the library or the OS.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import type { DawProject, DawTrack } from '@shared/music'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useDaw } from './store'
import { engine } from './engine'
import { useStudioSettings } from './settings'
import { COMPACT_HEADER_W, HEADER_W, MASTER_H, RULER_H, setUi, TIME_H, timelineCtl, TRACK_H, useDawUi, ZOOM_MAX, ZOOM_MIN } from './ui'
import { ASSET_DRAG, barSec, beatSec, formatRuler, gridStep, projectEnd, snapTime, SONG_DRAG, STEM_DRAG, STEMS_DRAG, colorFor } from './model'
import { ClipView } from './clip'
import { AddTrackButton, MasterHeader, TrackHeader } from './tracks'
import { AutomationHeader, AutomationLane, TakeHeaders, TakeLanes, targetInfo } from './lanes'
import { importFiles, placeAsset, placeSong, placeStems, setLoopRange } from './actions'
import { Tip } from './controls'

const solid = 'bg-[color-mix(in_oklab,var(--panel-solid),white_1.5%)]'

// ─── Grid ────────────────────────────────────────────────────────────────────

function gridBg(p: DawProject, zoom: number): CSSProperties {
  const barPx = barSec(p) * zoom
  let major = barPx
  while (major < 12) major *= 2
  const layers = ['linear-gradient(to right, rgb(255 255 255 / 0.07) 1px, transparent 1px)']
  const sizes = [`${major}px 100%`]
  const beatPx = beatSec(p) * zoom
  if (major === barPx && beatPx >= 14) {
    layers.push('linear-gradient(to right, rgb(255 255 255 / 0.028) 1px, transparent 1px)')
    sizes.push(`${beatPx}px 100%`)
  }
  return { backgroundImage: layers.join(','), backgroundSize: sizes.join(',') }
}

// ─── Rulers ──────────────────────────────────────────────────────────────────

function useLaneWindow(width: number): [number, number] {
  const s = useDawUi((u) => Math.floor(u.scrollLeft / 256))
  const w = useDawUi((u) => Math.ceil(u.viewW / 256))
  return [Math.max(0, (s - 1) * 256), Math.min(width, (s + w + 2) * 256)]
}

function BarTicks({ p, zoom, width }: { p: DawProject; zoom: number; width: number }): React.JSX.Element {
  const [a, b] = useLaneWindow(width)
  const barPx = barSec(p) * zoom
  let every = 1
  while (barPx * every < 44) every *= 2
  const first = Math.floor(a / barPx)
  const last = Math.ceil(b / barPx)
  const ticks: React.JSX.Element[] = []
  const tickEvery = barPx >= 7 ? 1 : every
  for (let i = first - (first % tickEvery); i <= last; i += tickEvery) {
    const x = i * barPx - a
    const label = i % every === 0
    ticks.push(<line key={`t${i}`} x1={x + 0.5} x2={x + 0.5} y1={label ? 4 : RULER_H - 8} y2={RULER_H} stroke="white" strokeOpacity={label ? 0.28 : 0.14} />)
    if (label)
      ticks.push(
        <text key={`l${i}`} x={x + 4} y={13} className="fill-fg-3 font-mono" fontSize="10">
          {i + 1}
        </text>
      )
  }
  return (
    <svg className="pointer-events-none absolute top-0" style={{ left: a }} width={Math.max(0, b - a)} height={RULER_H}>
      {ticks}
    </svg>
  )
}

function TimeTicks({ zoom, width }: { zoom: number; width: number }): React.JSX.Element {
  const [a, b] = useLaneWindow(width)
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = steps.find((s) => s * zoom >= 72) ?? 600
  const minor = step / (step >= 10 ? 5 : step >= 5 ? 5 : 2)
  const out: React.JSX.Element[] = []
  for (let t = Math.floor(a / zoom / minor) * minor; t * zoom <= b; t += minor) {
    const x = t * zoom - a
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6
    if (major)
      out.push(
        <text key={`l${t}`} x={x} y={15} textAnchor={t === 0 ? 'start' : 'middle'} className="fill-fg-3 font-mono" fontSize="10">
          {formatRuler(t)}
        </text>
      )
    else out.push(<line key={`m${t}`} x1={x + 0.5} x2={x + 0.5} y1={9} y2={13} stroke="white" strokeOpacity="0.2" />)
  }
  return (
    <svg className="pointer-events-none absolute top-0" style={{ left: a }} width={Math.max(0, b - a)} height={TIME_H}>
      {out}
    </svg>
  )
}

function BarRuler({ p, zoom, width }: { p: DawProject; zoom: number; width: number }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const loop = p.loop
  const range = useDaw((s) => s.selection.range)

  const timeAt = (clientX: number, noSnap: boolean): number => {
    const r = ref.current!.getBoundingClientRect()
    const t = Math.max(0, (clientX - r.left) / zoom)
    return noSnap ? t : snapTime(t, gridStep(p, useStudioSettings.getState().snap, zoom))
  }

  const onDown = (e: React.PointerEvent): void => {
    if (e.button !== 0) return
    const t0 = timeAt(e.clientX, e.shiftKey)
    const x0 = e.clientX
    let dragging = false
    const move = (ev: PointerEvent): void => {
      if (!dragging && Math.abs(ev.clientX - x0) < 4) return
      dragging = true
      const t = timeAt(ev.clientX, ev.shiftKey)
      useDaw.getState().select({ range: { start: Math.min(t0, t), end: Math.max(t0, t) } })
    }
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const s = useDaw.getState()
      if (dragging) {
        const r = s.selection.range
        if (r && r.end - r.start > 0.01) setLoopRange(r.start, r.end)
      } else s.seek(timeAt(ev.clientX, ev.shiftKey))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  /** Drag the loop band's edges or body. */
  const loopDrag = (e: React.PointerEvent, part: 'start' | 'end' | 'body'): void => {
    if (e.button !== 0 || !loop) return
    e.stopPropagation()
    const x0 = e.clientX
    const base = { ...loop }
    const s = useDaw.getState()
    s.beginGesture()
    const step = gridStep(p, useStudioSettings.getState().snap, zoom)
    const move = (ev: PointerEvent): void => {
      const dt = (ev.clientX - x0) / zoom
      const sn = (t: number): number => (ev.shiftKey ? Math.max(0, t) : snapTime(t, step))
      let start = base.start
      let end = base.end
      if (part === 'start') start = Math.min(sn(base.start + dt), end - 0.05)
      else if (part === 'end') end = Math.max(sn(base.end + dt), start + 0.05)
      else {
        start = sn(base.start + dt)
        end = start + (base.end - base.start)
      }
      useDaw.getState().update((d) => void (d.loop = { ...base, start, end }))
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      useDaw.getState().endGesture()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <div ref={ref} data-learn="ruler" className="relative h-full cursor-pointer" style={{ width }} onPointerDown={onDown}>
      {range && range.end > range.start && <div className="pointer-events-none absolute inset-y-0 bg-white/[0.06]" style={{ left: range.start * zoom, width: (range.end - range.start) * zoom }} />}
      {loop && loop.end > loop.start && (
        <div
          className={cn('absolute top-0 h-[9px] cursor-grab rounded-b-[4px] transition-colors', loop.on ? 'bg-[color-mix(in_oklab,var(--accent)_75%,transparent)]' : 'bg-white/[0.16]')}
          style={{ left: loop.start * zoom, width: Math.max(4, (loop.end - loop.start) * zoom) }}
          onPointerDown={(e) => loopDrag(e, 'body')}
          title={loop.on ? 'Loop on (L)' : 'Loop off (L)'}
        >
          <div className="absolute inset-y-0 -left-1 w-2 cursor-ew-resize" onPointerDown={(e) => loopDrag(e, 'start')} />
          <div className="absolute inset-y-0 -right-1 w-2 cursor-ew-resize" onPointerDown={(e) => loopDrag(e, 'end')} />
        </div>
      )}
      <BarTicks p={p} zoom={zoom} width={width} />
    </div>
  )
}

// ─── Playhead ────────────────────────────────────────────────────────────────

function Playhead({ hw, zoom, scrollRef }: { hw: number; zoom: number; scrollRef: React.RefObject<HTMLDivElement | null> }): React.JSX.Element {
  const line = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLDivElement>(null)
  const drag = useRef(false)
  useEffect(() => {
    let raf = 0
    let last = -1
    const frame = (): void => {
      const playing = engine.isPlaying()
      const t = playing && !drag.current ? engine.position() : useDaw.getState().transport.time
      const x = t * zoom
      if (x !== last) {
        last = x
        if (line.current) line.current.style.transform = `translateX(${hw + x}px)`
        if (head.current) head.current.style.transform = `translateX(${hw + x}px)`
        const el = scrollRef.current
        if (el && playing && useDaw.getState().transport.follow) {
          const view = el.clientWidth - hw
          if (x > el.scrollLeft + view - 24 || x < el.scrollLeft) el.scrollLeft = Math.max(0, x - 48)
        }
      }
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [hw, zoom, scrollRef])

  const onDown = (e: React.PointerEvent): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    const el = scrollRef.current!
    const s = useDaw.getState()
    const wasPlaying = s.transport.playing
    if (wasPlaying) s.pause()
    drag.current = true
    const at = (clientX: number): number => Math.max(0, (clientX - el.getBoundingClientRect().left + el.scrollLeft - hw) / zoom)
    const move = (ev: PointerEvent): void => useDaw.setState((st) => ({ transport: { ...st.transport, time: at(ev.clientX) } }))
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      drag.current = false
      const t = at(ev.clientX)
      if (wasPlaying) useDaw.getState().play(t)
      else useDaw.getState().seek(t)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <>
      <div ref={line} data-learn="playhead" className="pointer-events-none absolute top-0 bottom-0 left-0 z-[15] w-[1.5px] bg-accent shadow-[0_0_10px_color-mix(in_oklab,var(--accent)_60%,transparent)]" />
      <div ref={head} className="absolute top-0 left-0 z-[45] h-0 w-0">
        <div onPointerDown={onDown} className="absolute top-[7px] -left-[6px] h-[13px] w-[12px] cursor-ew-resize" title="Playhead">
          <svg width="12" height="13" viewBox="0 0 12 13" className="drop-shadow-[0_1px_6px_color-mix(in_oklab,var(--accent)_70%,transparent)]">
            <path d="M1 1.5 Q1 0.5 2 0.5 H10 Q11 0.5 11 1.5 V6 L6 12 L1 6 Z" fill="var(--accent)" />
          </svg>
        </div>
      </div>
    </>
  )
}

// ─── Rows ────────────────────────────────────────────────────────────────────

const TrackLane = memo(function TrackLane({ track, height, width, zoom, bpm, selected, grid, dropHere }: { track: DawTrack; height: number; width: number; zoom: number; bpm: number; selected: string; grid: CSSProperties; dropHere: boolean }): React.JSX.Element {
  const sel = useMemo(() => new Set(selected ? selected.split(',') : []), [selected])
  const rec = useDaw((s) => (s.rec?.trackId === track.id ? s.rec : null))
  const now = useDaw((s) => (s.rec?.trackId === track.id ? s.transport.time : 0))
  return (
    <div
      data-lane={track.id}
      className={cn('relative shrink-0 border-b border-line bg-black/[0.12] transition-[box-shadow]', dropHere && 'shadow-[inset_0_0_0_1.5px_color-mix(in_oklab,var(--accent)_70%,transparent)]')}
      style={{ width, height, ...grid }}
      onPointerDown={(e) => laneDown(e, track.id, zoom)}
    >
      {track.clips.map((c) => (
        <ClipView key={c.id} clip={c} track={track} zoom={zoom} height={height} selected={sel.has(c.id)} bpm={bpm} />
      ))}
      {rec && now > rec.from && (
        <div className="pointer-events-none absolute top-[3px] overflow-hidden rounded-[7px] border border-danger/70 bg-danger/25" style={{ left: rec.from * zoom, width: (now - rec.from) * zoom, height: height - 6 }}>
          <div className="px-2 pt-0.5 text-[10.5px] font-semibold text-white/90">Recording…</div>
        </div>
      )}
    </div>
  )
})

/** Empty lane: click = playhead + select the track; drag = time range (and the clips in it). */
function laneDown(e: React.PointerEvent, trackId: ID, zoom: number): void {
  if (e.button !== 0 || e.target !== e.currentTarget) return
  const el = e.currentTarget as HTMLElement
  const p = useDaw.getState().project!
  const step = gridStep(p, useStudioSettings.getState().snap, zoom)
  const at = (clientX: number, noSnap: boolean): number => {
    const t = Math.max(0, (clientX - el.getBoundingClientRect().left) / zoom)
    return noSnap ? t : snapTime(t, step)
  }
  const t0 = at(e.clientX, e.shiftKey)
  const x0 = e.clientX
  const y0 = e.clientY
  let dragging = false
  const move = (ev: PointerEvent): void => {
    if (!dragging && Math.abs(ev.clientX - x0) < 4) return
    dragging = true
    const t = at(ev.clientX, ev.shiftKey)
    const r = { start: Math.min(t0, t), end: Math.max(t0, t) }
    // Tracks between the press and the pointer.
    const lanes = [...document.querySelectorAll<HTMLElement>('[data-lane]')].filter((l) => {
      const b = l.getBoundingClientRect()
      return b.bottom > Math.min(y0, ev.clientY) && b.top < Math.max(y0, ev.clientY)
    })
    const ids = new Set(lanes.map((l) => l.dataset.lane))
    const clipIds = p.tracks.filter((tr) => ids.has(tr.id)).flatMap((tr) => tr.clips.filter((c) => c.start < r.end && c.start + c.duration > r.start).map((c) => c.id))
    useDaw.getState().select({ range: r, clipIds })
  }
  const up = (ev: PointerEvent): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    if (dragging) return
    const s = useDaw.getState()
    s.select({ trackId, clipIds: [], range: undefined })
    s.seek(at(ev.clientX, ev.shiftKey))
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

// ─── Timeline ────────────────────────────────────────────────────────────────

export function Timeline(): React.JSX.Element | null {
  const p = useDaw((s) => s.project)
  const panel = useDaw((s) => s.panel)
  const selTrack = useDaw((s) => s.selection.trackId)
  const selClips = useDaw((s) => s.selection.clipIds)
  const range = useDaw((s) => s.selection.range)
  const laneOpen = useDawUi((s) => s.laneOpen)
  const laneTarget = useDawUi((s) => s.laneTarget)
  const drop = useDawUi((s) => s.drop)
  const viewW = useDawUi((s) => s.viewW)
  const compact = useCompact()
  const scrollRef = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef<number | null>(null)
  const fitted = useRef(false)

  const zoom = p?.view?.zoom ?? 24
  const hw = compact ? COMPACT_HEADER_W : (p?.view?.trackWidth ?? HEADER_W)
  const end = p ? projectEnd(p) : 0
  const bar = p ? barSec(p) : 2
  const contentSec = Math.max(end + 8 * bar, 32 * bar, (viewW + 200) / zoom)
  const width = Math.ceil(contentSec * zoom)
  const grid = useMemo(() => (p ? gridBg(p, zoom) : {}), [p?.bpm, p?.timeSignature, zoom]) // eslint-disable-line react-hooks/exhaustive-deps
  const selKey = useMemo(() => selClips.join(','), [selClips])

  // Zoom around an anchor / fit — shared with the bottom bar and the keyboard.
  const zoomBy = useCallback(
    (f: number, anchorClientX?: number) => {
      const el = scrollRef.current
      const s = useDaw.getState()
      if (!el || !s.project) return
      const z = s.project.view?.zoom ?? 24
      const z2 = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z * f))
      const ax = anchorClientX !== undefined ? anchorClientX - el.getBoundingClientRect().left - hw : (el.clientWidth - hw) / 2
      const t = (el.scrollLeft + Math.max(0, ax)) / z
      pendingScroll.current = Math.max(0, t * z2 - Math.max(0, ax))
      s.setView({ zoom: z2 })
    },
    [hw]
  )
  const fit = useCallback(() => {
    const el = scrollRef.current
    const s = useDaw.getState()
    if (!el || !s.project) return
    const len = Math.max(projectEnd(s.project), 4 * barSec(s.project))
    const z2 = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, (el.clientWidth - hw - 32) / len))
    pendingScroll.current = 0
    s.setView({ zoom: z2 })
  }, [hw])

  useEffect(() => {
    timelineCtl.zoomBy = zoomBy
    timelineCtl.fit = fit
    timelineCtl.reveal = (t: number) => {
      const el = scrollRef.current
      const z = useDaw.getState().project?.view?.zoom ?? 24
      if (el) el.scrollLeft = Math.max(0, t * z - (el.clientWidth - hw) / 3)
    }
  }, [zoomBy, fit, hw])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && pendingScroll.current !== null) {
      el.scrollLeft = pendingScroll.current
      pendingScroll.current = null
    }
  }, [zoom])

  // Viewport tracking (waveform windows, follow) + first fit.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = (): void => setUi({ scrollLeft: el.scrollLeft, viewW: Math.max(100, el.clientWidth - hw) })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    let raf = 0
    let saveT: ReturnType<typeof setTimeout> | null = null
    const onScroll = (): void => {
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0
          measure()
        })
      if (saveT) clearTimeout(saveT)
      saveT = setTimeout(() => useDaw.getState().setView({ scroll: el.scrollLeft }), 800)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const onWheel = (e: WheelEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      zoomBy(Math.exp(-e.deltaY * 0.0022), e.clientX)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      if (saveT) clearTimeout(saveT)
      cancelAnimationFrame(raf)
    }
  }, [hw, zoomBy])

  useEffect(() => {
    const el = scrollRef.current
    if (!p || !el || fitted.current) return
    fitted.current = true
    if (p.view?.zoom === undefined) fit()
    else if (p.view.scroll) el.scrollLeft = p.view.scroll
  }, [p, fit])

  // ─── Drops (library songs / stems / assets, files from the OS) ───
  const dropAt = (e: React.DragEvent): { trackId?: ID; time: number } => {
    const el = scrollRef.current!
    const lane = (e.target as HTMLElement).closest?.('[data-lane]') as HTMLElement | null
    const raw = Math.max(0, (e.clientX - el.getBoundingClientRect().left + el.scrollLeft - hw) / zoom)
    const pr = useDaw.getState().project!
    return { trackId: lane?.dataset.lane, time: e.shiftKey ? raw : snapTime(raw, gridStep(pr, useStudioSettings.getState().snap, zoom)) }
  }
  const accepts = (e: React.DragEvent): boolean => {
    const t = e.dataTransfer.types
    return t.includes('Files') || t.includes(SONG_DRAG) || t.includes(ASSET_DRAG) || t.includes(STEM_DRAG) || t.includes(STEMS_DRAG)
  }
  const onDragOver = (e: React.DragEvent): void => {
    if (!accepts(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    const d = dropAt(e)
    const cur = useDawUi.getState().drop
    if (!cur || cur.trackId !== d.trackId || Math.abs(cur.time - d.time) > 1e-3) setUi({ drop: d })
  }
  const onDrop = (e: React.DragEvent): void => {
    if (!accepts(e)) return
    e.preventDefault()
    const d = dropAt(e)
    setUi({ drop: null })
    const stems = e.dataTransfer.getData(STEMS_DRAG)
    const stem = e.dataTransfer.getData(STEM_DRAG)
    const song = e.dataTransfer.getData(SONG_DRAG)
    const asset = e.dataTransfer.getData(ASSET_DRAG)
    if (stems) void placeStems(stems, d.time)
    else if (stem) {
      const [, assetId, label, title] = stem.split('|')
      void placeAsset(assetId, { trackId: d.trackId, time: d.time, name: title ? `${title} (${label})` : label, trackName: label, color: colorFor(label) })
    } else if (song) void placeSong(song, d)
    else if (asset) void placeAsset(asset, d)
    else if (e.dataTransfer.files.length) void importFiles([...e.dataTransfer.files], d)
  }

  if (!p) return null
  const compactLanes = compact

  return (
    <div
      ref={scrollRef}
      className="relative min-h-0 flex-1 overflow-auto overscroll-contain"
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setUi({ drop: null })
      }}
      onDrop={onDrop}
    >
      <div className="relative flex min-h-full flex-col" style={{ width: hw + width }}>
        {/* Bar ruler */}
        <div className="sticky top-0 z-30 flex shrink-0 border-b border-line" style={{ height: RULER_H }}>
          <div className={cn('sticky left-0 z-40 flex shrink-0 items-center justify-between border-r border-line px-2', solid)} style={{ width: hw }}>
            <Tip label="Fit all tracks' heights">
              <button
                className="grid size-6 place-items-center rounded-md text-fg-3 hover:bg-white/[0.07] hover:text-fg"
                onClick={() => {
                  const allSmall = p.tracks.every((t) => (t.height ?? TRACK_H) <= 60)
                  useDaw.getState().update((d) => {
                    for (const t of d.tracks) t.height = allSmall ? undefined : 56
                  })
                }}
              >
                {p.tracks.every((t) => (t.height ?? TRACK_H) <= 60) ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
              </button>
            </Tip>
            {!compactLanes && <HeaderWidthHandle />}
          </div>
          <div className={cn('relative', solid)}>
            <BarRuler p={p} zoom={zoom} width={width} />
          </div>
        </div>

        {/* Tracks */}
        {p.tracks.map((t, i) => {
          const h = t.height ?? TRACK_H
          const autoOpen = !!laneOpen[t.id] || (panel === 'automation' && selTrack === t.id)
          const target = laneTarget[t.id] ?? 'volume'
          const info = autoOpen ? targetInfo(t, target) : null
          const takesOpen = panel === 'takes' && selTrack === t.id
          return (
            <div key={t.id} className="flex shrink-0 flex-col">
              <div className="flex">
                <TrackHeader track={t} index={i} height={h} width={hw} selected={selTrack === t.id} laneOpen={autoOpen} compact={compactLanes} />
                <TrackLane track={t} height={h} width={width} zoom={zoom} bpm={p.bpm} selected={selKey} grid={grid} dropHere={drop?.trackId === t.id} />
              </div>
              <AnimatePresence initial={false}>
                {info && (
                  <motion.div key="auto" className="flex" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18, ease }}>
                    <AutomationHeader owner={t.id} info={info} lane={t.automation.find((a) => a.target === target)} width={hw} />
                    <AutomationLane owner={t.id} info={info} lane={t.automation.find((a) => a.target === target)} zoom={zoom} width={width} color={t.color} bpmKey={`${p.bpm}`} />
                  </motion.div>
                )}
                {takesOpen && (
                  <motion.div key="takes" className="flex" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18, ease }}>
                    <TakeHeaders track={t} width={hw} />
                    <TakeLanes track={t} zoom={zoom} width={width} bpm={p.bpm} />
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )
        })}

        {/* + Add new track (also a drop target for a new track) */}
        <div className="flex shrink-0" style={{ height: 52 }}>
          <div className={cn('sticky left-0 z-20 shrink-0 border-b border-line', solid)} style={{ width: hw }}>
            <AddTrackButton compact={compactLanes} />
          </div>
          <div data-lane-new className={cn('relative border-b border-line/50 transition-colors', drop && !drop.trackId && 'bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]')} style={{ width }} onPointerDown={() => useDaw.getState().select({ clipIds: [], range: undefined })}>
            {drop && !drop.trackId && <div className="pointer-events-none absolute inset-0 grid place-items-center text-[11.5px] text-fg-2">Drop for a new track</div>}
          </div>
        </div>

        {/* Master automation lane */}
        {laneOpen.master && (
          <div className="flex shrink-0">
            <AutomationHeader owner="master" info={targetInfo(p.master, laneTarget.master ?? 'volume')} lane={p.master.automation.find((a) => a.target === (laneTarget.master ?? 'volume'))} width={hw} />
            <AutomationLane owner="master" info={targetInfo(p.master, laneTarget.master ?? 'volume')} lane={p.master.automation.find((a) => a.target === (laneTarget.master ?? 'volume'))} zoom={zoom} width={width} color="#ffffff" bpmKey={`${p.bpm}`} />
          </div>
        )}

        <div className="flex-1" />

        {/* Main bus + time ruler, pinned to the bottom */}
        <div className="pointer-events-none sticky bottom-0 z-30 flex shrink-0" style={{ height: MASTER_H }}>
          <div className="pointer-events-auto sticky left-0 z-40 shrink-0">
            <MasterHeader width={hw} compact={compactLanes} />
          </div>
          <div className="relative flex flex-col justify-end" style={{ width }}>
            <div className={cn('pointer-events-auto relative border-t border-line', solid)} style={{ height: TIME_H }}>
              <TimeTicks zoom={zoom} width={width} />
            </div>
          </div>
        </div>

        {/* Selected range across the lanes */}
        {range && range.end > range.start && (
          <div className="pointer-events-none absolute top-0 bottom-0 z-[14] border-x border-white/25 bg-white/[0.045]" style={{ left: hw + range.start * zoom, width: (range.end - range.start) * zoom }} />
        )}
        {drop && <div className="pointer-events-none absolute top-0 bottom-0 z-[16] w-px bg-accent" style={{ left: hw + drop.time * zoom }} />}
        <Playhead hw={hw} zoom={zoom} scrollRef={scrollRef} />
      </div>
    </div>
  )
}

/** The splitter between headers and lanes ("Double-click to reset width"). */
function HeaderWidthHandle(): React.JSX.Element {
  return (
    <Tip label="Drag to resize · double-click to reset width" side="bottom">
      <div
        className="absolute top-0 -right-[3px] z-50 h-[100vh] w-1.5 cursor-col-resize hover:bg-[color-mix(in_oklab,var(--accent)_45%,transparent)]"
        onPointerDown={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          const x0 = e.clientX
          const w0 = useDaw.getState().project?.view?.trackWidth ?? HEADER_W
          const move = (ev: PointerEvent): void => useDaw.getState().setView({ trackWidth: Math.round(Math.max(188, Math.min(420, w0 + ev.clientX - x0))) })
          const up = (): void => {
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
          }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
        }}
        onDoubleClick={() => useDaw.getState().setView({ trackWidth: HEADER_W })}
      />
    </Tip>
  )
}


/** An empty project: where sounds come from. */
export function EmptyHint(): React.JSX.Element | null {
  const empty = useDaw((s) => !!s.project && s.project.tracks.every((t) => !t.clips.length))
  const rec = useDaw((s) => s.transport.recording)
  const compact = useCompact()
  const hw = useDaw((s) => (compact ? COMPACT_HEADER_W : (s.project?.view?.trackWidth ?? HEADER_W)))
  return (
    <AnimatePresence>
      {empty && !rec && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.3, ease }}
          className="pointer-events-none absolute top-[38%] right-0 z-20 flex flex-col items-center gap-2 px-6 text-center"
          style={{ left: hw }}
        >
          <div className="text-[14px] font-semibold text-fg-2">Start with a sound</div>
          <div className="max-w-sm text-[12px] leading-relaxed text-fg-3">Drag songs and stems from the Library, drop audio or MIDI files here, add a MIDI track to play an instrument, or press R to record.</div>
          <button onClick={() => setUi({ library: true })} className="pointer-events-auto mt-1 rounded-full border border-line bg-white/[0.05] px-3.5 py-1.5 text-[12px] font-medium text-fg transition-colors hover:bg-white/[0.1]">
            Open the Library
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
