// The desktop navigation: a floating dock of round clay buttons in a slim milled capsule.
//
// Collapsed it is just the toggle (four rings). Opening pops every other button out of the toggle, nearest first,
// each flying to its place while it springs from small to full size; the capsule's well opens with them
// (clip-path) and the rings morph into an "X" (`dock-icons.tsx`). Closing sucks them back into the toggle.
// Only transforms, opacity and the well's clip move, and pages never reflow when it opens or closes.
//
// It rides on two rails: the left edge (a column that unfolds upwards from the toggle) and the top of the window
// (a slimmer row in the title bar that unfolds to the right or to the left — towards the side with more room). Drag
// it — the capsule, or any button once the pointer has travelled a few px — anywhere along them: it slides up the
// edge, rounds the corner over the unicorn and runs along the title bar, easing from the side's size to the title
// bar's on the way, folded while it's carried. Left on the unicorn it takes the brand's place in the corner and its
// toggle wears the unicorn. On top, the page gives up its left gutter and runs to the window's border, and the title
// bar grows just enough for the row. The spot is remembered per machine (`useDockPlace`).
//
// On tablets the phone app mounts this same dock (`mobile/src/shell/TabletShell.tsx`): it keeps clear of the
// device's status bar, cutouts and gesture bar (`--dock-t/l/r/b`, read by `readFrame`), the top rail ends at the
// title band's PC pill (`data-dock-rail-end`) instead of window buttons, and it's dragged by touch like by mouse.
// Phones have their own take on it (`mobile/src/shell/TabBar.tsx` + `MoreDock.tsx`: a clay tab bar whose rings
// toggle pops the other pages out with this same wave); all of them read the nav lists and chat list from `sidebar.tsx`.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useTransform, type MotionValue, type Transition, type Variants } from 'motion/react'
import { create } from 'zustand'
import { Cpu, Ellipsis, MessagesSquare, Plus, RotateCw, Search } from 'lucide-react'
import { fileUrl } from '@/lib/api'
import { ease, springSoft } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { useDoc } from '@/stores/db'
import { useAppSettings } from '@/stores/settings'
import { Button } from '../ui/button'
import { Avatar } from '../ui/misc'
import { DockToggleIcon } from './dock-icons'
import { DockStyles } from './dock-style'
import { LogoMark, LogoReveal, RippleMark } from './logo'
import { ChatList, NAV, NAV_MORE, isNavActive, useComfyStatus, useUpdateReady, type NavDef } from './sidebar'
import { useAssetNsfw } from '../nsfw'

/** Which rail the dock rides on. */
export type DockEdge = 'left' | 'top'
/** Which way the buttons unfold from the toggle. */
type Dir = 'up' | 'right' | 'left'

/** Button, gap, padding, capsule and divider sizes: full size on the side, slimmer in the title bar. */
interface Geo {
  btn: number
  gap: number
  pad: number
  cap: number
  div: number
}
const SIDE: Geo = { btn: 40, gap: 6, pad: 5, cap: 50, div: 2 }
const TOP: Geo = { btn: 32, gap: 5, pad: 4, cap: 40, div: 2 }
const geoOf = (edge: DockEdge): Geo => (edge === 'top' ? TOP : SIDE)

/** The side column's distance from the window's edges and from the page. */
const EDGE = 8
/** The top row's distance from the top of the window. */
const TOP_Y = 5
/** The title bar's usual height (styles.css `--titlebar`). */
const BASE_BAND = 40
/** The title bar's height while the dock is on top: the row and a gap above the page. */
const TOP_BAND = TOP_Y + TOP.cap + 5
/** Room the content leaves for the dock on the left (column + a gap on each side); the same open or closed. */
export const DOCK_GUTTER = EDGE + SIDE.cap + EDGE
/** Gap between the top row and the brand / the window's buttons. */
const RAIL_GAP = 12

const STORE_KEY = 'stitch.dock.open'
const PLACE_KEY = 'stitch.dock.place'
/** Older versions kept only the lift on the left edge. */
const LIFT_KEY = 'stitch.dock.lift'

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi))

/**
 * Expanded / collapsed, remembered per machine (first run: expanded). A store of its own so a toggle re-renders
 * only the dock, never the page beside it (that would cost the animation its first frames).
 */
export const useDockOpen = create<{ open: boolean; toggle: () => void; setOpen: (open: boolean) => void }>((set, get) => {
  const save = (open: boolean): void => {
    set({ open })
    try {
      localStorage.setItem(STORE_KEY, open ? '1' : '0')
    } catch {
      // Storage unavailable: the dock still works, it just won't remember.
    }
  }
  return {
    open: (() => {
      try {
        return localStorage.getItem(STORE_KEY) !== '0'
      } catch {
        return true
      }
    })(),
    toggle: () => save(!get().open),
    setOpen: save
  }
})

/**
 * Where the dock sits: its rail and how far along it the toggle is, as a share of the room there is (left edge:
 * 0 = the bottom, 1 = the top; top: 0 = by the brand, 1 = by the window's buttons), so it keeps its place when the
 * window changes size. On top, `opens` is the side it unfolds to — the one with more room when it was put there.
 */
export interface DockPlace {
  edge: DockEdge
  frac: number
  opens?: 'left' | 'right'
}

function readPlace(): DockPlace {
  try {
    const raw = localStorage.getItem(PLACE_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Partial<DockPlace>
      if ((p.edge === 'left' || p.edge === 'top') && typeof p.frac === 'number' && Number.isFinite(p.frac)) {
        return { edge: p.edge, frac: clamp(p.frac, 0, 1), opens: p.edge === 'top' ? (p.opens === 'left' ? 'left' : p.opens === 'right' ? 'right' : undefined) : undefined }
      }
    }
    const v = Number(localStorage.getItem(LIFT_KEY))
    return { edge: 'left', frac: Number.isFinite(v) ? clamp(v, 0, 1) : 0 }
  } catch {
    return { edge: 'left', frac: 0 }
  }
}

export const useDockPlace = create<DockPlace & { set: (p: DockPlace) => void }>((set) => ({
  ...readPlace(),
  set: (p) => {
    const v: DockPlace = { edge: p.edge, frac: clamp(p.frac, 0, 1), opens: p.edge === 'top' ? (p.opens ?? (p.frac < 0.5 ? 'right' : 'left')) : undefined }
    set(v)
    try {
      localStorage.setItem(PLACE_KEY, JSON.stringify({ ...v, frac: Math.round(v.frac * 1000) / 1000 }))
    } catch {
      // Storage unavailable: it just won't be remembered.
    }
  }
}))

/** The room the page leaves on its left for the dock: the column's gutter, or just the margin while it's on top. */
export function useDockGutter(): number {
  return useDockPlace((s) => (s.edge === 'top' ? EDGE : DOCK_GUTTER))
}

