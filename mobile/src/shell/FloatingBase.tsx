// The phone's base when it floats (`base.ts`): the rings toggle as a clay button, dragged off the tab bar to wherever
// suits the thumb. A tap blooms the pages behind it (the More column's, `useMoreEntries`) into a radial menu around
// it: a frosted milled disc grows out of the base with the underglow at its heart, and the caps swirl out onto their
// rings, nearest first, each springing to size; they swirl back into the base when it closes. The rings fan out over
// the room there is — all the way round in the middle of the screen, a half by an edge, a quarter in a corner, and a
// second or third ring when the arc is short. Dragged, it follows the finger; let go over the tab bar it flies into
// its slot and docks (the tab bar's toggle then opens the column as always).
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useReducedMotion, useTransform, type Variants } from 'motion/react'
import { FOLD, TOGGLE_BOUNCE, UNFOLD } from '@/components/shell/dock'
import { DockToggleIcon } from '@/components/shell/dock-icons'
import { Avatar } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { BASE, clampFloat, pressBase, useBase } from './base'
import { useMoreEntries, type MoreEntry } from './MoreDock'
import { inMore } from './nav'
import { pushBack } from './back'
import { tap } from './haptics'

/** A cap in the radial menu, the room its label takes under it, and the distance between neighbours on a ring. */
const CAP = 46
const LABEL = 20
const SPACING = 86
/** The first ring's radius (px from the base's centre), how much a ring may grow to take every cap that's left,
 *  the gap to the next ring, and at most this many rings. */
const RING = 104
const GROW = 56
const RING_GAP = 78
const MAX_RINGS = 3
/** Flying into the tab bar's slot. */
const LAND = { type: 'spring', stiffness: 520, damping: 40 } as const

interface Spot {
  x: number
  y: number
  /** Order out of the base (0 = first), for the stagger. */
  k: number
}

type Box = { left: number; right: number; top: number; bottom: number }

/** The safe part of the screen a radial cap (and its label) must stay inside. */
function screenBox(): Box {
  const css = (n: string): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n)) || 0
  return { left: css('--sal') + 6, right: window.innerWidth - css('--sar') - 6, top: css('--sat') + 6, bottom: window.innerHeight - css('--sab') - 6 }
}

/**
 * Where `n` caps go around a base at (cx, cy): ring by ring from the inside, each over the longest run of directions
 * where a cap fits on screen, as close together as their labels allow and centred on that run (towards the open
 * space). A ring grows a little when that lets it take every cap that's left, so a base in open space gets one
 * even ring. Offsets from the base's centre; `reach` = the outermost ring used.
 */
function radialLayout(n: number, cx: number, cy: number, box: Box): { spots: Spot[]; reach: number } {
  const STEP = (3 * Math.PI) / 180
  const N = Math.round((2 * Math.PI) / STEP)
  const fits = (r: number, th: number): boolean => {
    const x = cx + r * Math.cos(th)
    const y = cy + r * Math.sin(th)
    return x - 40 >= box.left && x + 40 <= box.right && y - CAP / 2 >= box.top && y + CAP / 2 + LABEL <= box.bottom
  }
  // The longest run of directions on a ring where a cap fits, and how many caps it holds.
  const arc = (r: number): { start: number; span: number; full: boolean; room: number } => {
    const ok = Array.from({ length: N }, (_, i) => fits(r, i * STEP))
    let best = { start: 0, len: 0 }
    if (ok.every(Boolean)) best = { start: 0, len: N }
    else
      for (let i = 0; i < N; i++) {
        if (!ok[i] || ok[(i - 1 + N) % N]) continue
        let len = 0
        while (len < N && ok[(i + len) % N]) len++
        if (len > best.len) best = { start: i, len }
      }
    const full = best.len === N
    const span = full ? 2 * Math.PI : Math.max(0, (best.len - 1) * STEP)
    const room = !best.len ? 0 : full ? Math.floor((2 * Math.PI * r) / SPACING) : Math.floor((span * r) / SPACING) + 1
    return { start: best.start * STEP, span, full, room }
  }
  const spots: Spot[] = []
  let reach = RING
  let base = RING
  for (let ring = 0; ring < MAX_RINGS && spots.length < n; ring++) {
    const left = n - spots.length
    let r = base
    let a = arc(r)
    for (let g = 6; a.room < left && g <= GROW; g += 6) {
      const b = arc(base + g)
      if (b.room > a.room) {
        r = base + g
        a = b
      }
    }
    // The last ring takes what's left even if it has to squeeze them; a ring that can't take them all leaves the
    // next one at least three (one or two on a ring of their own look stranded).
    const count = ring === MAX_RINGS - 1 ? left : left > a.room ? Math.max(1, Math.min(a.room, left - 3)) : left
    base = r + RING_GAP
    if (count <= 0 || !a.span) continue
    const step = SPACING / r
    const gap = a.full ? (2 * Math.PI) / count : count > 1 ? Math.min(step, a.span / (count - 1)) : 0
    const mid = a.full ? -Math.PI / 2 : a.start + a.span / 2
    for (let i = 0; i < count; i++) {
      const th = a.full ? mid + i * gap : mid + (i - (count - 1) / 2) * gap
      spots.push({ x: r * Math.cos(th), y: r * Math.sin(th), k: spots.length })
    }
    reach = r
  }
  return { spots, reach }
}

