// The phone's "base": the tab bar's rings toggle, which can be dragged anywhere on screen. Docked in the tab bar it
// opens the More column (`MoreDock`) as always; dropped on the top bar's unicorn it takes the logo's place (the
// unicorn becomes the base); anywhere else it floats. Off the bar it opens the radial menu (`FloatingBase`). One
// drag for all of them — from the tab bar, the logo or wherever it floats: it follows the finger, the tab bar offers
// its slot while the finger is over the bar, the logo pulls it in when it's near, and it lands docked, on the logo or
// floating where it was let go. Remembered per phone.
import { create } from 'zustand'
import { tap, thud } from './haptics'

const KEY = 'stitch.phone.base'
/** The floating base's size (px); on the logo it's the top bar's caps' size (`LOGO_SIZE`, their `size-9`). */
export const BASE = 54
export const LOGO_SIZE = 36
/** Distance past which a press on the base becomes a drag (px). */
const DRAG_FROM = 9
/** The logo pulls the base in within this distance of its centre (px). */
const LOGO_PULL = 46

export interface Spot {
  x: number
  y: number
}

interface BaseState {
  /** In the tab bar. */
  docked: boolean
  /** In the top bar, in the logo's place. */
  logo: boolean
  /** Where it floats: its centre as a share of the screen (so it keeps its place when the phone turns). */
  x: number
  y: number
  /** While it's dragged: its centre, and whether it's over the tab bar or on the logo (let go there, it lands). */
  drag: (Spot & { over: boolean; onLogo: boolean }) | null
  /** Let go over the tab bar or the logo: flying into place before it lands there. */
  landing: (Spot & { to: 'bar' | 'logo' }) | null
  setFloat: (x: number, y: number) => void
  dock: () => void
  setLogo: () => void
}

type Saved = Pick<BaseState, 'docked' | 'logo' | 'x' | 'y'>

function read(): Saved {
  const def: Saved = { docked: true, logo: false, x: 0.82, y: 0.7 }
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { docked?: boolean; logo?: boolean; x?: number; y?: number } | null
    if (v?.logo) return { ...def, docked: false, logo: true }
    if (v && v.docked === false && Number.isFinite(v.x) && Number.isFinite(v.y)) return { docked: false, logo: false, x: v.x as number, y: v.y as number }
  } catch {
    // Unreadable: docked, as it ships.
  }
  return def
}

function save(v: Saved): void {
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify(v.docked ? { docked: true } : v.logo ? { docked: false, logo: true } : { docked: false, x: Math.round(v.x * 1000) / 1000, y: Math.round(v.y * 1000) / 1000 })
    )
  } catch {
    // Storage unavailable: it just won't be remembered.
  }
}

export const useBase = create<BaseState>((set, get) => ({
  ...read(),
  drag: null,
  landing: null,
  setFloat: (x, y) => {
    set({ docked: false, logo: false, x, y })
    save(get())
  },
  dock: () => {
    set({ docked: true, logo: false, landing: null })
    save(get())
  },
  setLogo: () => {
    set({ docked: false, logo: true, landing: null })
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

/** The top bar's unicorn: its centre (absent on pages without the top bar). */
export function logoCenter(): Spot | null {
  const r = document.querySelector('[data-launch-target] [data-logo-mark]')?.getBoundingClientRect()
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
 * A press on the base (in the tab bar, on the logo or floating). Moved past a few px it becomes a drag that carries
 * the base (`drag`); let go over the tab bar it lands in its slot, near the logo on the logo (`landing`, then
 * `dock()` / `setLogo()`), anywhere else it floats there. A press that doesn't travel stays a tap: the element's own
 * onClick handles it.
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
    const x = ev.clientX + off.x
    const y = ev.clientY + off.y
    const bar = tabBar()
    const over = !!bar && ev.clientY > bar.top - 14
    const logo = logoCenter()
    const onLogo = !over && !!logo && Math.hypot(x - logo.x, y - logo.y) < LOGO_PULL
    const prev = useBase.getState().drag
    if ((over && !prev?.over) || (onLogo && !prev?.onLogo)) tap()
    useBase.setState({ drag: { x, y, over, onLogo } })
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
    const up = ev.type === 'pointerup'
    if (up && d.over) {
      useBase.setState({ drag: null, landing: { ...(slotCenter() ?? { x: d.x, y: d.y }), to: 'bar' } })
      thud()
      return
    }
    const logo = up && d.onLogo ? logoCenter() : null
    if (logo) {
      useBase.setState({ drag: null, landing: { ...logo, to: 'logo' } })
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