let mountedDocks = 0

/** Whether this window shows the dock (the PC, a tablet — not a phone, which has its tab bar). */
export function dockShown(): boolean {
  return mountedDocks > 0
}

const dirOf = (p: DockPlace): Dir => (p.edge === 'left' ? 'up' : (p.opens ?? (p.frac < 0.5 ? 'right' : 'left')))

// ─── The path ───────────────────────────────────────────────────────────────

/** Radius of the bend in the top-left corner where the left rail turns into the top one. */
const BEND = 4
/** The top row's left edge: its first spot is the corner, over the brand's unicorn. */
const CORNER_L = EDGE + SIDE.cap / 2 + BEND - TOP.cap / 2

/** In the corner, in the brand's place (its toggle wears the unicorn). */
const isCorner = (p: { edge: DockEdge; frac: number }): boolean => p.edge === 'top' && p.frac <= 0.0005

/** Room the device keeps at the window's edges — a tablet's status bar, cutouts, gesture bar and keyboard — px. */
interface Frame {
  t: number
  l: number
  r: number
  b: number
}

const NO_FRAME: Frame = { t: 0, l: 0, r: 0, b: 0 }

/** From `--dock-t/l/r/b` (the phone app's tablet shell sets them; unset on the PC = 0). */
function readFrame(): Frame {
  const cs = getComputedStyle(document.documentElement)
  const n = (k: string): number => Math.max(0, parseFloat(cs.getPropertyValue(k)) || 0)
  return { t: n('--dock-t'), l: n('--dock-l'), r: n('--dock-r'), b: n('--dock-b') }
}

/**
 * Where the top rail ends — left of the window's minimise / maximise / close, or of what the shell put at the end
 * of the title band (`data-dock-rail-end`: the tablet's PC pill) — and where the brand ends.
 */
function readRail(): { r: number; brand: number; f: Frame } {
  const brand = document.querySelector('.sd-brand')?.getBoundingClientRect()
  const end = document.querySelector('[data-dock-rail-end]')?.getBoundingClientRect()
  const wco = (navigator as Navigator & { windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect: () => DOMRect } }).windowControlsOverlay
  const area = wco?.visible ? wco.getTitlebarAreaRect() : null
  const f = readFrame()
  const controls = end && end.width > 0 ? Math.max(0, window.innerWidth - end.left) : area && area.width > 0 ? Math.max(0, window.innerWidth - area.right) : 140 + f.r
  return { r: Math.round(controls + RAIL_GAP), brand: Math.round(brand?.right ?? 98), f }
}

const sameFrame = (a: Frame, b: Frame): boolean => a.t === b.t && a.l === b.l && a.r === b.r && a.b === b.b

function useRail(): { r: number; brand: number; f: Frame } {
  const [rail, setRail] = useState({ r: 152, brand: 98, f: NO_FRAME })
  useLayoutEffect(() => {
    const read = (): void =>
      setRail((o) => {
        const n = readRail()
        return n.r === o.r && n.brand === o.brand && sameFrame(n.f, o.f) ? o : n
      })
    read()
    // The wordmark wipes in on launch: read it again once it has its width.
    const late = setTimeout(read, 1600)
    const wco = (navigator as Navigator & { windowControlsOverlay?: EventTarget }).windowControlsOverlay
    window.addEventListener('resize', read)
    wco?.addEventListener('geometrychange', read)
    // What ends the rail changes width (the tablet's PC pill: "Connecting…" → the PC's name).
    const end = document.querySelector('[data-dock-rail-end]')
    const ro = end ? new ResizeObserver(read) : undefined
    if (end) ro?.observe(end)
    return () => {
      clearTimeout(late)
      ro?.disconnect()
      window.removeEventListener('resize', read)
      wco?.removeEventListener('geometrychange', read)
    }
  }, [])
  return rail
}

/**
 * The toggle's centre runs along one path: up the left edge (its first `l1` px are the left rail; above that it
 * rises into the title bar), round the bend in the corner and along the top. `s` is the distance along it from the
 * bottom; on top, `pos` is the distance from the corner.
 */
interface Path {
  /** The side column's centre line. */
  sx: number
  /** The toggle's centre at the bottom of the left rail. */
  yb: number
  /** The top row's centre line. */
  ty: number
  /** The toggle's centre at the right end of the top rail. */
  xr: number
  l1: number
  /** Length of the straight run up the left edge. */
  sv: number
  /** Where the top rail starts: the corner. */
  sTop: number
  /** Room along the top (the corner to the right end). */
  room: number
  /** The first spot on top clear of the brand. */
  free: number
}

/** `band` = the title bar's height under the device's top inset (`f.t`). */
function makePath(band: number, railR: number, brandEnd: number, f: Frame): Path {
  const sx = f.l + EDGE + SIDE.cap / 2
  const yb = window.innerHeight - f.b - EDGE - SIDE.cap / 2
  const ty = f.t + TOP_Y + TOP.cap / 2
  const corner = sx + BEND
  const xr = Math.max(corner, window.innerWidth - railR - TOP.cap / 2)
  const sv = yb - (ty + BEND)
  return {
    sx,
    yb,
    ty,
    xr,
    l1: yb - (f.t + band + EDGE + SIDE.cap / 2),
    sv,
    sTop: sv + (Math.PI * BEND) / 2,
    room: xr - corner,
    free: clamp(brandEnd + TOP.cap / 2 - corner, 0, xr - corner)
  }
}

function pointAt(p: Path, s: number): { x: number; y: number } {
  if (s <= p.sv) return { x: p.sx, y: p.yb - Math.max(0, s) }
  if (s < p.sTop) {
    const th = Math.PI + (s - p.sv) / BEND
    return { x: p.sx + BEND + BEND * Math.cos(th), y: p.ty + BEND + BEND * Math.sin(th) }
  }
  return { x: p.sx + BEND + Math.min(s - p.sTop, p.room), y: p.ty }
}

/** The capsule's size along the path: the side's, easing to the title bar's on the way up into the corner. */
function sizeAt(p: Path, s: number): number {
  if (s <= p.l1) return SIDE.cap
  if (s >= p.sTop) return TOP.cap
  const t = (s - p.l1) / (p.sTop - p.l1)
  return SIDE.cap + (TOP.cap - SIDE.cap) * t * t * (3 - 2 * t)
}

/** The rail and spot a point of the path belongs to, and the toggle's lift there (the bend counts as the corner). */
function placeAt(p: Path, s: number): DockPlace & { lift: number } {
  if (s <= p.l1) {
    const l = clamp(s, 0, p.l1)
    return { edge: 'left', frac: p.l1 > 0 ? l / p.l1 : 0, lift: l }
  }
  const pos = clamp(s - p.sTop, 0, p.room)
  const frac = p.room > 0 ? pos / p.room : 0
  const opens = frac < 0.5 ? 'right' : 'left'
  return { edge: 'top', frac, opens, lift: opens === 'right' ? pos : p.room - pos }
}