const capVariants: Variants = {
  // Back into the base, all together, shrinking and fading on the way.
  hidden: { x: 0, y: 0, scale: 0.3, opacity: 0, transition: { x: FOLD, y: FOLD, scale: FOLD, opacity: { duration: 0.16, delay: 0.08 } } },
  // Out onto the rings in a wave, each springing to size with a little overshoot.
  shown: ({ x, y, k }: Spot) => ({
    x,
    y,
    scale: 1,
    opacity: 1,
    transition: {
      x: { ...UNFOLD, delay: k * 0.028 },
      y: { ...UNFOLD, delay: k * 0.028 },
      scale: { type: 'spring', stiffness: 520, damping: 16, mass: 0.8, delay: 0.04 + k * 0.028 },
      opacity: { duration: 0.14, delay: k * 0.028 }
    }
  })
}

/** Reduced motion: the caps fade in and out where they stand. */
const stillVariants: Variants = {
  hidden: ({ x, y }: Spot) => ({ x, y, scale: 1, opacity: 0, transition: { duration: 0.15 } }),
  shown: ({ x, y }: Spot) => ({ x, y, scale: 1, opacity: 1, transition: { duration: 0.15 } })
}

function Radial({ open, cx, cy, onClose }: { open: boolean; cx: number; cy: number; onClose: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { entries, avatarSrc, avatarBlur, userName } = useMoreEntries()
  const reduce = useReducedMotion()
  // The column's nearest pages (Settings, This phone, Assets…) take the inner ring.
  const items = useMemo(() => entries.filter((e): e is Extract<MoreEntry, { kind: 'item' }> => e.kind === 'item').reverse(), [entries])
  const [box, setBox] = useState<Box | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const update = (): void => setBox(screenBox())
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open])
  const { spots, reach } = useMemo(() => (box ? radialLayout(items.length, cx, cy, box) : { spots: [], reach: RING }), [box, items.length, cx, cy])
  const disc = reach + CAP / 2 + LABEL + 8

  useEffect(() => (open ? pushBack(onClose) : undefined), [open, onClose])

  return (
    <div className="pointer-events-none fixed inset-0 z-[42]">
      <AnimatePresence>
        {open && (
          <motion.div
            key="scrim"
            className="pointer-events-auto absolute inset-0 bg-black/50"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { duration: 0.25, ease } }}
            exit={{ opacity: 0, transition: { duration: 0.22, delay: 0.06, ease } }}
            onClick={onClose}
          />
        )}
      </AnimatePresence>
      {/* The milled disc the caps sit on, the underglow pooling at its heart; it grows out of the base. */}
      <motion.div
        aria-hidden
        className="phone-frost absolute rounded-full bg-(--milled)"
        style={{ left: cx - disc, top: cy - disc, width: disc * 2, height: disc * 2, boxShadow: 'var(--milled-shadow), var(--shadow-pop)' }}
        initial={false}
        animate={open ? { scale: 1, opacity: 1 } : { scale: 0, opacity: 0 }}
        transition={open ? UNFOLD : FOLD}
      >
        <div
          className="absolute inset-0 rounded-full"
          style={{ background: 'radial-gradient(circle at center, color-mix(in oklab, var(--accent) 34%, transparent) 0%, color-mix(in oklab, var(--accent-2) 14%, transparent) 30%, transparent 62%)' }}
        />
      </motion.div>
      {/* The caps swirl out: their ring turns into place as they fly. */}
      <motion.nav
        aria-label="More pages"
        inert={!open}
        className="absolute size-0"
        style={{ left: cx, top: cy }}
        initial={false}
        animate={{ rotate: open || reduce ? 0 : -32 }}
        transition={open ? UNFOLD : FOLD}
      >
        {items.map((e, i) => {
          const spot = spots[i] ?? { x: 0, y: 0, k: i }
          return (
            <motion.div
              key={e.key}
              custom={spot}
              variants={reduce ? stillVariants : capVariants}
              initial="hidden"
              animate={open ? 'shown' : 'hidden'}
              className="absolute"
              style={{ left: -CAP / 2, top: -CAP / 2, width: CAP, height: CAP, willChange: 'transform' }}
            >
              <button
                type="button"
                aria-label={e.label}
                aria-current={e.active ? 'page' : undefined}
                onClick={() => {
                  tap()
                  onClose()
                  if (pathname !== e.to) navigate(e.to)
                }}
                className={cn('phone-slot relative block size-full outline-none', open && 'pointer-events-auto')}
              >
                <span
                  data-on={e.active ? 'true' : undefined}
                  className={cn(
                    'phone-cap clay-btn grid size-full place-items-center rounded-full [&>svg]:size-[19px]',
                    e.active ? 'text-accent' : 'text-fg-2',
                    e.avatar && 'p-1',
                    e.pc && 'opacity-55'
                  )}
                >
                  {e.avatar ? (
                    <Avatar
                      src={avatarSrc}
                      name={userName}
                      size={CAP - 8}
                      className={cn('transition-shadow duration-300', e.active && 'shadow-[0_0_0_1.5px_var(--accent),0_0_12px_var(--glow)]')}
                      blur={avatarBlur}
                    />
                  ) : (
                    e.icon
                  )}
                </span>
                <span
                  className={cn(
                    'clay pointer-events-none absolute top-[calc(100%+4px)] left-1/2 max-w-[84px] -translate-x-1/2 truncate rounded-full px-2 py-0.5 text-center text-[10.5px] leading-[14px] font-semibold whitespace-nowrap',
                    e.active ? 'text-accent' : 'text-fg',
                    e.pc && 'text-fg-2'
                  )}
                >
                  {e.avatar ? 'Settings' : e.label}
                </span>
              </button>
            </motion.div>
          )
        })}
      </motion.nav>
    </div>
  )
}

