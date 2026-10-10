// A floating window over the app (the Director's): move it by its header, resize it from any edge or corner, and snap
// it like a desktop window — drag to the left or right edge to dock it there full height, into a corner to tuck it
// there, to the top to fill the window (double-click the header does too, and again restores it); a glowing outline
// shows where it will land. Released near an edge it lines up flush with it. Its spot is kept as shares of the room
// (so it stays inside when the app window resizes) plus its size and snap, saved by the caller (`onPlace`).
// Touch works the same (tablets): wider edges to take hold of, a double tap on the header fills / restores, and it
// keeps above the on-screen keyboard.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { animate, AnimatePresence, motion, useMotionValue } from 'motion/react'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { isTouch } from '@/lib/platform'
import { AgentIgnore } from './agent-ignore'

export type Snap = 'left' | 'right' | 'max' | 'tl' | 'tr' | 'bl' | 'br'

export interface FloatPlace {
  /** Share of the free room left of / above the window (0…1) when it floats. */
  fx: number
  fy: number
  /** Its floating size. */
  w: number
  h: number
  snap?: Snap
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

type Dir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const EDGE = 26
const CORNER = 90
const MAGNET = 18

/** Where a snapped window sits in the room. */
export function snapRect(snap: Snap, room: { w: number; h: number }, size: { w: number; h: number }): Rect {
  const w = Math.min(size.w, room.w)
  const h = Math.min(size.h, room.h)
  switch (snap) {
    case 'left':
      return { x: 0, y: 0, w, h: room.h }
    case 'right':
      return { x: room.w - w, y: 0, w, h: room.h }
    case 'max':
      return { x: 0, y: 0, w: room.w, h: room.h }
    case 'tl':
      return { x: 0, y: 0, w, h }
    case 'tr':
      return { x: room.w - w, y: 0, w, h }
    case 'bl':
      return { x: 0, y: room.h - h, w, h }
    case 'br':
      return { x: room.w - w, y: room.h - h, w, h }
  }
}

/** The snap a pointer at (px, py) in the room asks for. */
export function snapZone(px: number, py: number, room: { w: number; h: number }): Snap | undefined {
  const top = py < EDGE
  const bottom = py > room.h - EDGE
  const left = px < EDGE
  const right = px > room.w - EDGE
  const nearL = px < CORNER
  const nearR = px > room.w - CORNER
  const nearT = py < CORNER
  const nearB = py > room.h - CORNER
  if ((top && nearL) || (left && nearT)) return 'tl'
  if ((top && nearR) || (right && nearT)) return 'tr'
  if ((bottom && nearL) || (left && nearB)) return 'bl'
  if ((bottom && nearR) || (right && nearB)) return 'br'
  if (left) return 'left'
  if (right) return 'right'
  if (top) return 'max'
  return undefined
}

export function FloatingWindow({
  place,
  onPlace,
  min = { w: 360, h: 420 },
  label,
  header,
  children,
  className,
  agentIgnore,
  insetLeft = 8,
  z = 44
}: {
  place: FloatPlace
  onPlace: (p: FloatPlace) => void
  min?: { w: number; h: number }
  label: string
  /** The header row: drag it to move the window (its buttons still work). */
  header: ReactNode
  children: ReactNode
  className?: string
  /** Agents operating the screen skip it (they work it through tools: the Director's window). */
  agentIgnore?: boolean
  /** Room kept free on the left (the dock's column), px. */
  insetLeft?: number
  z?: number
}): React.JSX.Element {
  const bounds = useRef<HTMLDivElement>(null)
  const room = useRef({ w: 0, h: 0 })
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const w = useMotionValue(place.w)
  const h = useMotionValue(place.h)
  const current = useRef<FloatPlace>(place)
  const [zone, setZone] = useState<Snap | undefined>()
  const [snapped, setSnapped] = useState<Snap | undefined>(place.snap)

  const clampSize = (s: { w: number; h: number }): { w: number; h: number } => ({ w: Math.max(Math.min(min.w, room.current.w), Math.min(s.w, room.current.w)), h: Math.max(Math.min(min.h, room.current.h), Math.min(s.h, room.current.h)) })
  const rectOf = (p: FloatPlace): Rect => {
    const r = room.current
    const s = clampSize(p)
    if (p.snap) return snapRect(p.snap, r, s)
    return { x: Math.round(p.fx * Math.max(0, r.w - s.w)), y: Math.round(p.fy * Math.max(0, r.h - s.h)), ...s }
  }
  const put = (r: Rect, smooth: boolean): void => {
    if (smooth) {
      for (const [mv, v] of [[x, r.x], [y, r.y], [w, r.w], [h, r.h]] as const) void animate(mv, v, spring)
    } else {
      x.set(r.x)
      y.set(r.y)
      w.set(r.w)
      h.set(r.h)
    }
  }
  const commit = (p: FloatPlace, smooth = true): void => {
    current.current = p
    setSnapped(p.snap)
    put(rectOf(p), smooth)
    onPlace(p)
  }
  /** The floating place for where the window is now (size = its floating size). */
  const floating = (size = { w: current.current.w, h: current.current.h }): FloatPlace => {
    const r = room.current
    return { fx: r.w - size.w > 0 ? Math.min(1, Math.max(0, x.get() / (r.w - size.w))) : 0, fy: r.h - size.h > 0 ? Math.min(1, Math.max(0, y.get() / (r.h - size.h))) : 0, w: size.w, h: size.h }
  }

  useLayoutEffect(() => {
    const el = bounds.current
    if (!el) return
    const fit = (): void => {
      room.current = { w: el.clientWidth, h: el.clientHeight }
      put(rectOf(current.current), false)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // A snap set from outside (an agent docking the window) moves it there.
  useEffect(() => {
    if (place.snap !== current.current.snap && room.current.w) commit({ ...current.current, snap: place.snap })
  }, [place.snap])

  // ─── Moving ────────────────────────────────────────────────────────────────
  // A double tap on the header fills the window / restores it, like a double click (touch screens send no dblclick).
  const lastTap = useRef(0)
  const lastToggle = useRef(0)
  const startMove = (e: React.PointerEvent): void => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, input, textarea, select, [role="tab"], [role="menu"], [data-no-drag]')) return
    const el = e.currentTarget as HTMLElement
    const touch = e.pointerType !== 'mouse'
    el.setPointerCapture(e.pointerId)
    const box = bounds.current!.getBoundingClientRect()
    const start = { px: e.clientX, py: e.clientY, x: x.get(), y: y.get() }
    let moved = false
    let target: Snap | undefined
    const move = (ev: PointerEvent): void => {
      const dx = ev.clientX - start.px
      const dy = ev.clientY - start.py
      if (!moved && Math.hypot(dx, dy) < 4) return
      if (!moved) {
        moved = true
        // A snapped window comes away at its floating size, under the pointer where it was grabbed.
        if (current.current.snap) {
          const grab = (start.px - box.left - start.x) / Math.max(1, w.get())
          const s = clampSize(current.current)
          start.x = start.px - box.left - grab * s.w
          start.y = Math.max(0, start.py - box.top - 20)
          w.set(s.w)
          h.set(s.h)
          current.current = { ...current.current, snap: undefined }
          setSnapped(undefined)
        }
      }
      const r = room.current
      x.set(Math.min(Math.max(0, start.x + dx), Math.max(0, r.w - w.get())))
      y.set(Math.min(Math.max(0, start.y + dy), Math.max(0, r.h - h.get())))
      target = snapZone(ev.clientX - box.left, ev.clientY - box.top, r)
      setZone(target)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      setZone(undefined)
      if (!moved) {
        if (touch) {
          const now = Date.now()
          if (now - lastTap.current < 320) {
            lastTap.current = 0
            lastToggle.current = now
            toggleMax()
          } else lastTap.current = now
        }
        return
      }
      if (target) return commit({ ...floating(), snap: target })
      // Near an edge: flush with it.
      const r = room.current
      const nx = x.get() < MAGNET ? 0 : r.w - (x.get() + w.get()) < MAGNET ? r.w - w.get() : x.get()
      const ny = y.get() < MAGNET ? 0 : r.h - (y.get() + h.get()) < MAGNET ? r.h - h.get() : y.get()
      if (nx !== x.get()) void animate(x, nx, spring)
      if (ny !== y.get()) void animate(y, ny, spring)
      x.set(nx)
      y.set(ny)
      const p = floating()
      current.current = p
      onPlace(p)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const toggleMax = (): void => {
    if (current.current.snap === 'max') commit({ ...current.current, snap: undefined })
    else commit({ ...(current.current.snap ? current.current : floating()), snap: 'max' })
  }

  // ─── Resizing ──────────────────────────────────────────────────────────────
  const startResize = (dir: Dir) => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const start = { px: e.clientX, py: e.clientY, x: x.get(), y: y.get(), w: w.get(), h: h.get() }
    const was = current.current.snap
    const move = (ev: PointerEvent): void => {
      const r = room.current
      const dx = ev.clientX - start.px
      const dy = ev.clientY - start.py
      let nx = start.x
      let ny = start.y
      let nw = start.w
      let nh = start.h
      if (dir.includes('e')) nw = Math.min(r.w - start.x, Math.max(min.w, start.w + dx))
      if (dir.includes('s')) nh = Math.min(r.h - start.y, Math.max(min.h, start.h + dy))
      if (dir.includes('w')) {
        nw = Math.min(start.x + start.w, Math.max(min.w, start.w - dx))
        nx = start.x + start.w - nw
      }
      if (dir.includes('n')) {
        nh = Math.min(start.y + start.h, Math.max(min.h, start.h - dy))
        ny = start.y + start.h - nh
      }
      x.set(nx)
      y.set(ny)
      w.set(nw)
      h.set(nh)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      const size = { w: Math.round(w.get()), h: Math.round(h.get()) }
      // A side dock stays docked while only its width changes; anything else floats where it now is.
      const keep = (was === 'left' || was === 'right') && Math.abs(size.h - room.current.h) < 2 ? was : undefined
      const p: FloatPlace = keep ? { ...current.current, w: size.w, snap: keep } : { ...floating(size), snap: undefined }
      current.current = p
      setSnapped(p.snap)
      onPlace(p)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const preview = zone ? snapRect(zone, room.current, clampSize(current.current)) : undefined
  const handle = (dir: Dir, cls: string): React.JSX.Element => <div key={dir} aria-hidden onPointerDown={startResize(dir)} className={cn('absolute z-20 touch-none', cls)} />
  // Fingers need wider edges to take hold of.
  const t = isTouch

  return (
    <div
      ref={bounds}
      className="pointer-events-none fixed"
      // Above a tablet's keyboard too (`--kb`: the part the WebView didn't resize away), so its composer stays in view.
      style={{ zIndex: z, top: 'calc(var(--titlebar, 0px) + 8px)', bottom: 'calc(var(--sab, 0px) + var(--kb, 0px) + 8px)', left: `calc(var(--sal, 0px) + ${insetLeft}px)`, right: 'calc(var(--sar, 0px) + 8px)' }}
    >
      <AnimatePresence>
        {preview && (
          <motion.div
            key="snap-preview"
            aria-hidden
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1, x: preview.x, y: preview.y, width: preview.w, height: preview.h }}
            exit={{ opacity: 0, transition: { duration: 0.15 } }}
            transition={{ ...spring, opacity: { duration: 0.15, ease } }}
            className="absolute top-0 left-0 rounded-[18px] border border-[color-mix(in_oklab,var(--accent)_70%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] shadow-[0_0_0_4px_color-mix(in_oklab,var(--accent)_12%,transparent),0_0_40px_color-mix(in_oklab,var(--accent)_25%,transparent)] backdrop-blur-[2px]"
          />
        )}
      </AnimatePresence>
      <motion.div
        role="dialog"
        aria-label={label}
        data-agent-ignore={agentIgnore || undefined}
        data-snap={snapped ?? 'floating'}
        initial={{ opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95, transition: { duration: 0.18, ease } }}
        transition={{ ...spring, opacity: { duration: 0.22, ease } }}
        style={{ x, y, width: w, height: h }}
        className={cn('glass-strong hairline pointer-events-auto absolute top-0 left-0 flex flex-col overflow-hidden rounded-[18px] shadow-[0_40px_90px_-30px_rgb(0_0_0/0.85)]', className)}
      >
        {/* Its popovers, menus and selects portal out of it: they carry the mark themselves (`agent-ignore.ts`). */}
        <AgentIgnore.Provider value={!!agentIgnore}>
          <div
            onPointerDown={startMove}
            onDoubleClick={(e) => Date.now() - lastToggle.current > 500 && !(e.target as HTMLElement).closest('button, a, input, [role="tab"]') && toggleMax()}
            className="shrink-0 cursor-grab touch-none select-none active:cursor-grabbing"
          >
            {header}
          </div>
          {children}
        </AgentIgnore.Provider>
        {/* The top edge stays clear of the header's buttons on touch: it would take their taps. */}
        {handle('n', t ? 'inset-x-8 top-0 h-1.5 cursor-ns-resize' : 'inset-x-3 top-0 h-1.5 cursor-ns-resize')}
        {handle('s', t ? 'inset-x-8 bottom-0 h-3.5 cursor-ns-resize' : 'inset-x-3 bottom-0 h-1.5 cursor-ns-resize')}
        {handle('w', t ? 'top-14 bottom-8 left-0 w-3.5 cursor-ew-resize' : 'inset-y-3 left-0 w-1.5 cursor-ew-resize')}
        {handle('e', t ? 'top-14 right-0 bottom-8 w-3.5 cursor-ew-resize' : 'inset-y-3 right-0 w-1.5 cursor-ew-resize')}
        {handle('nw', 'top-0 left-0 size-3.5 cursor-nwse-resize')}
        {handle('ne', 'top-0 right-0 size-3.5 cursor-nesw-resize')}
        {handle('sw', t ? 'bottom-0 left-0 size-7 cursor-nesw-resize' : 'bottom-0 left-0 size-3.5 cursor-nesw-resize')}
        <div aria-hidden onPointerDown={startResize('se')} className={cn('absolute right-0 bottom-0 z-20 cursor-nwse-resize touch-none', t ? 'size-7 p-1.5' : 'size-4')}>
          <svg viewBox="0 0 16 16" className="size-full text-fg-3 opacity-60">
            <path d="M14 6 6 14M14 10l-4 4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          </svg>
        </div>
      </motion.div>
    </div>
  )
}