/** Where the dock's layout puts the toggle's centre for a place. */
function naturalAt(p: Path, pl: DockPlace & { lift: number }): { x: number; y: number } {
  if (pl.edge === 'left') return { x: p.sx, y: p.yb - pl.lift }
  return { x: dirOf(pl) === 'left' ? p.xr - pl.lift : p.sx + BEND + pl.lift, y: p.ty }
}

/** Where a dock let go of comes to rest: on a rail, never on the way into the corner and never half over the brand. */
function settleS(p: Path, s: number): number {
  if (s <= p.l1) return Math.max(0, s)
  if (s < p.sTop) return s - p.l1 < p.sTop - s ? p.l1 : p.sTop
  const pos = Math.min(s - p.sTop, p.room)
  if (pos < p.free) return pos < p.free / 2 ? p.sTop : p.sTop + p.free
  return p.sTop + pos
}

/** A pointer cutting across the corner has to be this much nearer the other leg before the dock goes round. */
const STICK = 18

/** The point of the path nearest (x, y), staying on the leg `prev` is on unless the other is clearly nearer. */
function nearestS(p: Path, x: number, y: number, prev: number): number {
  const cx = p.sx + BEND
  const cy = p.ty + BEND
  // Up the side, with the bend…
  const vy = clamp(y, cy, p.yb)
  let side = { s: p.yb - vy, d: Math.hypot(x - p.sx, y - vy) }
  let th = Math.atan2(y - cy, x - cx)
  if (th < 0) th += Math.PI * 2
  if (th >= Math.PI && th <= Math.PI * 1.5) {
    const d = Math.hypot(x - (cx + BEND * Math.cos(th)), y - (cy + BEND * Math.sin(th)))
    if (d < side.d) side = { s: p.sv + BEND * (th - Math.PI), d }
  }
  // …or along the top.
  const tx = clamp(x, cx, p.xr)
  const top = { s: p.sTop + (tx - cx), d: Math.hypot(x - tx, y - p.ty) }
  if (prev >= p.sTop) return side.d + STICK < top.d ? side.s : top.s
  return top.d + STICK < side.d ? top.s : side.s
}

/** A spot on the top rail clear of the brand, or in the corner on it — for places not set by dragging (app tools). */
export function clearOfBrand(p: DockPlace): DockPlace {
  if (p.edge !== 'top' || p.frac <= 0) return { ...p, frac: Math.max(0, p.frac) }
  const rail = readRail()
  const path = makePath(TOP_BAND, rail.r, rail.brand + RAIL_GAP, rail.f)
  const s = settleS(path, path.sTop + clamp(p.frac, 0, 1) * path.room)
  return { edge: 'top', frac: path.room > 0 ? (s - path.sTop) / path.room : 0 }
}

/** While the dock is carried: whether it covers the brand, and whether it would land in the corner on it. */
const useDockLook = create<{ carrying: boolean; covered: boolean; logo: boolean }>(() => ({ carrying: false, covered: false, logo: false }))

/** On top, the title bar grows to hold the row (the page and floating windows sit below `--titlebar`). */
function useTitlebar(edge: DockEdge): void {
  useLayoutEffect(() => {
    if (edge !== 'top') return
    const root = document.documentElement
    root.style.setProperty('--titlebar', `calc(var(--dock-t, 0px) + ${TOP_BAND}px)`)
    return () => {
      root.style.removeProperty('--titlebar')
    }
  }, [edge])
}

// ─── Hover label ────────────────────────────────────────────────────────────
// One pill for the whole dock that glides between buttons. Kept in its own tiny store so hovering never re-renders
// the dock.

interface Tip {
  id: string
  label: string
  hint?: string
  /** A quiet second part ("drag to move"). */
  sub?: string
  active?: boolean
  /** Centre of the button, px from the dock's top left. */
  x: number
  y: number
  /** The dock's left edge in the window (keeps a pill under the top row inside it). */
  colLeft: number
}

let hideTimer: ReturnType<typeof setTimeout> | undefined

const useTip = create<{ tip: Tip | null; show: (t: Tip) => void; hide: (id?: string) => void }>((set, get) => ({
  tip: null,
  show: (tip) => {
    clearTimeout(hideTimer)
    set({ tip })
  },
  hide: (id) => {
    clearTimeout(hideTimer)
    // A short grace period lets the pill glide to the next button instead of blinking out between them.
    hideTimer = setTimeout(() => {
      if (!id || get().tip?.id === id) set({ tip: null })
    }, 70)
  }
}))

type TipInfo = Omit<Tip, 'x' | 'y' | 'colLeft'>

function tipHandlers(col: RefObject<HTMLElement | null>, info: TipInfo): Record<string, (e: React.SyntheticEvent<HTMLElement>) => void> {
  const show = (el: HTMLElement): void => {
    const c = col.current?.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (c) useTip.getState().show({ ...info, x: r.left + r.width / 2 - c.left, y: r.top + r.height / 2 - c.top, colLeft: c.left })
  }
  return {
    onPointerEnter: (e) => show(e.currentTarget),
    onPointerLeave: () => useTip.getState().hide(info.id),
    onFocus: (e) => {
      if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget)
    },
    onBlur: () => useTip.getState().hide(info.id)
  }
}

const tipSpring: Transition = { type: 'spring', stiffness: 520, damping: 34, mass: 0.7 }
const tipGlide: Transition = { type: 'spring', stiffness: 560, damping: 44 }