export function FloatingBase({ hidden }: { hidden: boolean }): React.JSX.Element {
  const docked = useBase((s) => s.docked)
  const fx = useBase((s) => s.x)
  const fy = useBase((s) => s.y)
  const drag = useBase((s) => s.drag)
  const landing = useBase((s) => s.landing)
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const [screen, setScreen] = useState({ w: window.innerWidth, h: window.innerHeight })
  useEffect(() => {
    const on = (): void => setScreen({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  // Where it floats, kept inside the screen (and above the tab bar) whatever its shape now.
  const rest = useMemo(() => clampFloat(fx * screen.w, fy * screen.h), [fx, fy, screen])
  const px = useMotionValue(rest.x)
  const py = useMotionValue(rest.y)
  const bx = useTransform(px, (v) => v - BASE / 2)
  const by = useTransform(py, (v) => v - BASE / 2)
  const visible = !hidden && (!docked || !!drag || !!landing)

  // Follow the finger; fly into the tab bar's slot and dock; or settle where it floats.
  useLayoutEffect(() => {
    if (drag) {
      px.set(drag.x)
      py.set(drag.y)
      return
    }
    if (landing) {
      const a = animate(px, landing.x, LAND)
      const b = animate(py, landing.y, { ...LAND, onComplete: () => useBase.getState().dock() })
      return () => {
        a.stop()
        b.stop()
      }
    }
    if (docked) return
    const a = animate(px, rest.x, spring)
    const b = animate(py, rest.y, spring)
    return () => {
      a.stop()
      b.stop()
    }
  }, [drag, landing, docked, rest.x, rest.y, px, py])

  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!visible || drag) setOpen(false)
  }, [visible, drag])
  const close = useCallback(() => setOpen(false), [])

  return (
    <MotionConfig reducedMotion="user">
      {!docked && <Radial open={open} cx={rest.x} cy={rest.y} onClose={close} />}
      <AnimatePresence>
        {visible && (
          <motion.button
            key="base"
            type="button"
            aria-label={open ? 'Close the menu' : 'More pages'}
            aria-expanded={open}
            data-on={!open && inMore(pathname) ? 'true' : undefined}
            className="phone-cap clay-btn fixed top-0 left-0 z-[43] grid place-items-center rounded-full text-[color-mix(in_oklab,var(--fg)_82%,var(--fg-2))] outline-none"
            style={{ x: bx, y: by, width: BASE, height: BASE, touchAction: 'none' }}
            initial={{ scale: 0.6, opacity: 0 }}
            animate={{ scale: drag ? 1.12 : 1, opacity: 1 }}
            // Docking: the tab bar's own toggle takes over right where it landed. Leaving a page with no bars: shrink away.
            exit={landing ? { opacity: 0, transition: { duration: 0 } } : { scale: 0.6, opacity: 0, transition: { duration: 0.2, ease } }}
            transition={spring}
            onPointerDown={(e) => pressBase(e, () => ({ x: px.get(), y: py.get() }), close)}
            onClick={() => {
              tap()
              setOpen((o) => !o)
            }}
          >
            <motion.span className="grid" initial={false} animate={open ? 'open' : 'closed'} variants={TOGGLE_BOUNCE.variants} transition={TOGGLE_BOUNCE.transition}>
              <DockToggleIcon open={open} size={24} />
            </motion.span>
          </motion.button>
        )}
      </AnimatePresence>
    </MotionConfig>
  )
}
