// The phone's "base": the tab bar's rings toggle, which can be dragged anywhere on screen. Docked in the tab bar it
// opens the More column (`MoreDock`) as always; floating, it opens a radial menu around itself (`FloatingBase`).
// One drag for both — from the tab bar or from wherever it floats: it follows the finger, the tab bar offers its
// slot while the finger is over the bar, and it lands docked there or floating where it was let go. Remembered per
// phone.
import { create } from 'zustand'
import { tap, thud } from './haptics'

const KEY = 'stitch.phone.base'
/** The floating base's size (px). */
export const BASE = 54
/** Distance past which a press on the base becomes a drag (px). */
const DRAG_FROM = 9

interface Spot {
  x: number
  y: number
}

interface BaseState {
  docked: boolean
  /** Where it floats: its centre as a share of the screen (so it keeps its place when the phone turns). */
  x: number
  y: number
  /** While it's dragged: its centre and whether the finger is over the tab bar (let go there, it docks). */
  drag: (Spot & { over: boolean }) | null
  /** Let go over the tab bar: flying into its slot before it docks there. */
  landing: Spot | null
  setFloat: (x: number, y: number) => void
  dock: () => void
}

function read(): Pick<BaseState, 'docked' | 'x' | 'y'> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { docked?: boolean; x?: number; y?: number } | null
    if (v && v.docked === false && Number.isFinite(v.x) && Number.isFinite(v.y)) return { docked: false, x: v.x as number, y: v.y as number }
  } catch {
    // Unreadable: docked, as it ships.
  }
  return { docked: true, x: 0.82, y: 0.7 }
}

function save(v: Pick<BaseState, 'docked' | 'x' | 'y'>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v.docked ? { docked: true } : { docked: false, x: Math.round(v.x * 1000) / 1000, y: Math.round(v.y * 1000) / 1000 }))
  } catch {
    // Storage unavailable: it just won't be remembered.
  }
}

export const useBase = create<BaseState>((set, get) => ({
  ...read(),
  drag: null,
  landing: null,
  setFloat: (x, y) => {
    set({ docked: false, x, y })
    save(get())
  },
  dock: () => {
    set({ docked: true, landing: null })
    save(get())
  }
}))

const cssPx = (name: string): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)) || 0

/** The tab bar on screen (absent on detail pages and while the keyboard is up). */
function tabBar(): DOMRect | null {
  return document.querySelector('[data-tabbar]')?.getBoundingClientRect() ?? null
}

/** The tab bar's slot for the base: its cap's centre. */
function slotCenter(): Spot | null {
  const r = document.querySelector('[data-base-slot] .phone-cap')?.getBoundingClientRect()
  return r && r.width > 4 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
}

/** Where a floating base may sit: inside the safe area, clear of the tab bar. */
export function floatBounds(): { left: number; right: number; top: number; bottom: number } {
  const half = BASE / 2 + 8
  const bar = tabBar()
  return {
    left: cssPx('--sal') + half,
    right: window.innerWidth - cssPx('--sar') - half,
    top: cssPx('--sat') + half,
    bottom: (bar ? bar.top : window.innerHeight - cssPx('--sab')) - half
  }
}

export function clampFloat(x: number, y: number): Spot {
  const b = floatBounds()
  return { x: Math.min(Math.max(x, b.left), Math.max(b.left, b.right)), y: Math.min(Math.max(y, b.top), Math.max(b.top, b.bottom)) }
}

/**
 * A press on the base (in the tab bar or floating). Moved past a few px it becomes a drag that carries the base
 * (`drag`); let go over the tab bar it lands in its slot (`landing`, then `dock()`), anywhere else it floats there.
 * A press that doesn't travel stays a tap: the element's own onClick handles it.
 */
export function pressBase(e: React.PointerEvent<HTMLElement>, center: () => Spot, onDragStart?: () => void): void {
  if (e.button !== 0) return
  const id = e.pointerId
  const el = e.currentTarget
  const sx = e.clientX
  const sy = e.clientY
  const c = center()
  // Held where the finger took it.
  const off = { x: c.x - sx, y: c.y - sy }
  let moved = false
  const move = (ev: PointerEvent): void => {
    if (ev.pointerId !== id) return
    if (!moved) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < DRAG_FROM) return
      moved = true
      try {
        el.setPointerCapture(id)
      } catch {
        // Gone already: the window still sees the rest.
      }
      onDragStart?.()
      tap()
    }
    if (ev.cancelable) ev.preventDefault()
    const bar = tabBar()
    const over = !!bar && ev.clientY > bar.top - 14
    if (over && !useBase.getState().drag?.over) tap()
    useBase.setState({ drag: { x: ev.clientX + off.x, y: ev.clientY + off.y, over } })
  }
  const end = (ev: PointerEvent): void => {
    if (ev.pointerId !== id) return
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
    if (!moved) return
    // The click that ends a drag isn't a tap on the base.
    const swallow = (ce: MouseEvent): void => {
      ce.stopPropagation()
      ce.preventDefault()
    }
    window.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
    const d = useBase.getState().drag
    if (!d) return
    if (d.over && ev.type === 'pointerup') {
      useBase.setState({ drag: null, landing: slotCenter() ?? { x: d.x, y: d.y } })
      thud()
      return
    }
    const p = clampFloat(d.x, d.y)
    useBase.setState({ drag: null })
    useBase.getState().setFloat(p.x / window.innerWidth, p.y / window.innerHeight)
  }
  window.addEventListener('pointermove', move, { passive: false })
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
}