/** Beside the buttons on the side; under them on top. */
function DockTip({ edge }: { edge: DockEdge }): React.JSX.Element {
  const tip = useTip((s) => s.tip)
  const top = edge === 'top'
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    if (ref.current) setW(ref.current.offsetWidth)
  }, [tip?.label, tip?.sub, tip?.hint, edge])
  // Under the top row the pill is centred on its button, but never past the window's edges.
  const x = tip && top ? clamp(tip.x, w / 2 + 8 - tip.colLeft, window.innerWidth - 8 - tip.colLeft - w / 2) : 0
  return (
    <AnimatePresence>
      {tip && (
        <motion.div
          ref={ref}
          key={`tip-${edge}`}
          role="tooltip"
          className="sd-tip"
          data-active={tip.active ? 'true' : undefined}
          initial={top ? { opacity: 0, x, y: -8, scale: 0.92 } : { opacity: 0, x: -10, y: tip.y, scale: 0.92 }}
          animate={top ? { opacity: 1, x, y: 0, scale: 1 } : { opacity: 1, x: 0, y: tip.y, scale: 1 }}
          exit={top ? { opacity: 0, y: -6, scale: 0.95, transition: { duration: 0.14, ease } } : { opacity: 0, x: -8, scale: 0.95, transition: { duration: 0.14, ease } }}
          transition={top ? { y: tipSpring, scale: tipSpring, x: tipGlide, opacity: { duration: 0.14 } } : { x: tipSpring, scale: tipSpring, y: tipGlide, opacity: { duration: 0.14 } }}
          style={{ transformOrigin: top ? 'center top' : 'left center' }}
        >
          {tip.label}
          {tip.sub && <span className="sd-tip-sub">{tip.sub}</span>}
          {tip.hint && <kbd>{tip.hint}</kbd>}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

// ─── Pop-out choreography ───────────────────────────────────────────────────

// Exported for the phone app's navigation (`mobile/src/shell/MoreDock.tsx`), which pops its menu out of the same
// toggle with the same wave.

export interface SlotPos {
  /** Offset from the slot's centre to the toggle's centre along `axis` (px): where it flies from / back to. */
  d: number
  /** Order from the toggle (0 = nearest), for the stagger. */
  k: number
  /** The axis the dock unfolds along (default y: a column). */
  axis?: 'x' | 'y'
}

/** The unfold spring, shared by the buttons' travel and the well's opening so the capsule rides with them. */
export const UNFOLD = { type: 'spring', stiffness: 250, damping: 26, mass: 1 } as const
const SLIDE = { type: 'spring', stiffness: 420, damping: 36 } as const
/** Folding back: quick off the mark, all together (the well uses it too). */
export const FOLD = { duration: 0.3, ease: [0.36, 0, 0.2, 1] } as const
/** A carried dock following the pointer along its path (round the corner too, when the pointer cuts across it). */
const FOLLOW = { type: 'spring', stiffness: 700, damping: 52, restDelta: 0.3, restSpeed: 2 } as const

/** The toggle's squash-and-bounce when it's pressed (open / closed). */
export const TOGGLE_BOUNCE = {
  variants: { open: { scale: [null, 0.88, 1.05, 1] }, closed: { scale: [null, 0.86, 1.04, 1] } } as Variants,
  transition: { duration: 0.5, times: [0, 0.18, 0.55, 1], ease: 'easeOut' } as Transition
}

export const slotVariants: Variants = {
  // Closing: everything is sucked back into the toggle at once, shrinking and fading on the way.
  hidden: ({ d, axis = 'y' }: SlotPos) => ({
    x: axis === 'x' ? d : 0,
    y: axis === 'y' ? d : 0,
    scale: 0.3,
    opacity: 0,
    transition: {
      x: FOLD,
      y: FOLD,
      scale: FOLD,
      opacity: { duration: 0.16, delay: 0.1 }
    }
  }),
  // Opening: the stack unfolds out of the toggle like an accordion (all together, so nothing passes through
  // anything), and a wave of pops runs along it: nearest first, each springing from small to full size with a little
  // overshoot.
  shown: ({ k }: SlotPos) => ({
    x: 0,
    y: 0,
    scale: 1,
    opacity: 1,
    transition: {
      x: { ...UNFOLD, delay: k * 0.005 },
      y: { ...UNFOLD, delay: k * 0.005 },
      scale: { type: 'spring', stiffness: 520, damping: 16, mass: 0.8, delay: 0.02 + Math.min(k * 0.018, 0.27) },
      opacity: { duration: 0.12, delay: k * 0.005 }
    }
  })
}

function Slot({ pos, open, appear, children, divider }: { pos: SlotPos; open: boolean; appear: boolean; children?: ReactNode; divider?: boolean }): React.JSX.Element {
  return (
    <motion.div
      className={divider ? 'sd-divider' : 'sd-slot'}
      custom={pos}
      variants={slotVariants}
      // First paint: already in place. A button added later (the update notice) pops out of the toggle.
      initial={appear ? 'hidden' : false}
      animate={open ? 'shown' : 'hidden'}
      exit="hidden"
      // A button joining or leaving while open (the update notice, "More" on a short window) slides the others.
      layout="position"
      transition={{ layout: SLIDE }}
      style={{ willChange: 'transform' }}
    >
      {children}
    </motion.div>
  )
}

// ─── Entries ────────────────────────────────────────────────────────────────

type Entry =
  | { kind: 'divider'; key: string }
  | {
      kind: 'button'
      key: string
      label: string
      hint?: string
      icon: ReactNode
      active?: boolean
      tone?: 'accent'
      led?: 'online' | 'warn' | 'offline' | 'accent'
      avatar?: boolean
      expanded?: boolean
      trigger?: RefObject<HTMLButtonElement | null>
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
    }

/** Length a stack of buttons and dividers takes inside the capsule. */
function stackLength(buttons: number, dividers: number, g: Geo): number {
  return g.pad * 2 + buttons * g.btn + dividers * g.div + (buttons + dividers - 1) * g.gap
}

/**
 * Each slot's offset from the toggle, walking away from it. The entries always read in the same order (top to
 * bottom, left to right) and the toggle sits at the end they unfold away from: after them in a column or a row
 * that opens to the left, before them in one that opens to the right.
 */
function positions(entries: Entry[], dir: Dir, g: Geo): SlotPos[] {
  const out: SlotPos[] = []
  const axis = dir === 'up' ? 'y' : 'x'
  const sign = dir === 'right' ? -1 : 1
  const n = entries.length
  let edge = g.btn / 2
  for (let k = 0; k < n; k++) {
    const i = dir === 'right' ? k : n - 1 - k
    const len = entries[i].kind === 'divider' ? g.div : g.btn
    edge += g.gap
    out[i] = { d: sign * (edge + len / 2), k, axis }
    edge += len
  }
  return out
}

function useSize(ref: RefObject<HTMLElement | null>, dep: unknown): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const read = (): void => setSize((o) => (o.w === el.clientWidth && o.h === el.clientHeight ? o : { w: el.clientWidth, h: el.clientHeight }))
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, dep])
  return size
}

type Fly = 'chats' | 'more' | null

/** Distance past which a press on the dock becomes a drag (px). */
const DRAG_FROM = 5

export function Dock({ onSearch, extraNav = [] }: { onSearch: () => void; extraNav?: NavDef[] }): React.JSX.Element {
  const open = useDockOpen((s) => s.open)
  const onToggle = useDockOpen((s) => s.toggle)
  const storedEdge = useDockPlace((s) => s.edge)
  const storedFrac = useDockPlace((s) => s.frac)
  const storedOpens = useDockPlace((s) => s.opens)
  // While it's carried: the rail and spot it's on (the store only learns where it was put on release).
  const [live, setLive] = useState<DockPlace | null>(null)
  const [carried, setCarried] = useState(false)
  const place: DockPlace = live ?? { edge: storedEdge, frac: storedFrac, opens: storedOpens }
  const edge = place.edge
  const dir = dirOf(place)
  const g = geoOf(edge)
  const rail = useRail()
  useTitlebar(storedEdge)
  const look = useDockLook()
  // In the corner the unicorn is the toggle (while it's carried: when it would land there).
  const parked = !look.carrying && isCorner(place)
  const logo = look.carrying ? look.logo : parked
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const settings = useAppSettings()
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId)
  const avatarNsfw = useAssetNsfw(avatar)
  const comfy = useComfyStatus()
  const update = useUpdateReady()
  const col = useRef<HTMLElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const chatsBtn = useRef<HTMLButtonElement>(null)
  const moreBtn = useRef<HTMLButtonElement>(null)
  const size = useSize(col, edge)
  const avail = edge === 'top' ? size.w : size.h
  const unfolded = open && !carried
  const [fly, setFly] = useState<Fly>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    mountedDocks++
    return () => {
      mountedDocks--
    }
  }, [])

  // Menus close when the page changes or the dock folds away.
  useEffect(() => setFly(null), [pathname])
  useEffect(() => {
    if (!unfolded) {
      setFly(null)
      // Folded buttons lose their label; the toggle keeps its own (now "Expand").
      const tip = useTip.getState().tip
      if (tip && tip.id !== 'toggle') useTip.getState().hide(tip.id)
    }
  }, [unfolded])

  const closeFly = useCallback(() => setFly(null), [])
  const go = (to: string) => () => navigate(to)
  const toggleFly = (which: Exclude<Fly, null>) => () => {
    useTip.getState().hide()
    setFly((f) => (f === which ? null : which))
  }

  const secondary = [...NAV_MORE, ...extraNav]
  const utilities: Entry[] = [
    { kind: 'button', key: 'search', label: 'Search', hint: 'Ctrl K', icon: <Search />, onClick: () => onSearch() },
    {
      kind: 'button',
      key: 'chats',
      label: 'Chats',
      icon: <MessagesSquare />,
      active: fly === 'chats' || pathname.startsWith('/chat/'),
      expanded: fly === 'chats',
      trigger: chatsBtn,
      onClick: toggleFly('chats')
    },
    {
      kind: 'button',
      key: 'comfy',
      label: comfy.label,
      icon: <Cpu />,
      led: comfy.state,
      active: pathname === '/settings' && search.includes('tab=gpus'),
      onClick: go('/settings?tab=gpus')
    },
    // The PC's own update (a tablet's app updates from its banner instead).
    ...(update.show && !isPhone
      ? [
          {
            kind: 'button' as const,
            key: 'update',
            label: `Restart to update${update.version ? ` · ${update.version}` : ''}`,
            icon: <RotateCw />,
            tone: 'accent' as const,
            led: 'accent' as const,
            onClick: () => void update.install()
          }
        ]
      : []),
    {
      kind: 'button',
      key: 'profile',
      label: settings?.userName ? `${settings.userName} · Settings` : 'Settings',
      icon: null,
      avatar: true,
      active: pathname === '/settings' && !search.includes('tab=gpus'),
      onClick: go('/settings')
    }
  ]
  const navEntry = (n: NavDef): Entry => ({ kind: 'button', key: n.to, label: n.label, icon: n.icon, active: isNavActive(n, pathname), onClick: go(n.to) })

  // On top, the stretch by the brand stays clear — unless the dock sits in the corner, in the brand's place.
  const corner = isCorner(place)
  const reserve = edge === 'top' && !corner ? Math.min(avail, Math.max(0, rail.brand + RAIL_GAP - rail.f.l - CORNER_L)) : 0
  const fit = avail - reserve

  // Fit: everything → secondary pages folded into "More" → the stack scrolls.
  const nUtil = utilities.length
  const full = stackLength(NAV.length + secondary.length + nUtil + 1, 2, g)
  const folded = stackLength(NAV.length + 1 + nUtil + 1, 2, g)
  const mode = !avail || full <= fit ? 'full' : folded <= fit ? 'more' : 'scroll'
  const entries: Entry[] = [
    ...NAV.map(navEntry),
    { kind: 'divider', key: 'div-1' },
    ...(mode === 'full'
      ? secondary.map(navEntry)
      : [
          {
            kind: 'button' as const,
            key: 'more',
            label: 'More',
            icon: <Ellipsis />,
            active: fly === 'more' || secondary.some((n) => isNavActive(n, pathname)),
            expanded: fly === 'more',
            trigger: moreBtn,
            onClick: toggleFly('more')
          }
        ]),
    { kind: 'divider', key: 'div-2' },
    ...utilities
  ]
  const pos = positions(entries, dir, g)
  const stackLen = Math.min(mode === 'full' ? full : folded, avail ? fit : Infinity)

  // Scrolling stack: start at the end where the toggle is.
  useLayoutEffect(() => {
    const el = scroller.current
    if (mode !== 'scroll' || !unfolded || !el) return
    if (dir === 'up') el.scrollTop = el.scrollHeight
    else el.scrollLeft = dir === 'right' ? 0 : el.scrollWidth
  }, [mode, unfolded, dir])

  // ── Where the capsule is: its visible length and how far the toggle sits from the end of the rail it unfolds
  // away from (motion values, so the well and the buttons move in the same frame without re-rendering the dock).
  // Open, the stack needs more room, so the toggle may sit nearer that end than where it was put; folded, it goes
  // back there.
  const span = unfolded ? stackLen : g.cap
  const room = Math.max(0, avail - g.cap)
  const restLift = (dir === 'left' ? 1 - place.frac : place.frac) * room
  const lo = dir === 'right' ? Math.min(reserve, room) : 0
  const liftTarget = clamp(restLift, lo, (dir === 'left' ? fit : avail) - span)
  const shown = useMotionValue(span)
  const lift = useMotionValue(liftTarget)
  // Where a carried dock is along its path.
  const pathS = useMotionValue(0)
  const dragging = useRef(false)
  // A carried dock coming to rest where it was let go.
  const settling = useRef(false)
  // Until the dock has been measured once, everything takes its place without animating.
  const settled = useRef(false)
  const lastEdge = useRef(edge)

  useLayoutEffect(() => {
    // Moved to the other rail: the capsule's size there, at once (it arrives folded).
    if (!settled.current || lastEdge.current !== edge) {
      lastEdge.current = edge
      shown.set(span)
      return
    }
    const a = animate(shown, span, unfolded ? UNFOLD : FOLD)
    return () => a.stop()
  }, [span, unfolded, shown, edge])

  useLayoutEffect(() => {
    if (dragging.current) return
    if (!settled.current) {
      lift.set(liftTarget)
      return
    }
    const a = animate(lift, liftTarget, unfolded ? UNFOLD : FOLD)
    return () => a.stop()
  }, [liftTarget, unfolded, lift])

  // After the effects above have placed everything for the first measured dock.
  useEffect(() => {
    if (avail) settled.current = true
  }, [avail])

  // ── Move the dock: press anywhere on it and drag (a press that doesn't travel stays a click). An open dock on
  // the left slides up and down as it is; otherwise it's carried folded along the path — up the left edge, round
  // the corner over the unicorn, along the title bar — easing to each rail's size on the way, and comes to rest
  // where it's let go (on the brand = in the corner, wearing the unicorn; never half over it), unfolding there.
  const onPointerDown = (e: React.PointerEvent<HTMLElement>): void => {
    if (e.button !== 0 || settling.current || !(e.target instanceof Element) || e.target.closest('.sd-fly, .sd-tip')) return
    if (!e.target.closest('.sd-well, .sd-btn, .sd-scroll')) return
    const pointer = e.pointerId
    const sx = e.clientX
    const sy = e.clientY
    const start = place
    const startDir = dir
    const startOpen = unfolded
    const from = lift.get()
    const max = Math.max(0, avail - shown.get())
    const band = storedEdge === 'top' ? TOP_BAND : BASE_BAND
    const brand = document.querySelector('.sd-brand')?.getBoundingClientRect() ?? null
    // Read now: a tablet's keyboard moves the bottom without resizing the window.
    const f = readFrame()
    const path = makePath(band, rail.r, brand ? brand.right + RAIL_GAP : 0, f)
    // The toggle's place on the path as it sits now.
    const sOf = (l: number): number => (start.edge === 'left' ? l : path.sTop + (startDir === 'left' ? path.room - l : l))
    const at = pointAt(path, sOf(from))
    // Where on the capsule it was taken: kept while it's carried (at most half a capsule off the toggle's centre).
    const half = g.cap / 2
    const off = { x: clamp(at.x - sx, -half, half), y: clamp(at.y - sy, -half, half) }
    let moved = false
    let carrying = false
    let target = sOf(from)
    let cur: DockPlace = start
    let unsub: (() => void) | undefined

    // Lay the dock out for a point of the path: its rail and spot (a new rail or direction re-renders it), and a
    // transform that puts the toggle exactly on the path at its size there — between the rails' own layouts.
    const render = (s: number): void => {
      const pl = placeAt(path, s)
      if (pl.edge !== cur.edge || dirOf(pl) !== dirOf(cur)) {
        cur = pl
        flushSync(() => setLive({ edge: pl.edge, frac: pl.frac, opens: pl.opens }))
      } else cur = pl
      lift.set(pl.lift)
      const pt = pointAt(path, s)
      const nat = naturalAt(path, pl)
      const size = sizeAt(path, s)
      const el = col.current
      if (el) {
        el.style.transformOrigin = `${nat.x - f.l - (pl.edge === 'top' ? CORNER_L : EDGE)}px ${nat.y - f.t - (pl.edge === 'top' ? TOP_Y : band + EDGE)}px`
        el.style.transform = `translate(${pt.x - nat.x}px, ${pt.y - nat.y}px) scale(${size / geoOf(pl.edge).cap})`
      }
      // The brand gives way while the dock is over it; let go there, it lands in the corner wearing the unicorn.
      const covered = !!brand && pt.x - size / 2 < brand.right + 4 && pt.y - size / 2 < brand.bottom
      const logoNow = s > path.l1 && settleS(path, s) === path.sTop
      const l = useDockLook.getState()
      if (!l.carrying || l.covered !== covered || l.logo !== logoNow) useDockLook.setState({ carrying: true, covered, logo: logoNow })
    }

    const commit = (goal: number): void => {
      render(goal)
      unsub?.()
      const el = col.current
      if (el) {
        el.style.transform = ''
        el.style.transformOrigin = ''
      }
      const pl = placeAt(path, goal)
      // On the left, as a share of the room under the title bar it will have there (nothing moves as the page settles).
      const l1 = path.yb - (f.t + BASE_BAND + EDGE + SIDE.cap / 2)
      useDockPlace.getState().set(pl.edge === 'left' ? { edge: 'left', frac: l1 > 0 ? goal / l1 : 0 } : { edge: 'top', frac: pl.frac, opens: pl.opens })
      useDockLook.setState({ carrying: false, covered: false, logo: false })
      setLive(null)
      setCarried(false)
      settling.current = false
      dragging.current = false
    }

    const move = (ev: PointerEvent): void => {
      if (!moved) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < DRAG_FROM) return
        moved = true
        dragging.current = true
        lift.stop()
        setFly(null)
        useTip.getState().hide()
        document.documentElement.dataset.dockDrag = 'true'
        // Keep the pointer while it's dragged, even off the window (only now: captured from the press, the click
        // would go to the dock instead of the button).
        try {
          col.current?.setPointerCapture(pointer)
        } catch {
          // Pointer already gone: the window listeners still see the rest.
        }
      }
      target = nearestS(path, ev.clientX + off.x, ev.clientY + off.y, target)
      if (!carrying && startOpen && start.edge === 'left' && target <= path.l1) {
        // An open dock slides along the left edge as it is, held by the button it was taken by.
        lift.set(clamp(from + sy - ev.clientY, 0, max))
        return
      }
      if (!carrying) {
        carrying = true
        setCarried(true)
        const s0 = sOf(lift.get())
        pathS.jump(s0)
        unsub = pathS.on('change', render)
        render(s0)
      }
      animate(pathS, target, FOLLOW)
    }

    const end = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      if (!moved) return
      delete document.documentElement.dataset.dockDrag
      // The click that ends a drag isn't a press on whatever button it started on.
      const swallow = (ev: MouseEvent): void => {
        ev.stopPropagation()
        ev.preventDefault()
      }
      window.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
      if (!carrying) {
        // Slid along the left edge: remember the spot as a share of the room a folded dock has there.
        useDockPlace.getState().set({ edge: 'left', frac: lift.get() / Math.max(1, avail - SIDE.cap) })
        dragging.current = false
        return
      }
      const goal = settleS(path, target)
      settling.current = true
      animate(pathS, goal, { ...FOLLOW, onComplete: () => commit(goal) })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  const negLift = useTransform(lift, (l) => -l)
  const stackStyle = dir === 'up' ? { x: 0, y: negLift } : dir === 'right' ? { x: lift, y: 0 } : { x: negLift, y: 0 }
  const scrollStyle = mode !== 'scroll' ? undefined : dir === 'up' ? { maxHeight: avail - g.pad * 2 - g.btn - g.gap } : { maxWidth: avail - g.pad * 2 - g.btn - g.gap }

  return (
    <MotionConfig reducedMotion="user">
      <nav
        ref={col}
        aria-label="Main navigation"
        className="sd-col"
        data-edge={edge}
        data-dir={dir}
        style={edge === 'top' ? { left: rail.f.l + CORNER_L, right: rail.r } : undefined}
        onPointerDown={onPointerDown}
      >
        <DockStyles />
        {avail > 0 && <Well key={dir} dir={dir} avail={avail} cap={g.cap} shown={shown} lift={lift} />}
        <motion.div className="sd-stack" style={stackStyle}>
          {/* Always mounted (folded into the toggle and inert while closed), so opening only animates. A new
              direction lays the buttons out afresh (it only changes while the dock is folded). */}
          <div key={dir} ref={scroller} className="sd-scroll" inert={!unfolded} data-scroll={mode === 'scroll' ? 'true' : undefined} style={scrollStyle}>
            <AnimatePresence initial={false}>
              {entries.map((e, i) => (
                <Slot key={e.key} pos={pos[i]} open={unfolded} divider={e.kind === 'divider'} appear={mounted.current}>
                  {e.kind === 'button' && <DockButton entry={e} col={col} avatarSize={g.btn - 8} avatarSrc={avatar ? fileUrl(avatar.path) : undefined} avatarBlur={avatarNsfw.blur} userName={settings?.userName} />}
                </Slot>
              ))}
            </AnimatePresence>
          </div>
          <Toggle open={open} unfolded={unfolded} logo={logo} parked={parked} onToggle={onToggle} col={col} />
        </motion.div>
        <DockTip edge={edge} />
        <Flyout open={fly === 'chats'} trigger={chatsBtn} col={col} edge={edge} label="Chats" onClose={closeFly}>
          <div className="flex items-center justify-between px-4 pt-3.5 pb-2">
            <span className="label-caps">Chats</span>
            <Button
              size="sm"
              icon={<Plus className="size-3.5" />}
              className="rounded-full"
              onClick={() => {
                setFly(null)
                navigate('/')
              }}
            >
              New chat
            </Button>
          </div>
          <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            <ChatList renamable onOpen={() => setFly(null)} />
          </div>
        </Flyout>
        <Flyout open={fly === 'more'} trigger={moreBtn} col={col} edge={edge} label="More" onClose={closeFly}>
          <div className="px-4 pt-3.5 pb-1.5">
            <span className="label-caps">More</span>
          </div>
          <div className="flex flex-col gap-0.5 px-2 pb-2">
            {secondary.map((n) => (
              <button
                key={n.to}
                className="sd-row"
                data-active={isNavActive(n, pathname) ? 'true' : undefined}
                onClick={() => {
                  setFly(null)
                  navigate(n.to)
                }}
              >
                <span>{n.icon}</span>
                {n.label}
              </button>
            ))}
          </div>
        </Flyout>
      </nav>
    </MotionConfig>
  )
}

/**
 * The recessed well behind the buttons: as long as the rail, clipped to what the stack needs and moved with the
 * dock's lift. Driven from the same frame loop as the buttons (not a compositor animation) so the capsule and the
 * buttons stay in step. The clip is also what can be grabbed to move the dock.
 *
 * Inside it, the underglow: accent light pooling at the bottom of the well and fading out on its way up behind
 * the buttons. In a column it is as tall as the rail and scaled to the length the well shows, so it grows out of the
 * toggle and folds back into it with the capsule (a transform and a fade; the well's clip keeps it inside the
 * outline); in a row it lies along the whole capsule.
 *
 * On the top rail the title bar around the dock moves the window, so the capsule carries a no-drag box of its own
 * size (the clip doesn't shape that region).
 */
function Well({ dir, avail, cap, shown, lift }: { dir: Dir; avail: number; cap: number; shown: MotionValue<number>; lift: MotionValue<number> }): React.JSX.Element {
  const column = useMotionValue(avail)
  useLayoutEffect(() => column.set(avail), [avail, column])
  const round = cap / 2
  const clipPath = useTransform([shown, column], ([h, a]: number[]) => {
    const cut = Math.max(0, a - h)
    return dir === 'up' ? `inset(${cut}px 0px 0px 0px round ${round}px)` : dir === 'right' ? `inset(0px ${cut}px 0px 0px round ${round}px)` : `inset(0px 0px 0px ${cut}px round ${round}px)`
  })
  const shift = useTransform(lift, (l) => (dir === 'right' ? l : -l))
  const glowScale = useTransform([shown, column], ([h, a]: number[]) => (dir !== 'up' ? 1 : a > 0 ? Math.min(1, h / a) : 0))
  // Folded around the toggle the pool is a touch dimmer.
  const glowOpacity = useTransform(shown, [cap, cap * 3], [0.8, 1])
  const hitLeft = useTransform([shown, column, lift], ([h, a, l]: number[]) => (dir === 'right' ? l : a - l - h))
  return (
    <>
      <motion.div aria-hidden className="sd-well" style={dir === 'up' ? { clipPath, x: 0, y: shift } : { clipPath, x: shift, y: 0 }}>
        <motion.div className="sd-glow" style={{ scaleY: glowScale, opacity: glowOpacity }} />
      </motion.div>
      {dir !== 'up' && <motion.div aria-hidden className="sd-hit" style={{ left: hitLeft, width: shown }} />}
    </>
  )
}

function DockButton({
  entry,
  col,
  avatarSize,
  avatarSrc,
  avatarBlur,
  userName
}: {
  entry: Extract<Entry, { kind: 'button' }>
  col: RefObject<HTMLElement | null>
  avatarSize: number
  avatarSrc?: string
  avatarBlur?: boolean
  userName?: string
}): React.JSX.Element {
  const e = entry
  return (
    <button
      ref={e.trigger}
      type="button"
      aria-label={e.label}
      aria-current={e.active && !e.trigger ? 'page' : undefined}
      aria-expanded={e.trigger ? !!e.expanded : undefined}
      aria-haspopup={e.trigger ? 'dialog' : undefined}
      data-active={e.active ? 'true' : undefined}
      data-tone={e.tone}
      className={e.avatar ? 'sd-btn sd-avatar' : 'sd-btn'}
      onClick={e.onClick}
      {...tipHandlers(col, { id: e.key, label: e.label, hint: e.hint, active: e.active })}
    >
      {e.avatar ? <Avatar src={avatarSrc} name={userName} size={avatarSize} blur={avatarBlur} /> : e.icon}
      {e.led && <span className="sd-led" data-state={e.led} />}
    </button>
  )
}

function Toggle({
  open,
  unfolded,
  logo,
  parked,
  onToggle,
  col
}: {
  open: boolean
  /** What shows: a carried dock is folded even while it's set open. */
  unfolded: boolean
  /** The unicorn is the toggle: it's in the corner (or, carried, would land there). */
  logo: boolean
  /** It sits in the corner, in the brand's place. */
  parked: boolean
  onToggle: () => void
  col: RefObject<HTMLElement | null>
}): React.JSX.Element {
  const label = open ? 'Collapse' : 'Expand'
  // The label under the pointer follows the state it now toggles to.
  useEffect(() => {
    const t = useTip.getState().tip
    if (t?.id === 'toggle') useTip.getState().show({ ...t, label })
  }, [label])
  // In the corner, in the brand's place, the unicorn is the toggle, open or folded. It ripples in — the brand's own
  // reveal — whenever it lands there (and on launch when it's there already, like the brand would).
  const face = logo ? 'logo' : 'rings'
  const [ripple, setRipple] = useState(() => (parked ? 0 : -1))
  const wasParked = useRef(parked)
  useEffect(() => {
    if (parked && !wasParked.current) setRipple((n) => Math.max(1, n + 1))
    wasParked.current = parked
  }, [parked])
  return (
    <motion.div className="sd-slot" initial={false} animate={unfolded ? 'open' : 'closed'} variants={TOGGLE_BOUNCE.variants} transition={TOGGLE_BOUNCE.transition}>
      <button
        type="button"
        className="sd-btn sd-toggle"
        data-face={face}
        aria-label={open ? 'Collapse navigation' : 'Expand navigation'}
        aria-expanded={open}
        onClick={onToggle}
        {...tipHandlers(col, { id: 'toggle', label, sub: 'drag to move', hint: 'Ctrl B' })}
      >
        <AnimatePresence initial={false}>
          <motion.span
            key={face}
            className="sd-face"
            initial={{ opacity: 0, scale: 0.5, rotate: face === 'logo' ? -35 : 35 }}
            animate={{ opacity: 1, scale: 1, rotate: 0 }}
            exit={{ opacity: 0, scale: 0.5, transition: { duration: 0.16, ease } }}
            transition={{ type: 'spring', stiffness: 420, damping: 24 }}
          >
            {face === 'logo' ? parked && ripple >= 0 ? <RippleMark key={ripple} size={20} run={ripple} lead={ripple === 0 ? 0.4 : 0} /> : <LogoMark size={20} /> : <DockToggleIcon open={unfolded} />}
          </motion.span>
        </AnimatePresence>
      </button>
    </motion.div>
  )
}

// ─── Flyout ─────────────────────────────────────────────────────────────────

const FLY_W = 290

function Flyout({
  open,
  trigger,
  col,
  edge,
  label,
  onClose,
  children
}: {
  open: boolean
  trigger: RefObject<HTMLButtonElement | null>
  col: RefObject<HTMLElement | null>
  edge: DockEdge
  label: string
  onClose: () => void
  children: ReactNode
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ bottom?: number; top?: number; left?: number; max: number }>({ bottom: 0, max: 400 })

  // Open beside the button: growing upwards from its bottom edge, or downwards from its top when there's no room.
  // On the top rail it drops down under the button.
  useLayoutEffect(() => {
    if (!open) return
    const c = col.current?.getBoundingClientRect()
    const t = trigger.current?.getBoundingClientRect()
    if (!c || !t) return
    if (edge === 'top') {
      const left = clamp(t.left + t.width / 2 - FLY_W / 2, 8, window.innerWidth - FLY_W - 8) - c.left
      setPlace({ top: c.height + 10, left, max: window.innerHeight - c.bottom - 18 })
      return
    }
    const above = t.bottom - c.top
    if (above >= 260) setPlace({ bottom: c.bottom - t.bottom, max: above })
    else setPlace({ top: t.top - c.top, max: c.bottom - t.top })
  }, [open, col, trigger, edge])

  const close = useCallback(
    (refocus: boolean) => {
      onClose()
      if (refocus) trigger.current?.focus()
    },
    [onClose, trigger]
  )

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close(true)
      }
    }
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node
      if (ref.current?.contains(t) || trigger.current?.contains(t)) return
      close(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown, true)
    }
  }, [open, close, trigger])

  // Opened from the keyboard: move focus inside.
  useEffect(() => {
    if (!open || !trigger.current?.matches(':focus-visible')) return
    const id = requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('a, button, input')?.focus())
    return () => cancelAnimationFrame(id)
  }, [open, trigger])

  const down = edge === 'top'
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={ref}
          role="dialog"
          aria-label={label}
          className="sd-fly glass-strong shadow-[var(--shadow-pop)]"
          style={{
            bottom: place.bottom,
            top: place.top,
            left: place.left,
            maxHeight: Math.min(place.max, 560),
            transformOrigin: down ? 'center top' : place.top !== undefined ? 'left top' : 'left bottom'
          }}
          initial={down ? { opacity: 0, y: -10, scale: 0.94 } : { opacity: 0, x: -12, scale: 0.94 }}
          animate={{ opacity: 1, x: 0, y: 0, scale: 1, transition: springSoft }}
          exit={down ? { opacity: 0, y: -8, scale: 0.96, transition: { duration: 0.16, ease } } : { opacity: 0, x: -8, scale: 0.96, transition: { duration: 0.16, ease } }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

// ─── Brand ──────────────────────────────────────────────────────────────────

/**
 * The Stitch mark + wordmark in the title bar, above the dock (or beside it, when the dock is on top). It gives way
 * while the dock is carried over it, and while the dock sits in the corner in its place.
 */
export function DockBrand({ intro = true, launchTarget }: { intro?: boolean; launchTarget?: boolean } = {}): React.JSX.Element {
  const navigate = useNavigate()
  const covered = useDockLook((s) => (s.carrying ? s.covered : null))
  const parked = useDockPlace((s) => isCorner(s))
  const hidden = covered ?? parked
  return (
    <motion.button
      type="button"
      onClick={() => navigate('/')}
      aria-label="Stitch home"
      // The phone app's launch animation lands its logo here on tablets (`mobile/src/shell/launch.tsx`).
      data-launch-target={launchTarget || undefined}
      aria-hidden={hidden || undefined}
      tabIndex={hidden ? -1 : undefined}
      className="sd-brand rounded-xl outline-none"
      initial={false}
      animate={{ opacity: hidden ? 0 : 1, scale: hidden ? 0.9 : 1, filter: hidden ? 'blur(4px)' : 'blur(0px)' }}
      transition={{ duration: 0.22, ease }}
      style={{ pointerEvents: hidden ? 'none' : undefined, transformOrigin: 'left center' }}
    >
      {/* Ripples in on launch (the reference's logo reveal); hovering it plays the ripple again. */}
      <LogoReveal size={24} wordHeight={14} gap={8} intro={intro} />
    </motion.button>
  )
}
