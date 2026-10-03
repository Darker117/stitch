// The phone's base off the tab bar (`base.ts`): the rings toggle as a clay button, dragged to wherever suits the
// thumb — or dropped on the top bar's unicorn, where it takes the logo's place and the unicorn becomes the base
// (rippling in with the logo's own reveal). A tap blooms the pages behind it (the More column's, `useMoreEntries`)
// into a radial menu around it: a frosted milled disc grows out of the base with the underglow at its heart, and the
// caps swirl out onto one ring, each springing out in turn; they swirl back into the base when it closes. In open
// space the ring goes all the way round; by an edge or in a corner (the logo's) it's the arc there is room for, and
// when the pages don't all fit on it the ring turns: swipe along it and the caps roll round the base like a dial,
// fading out past the ends of the arc. Dragged, the base follows the finger; let go over the tab bar it flies into
// its slot and docks (the tab bar's toggle then opens the column as always).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useReducedMotion, useTransform, type MotionValue } from 'motion/react'
import { FOLD, TOGGLE_BOUNCE, UNFOLD } from '@/components/shell/dock'
import { DockToggleIcon } from '@/components/shell/dock-icons'
import { LogoMark, RippleMark } from '@/components/shell/logo'
import { Avatar } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { BASE, LOGO_SIZE, clampFloat, logoCenter, pressBase, useBase, type Spot } from './base'
import { useMoreEntries, type MoreEntry } from './MoreDock'
import { inMore } from './nav'
import { pushBack } from './back'
import { tap } from './haptics'

/** A cap in the radial menu, the room its label takes under it, and the distance between neighbours on the ring. */
const CAP = 46
const LABEL = 20
const SPACING = 86
/** The ring's smallest radius (px from the base's centre), and how much it may grow to fit more caps on its arc. */
const RING = 104
const GROW = 66
/** Flying into the tab bar's slot or onto the logo. */
const LAND = { type: 'spring', stiffness: 520, damping: 40 } as const
/** The dial settling on a cap after a swipe. */
const SETTLE = { type: 'spring', stiffness: 320, damping: 34 } as const

type Box = { left: number; right: number; top: number; bottom: number }
type Item = Extract<MoreEntry, { kind: 'item' }>

/** The safe part of the screen a radial cap (and its label) must stay inside. */
function screenBox(): Box {
  const css = (n: string): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n)) || 0
  return { left: css('--sal') + 6, right: window.innerWidth - css('--sar') - 6, top: css('--sat') + 6, bottom: window.innerHeight - css('--sab') - 6 }
}

/**
 * The ring the caps sit on around a base at (cx, cy): its radius, and the arc of directions where a cap and its
 * label fit on screen (the longest run; the whole circle in open space). `first` is the angle of cap 0 with the dial
 * at rest, `step` the angle between neighbours, `shown` how many fit on the arc at once — when that's fewer than
 * the caps, the ring turns (`window` = the angles where a cap shows in full).
 */
interface Wheel {
  r: number
  first: number
  step: number
  shown: number
  turns: boolean
  window: [number, number]
}

function wheelLayout(n: number, cx: number, cy: number, box: Box): Wheel {
  const STEP = (3 * Math.PI) / 180
  const N = Math.round((2 * Math.PI) / STEP)
  const fits = (r: number, th: number): boolean => {
    const x = cx + r * Math.cos(th)
    const y = cy + r * Math.sin(th)
    return x - 40 >= box.left && x + 40 <= box.right && y - CAP / 2 >= box.top && y + CAP / 2 + LABEL <= box.bottom
  }
  const arcAt = (r: number): { start: number; span: number; full: boolean } | null => {
    const ok = Array.from({ length: N }, (_, i) => fits(r, i * STEP))
    if (ok.every(Boolean)) return { start: 0, span: 2 * Math.PI, full: true }
    let best = { start: 0, len: 0 }
    for (let i = 0; i < N; i++) {
      if (!ok[i] || ok[(i - 1 + N) % N]) continue
      let len = 0
      while (len < N && ok[(i + len) % N]) len++
      if (len > best.len) best = { start: i, len }
    }
    return best.len ? { start: best.start * STEP, span: (best.len - 1) * STEP, full: false } : null
  }
  const open: Wheel = { r: RING, first: -Math.PI / 2, step: (2 * Math.PI) / Math.max(1, n), shown: n, turns: false, window: [-Infinity, Infinity] }
  let pick: { r: number; arc: { start: number; span: number; full: boolean }; shown: number } | null = null
  for (let r = RING; r <= RING + GROW; r += 6) {
    const arc = arcAt(r)
    if (!arc) continue
    const step = SPACING / r
    const shown = arc.full ? Math.floor((2 * Math.PI) / step) : Math.floor(arc.span / step) + 1
    if (!pick || shown > pick.shown) pick = { r, arc, shown }
    if (shown >= n) break
  }
  if (!pick) return open
  const { r, arc } = pick
  const step = SPACING / r
  // All the way round: evenly, from the top.
  if (arc.full && n <= pick.shown) return { ...open, r }
  // They all fit on the arc: centred on it (towards the open space).
  if (n <= pick.shown) return { r, first: arc.start + arc.span / 2 - ((n - 1) * step) / 2, step, shown: n, turns: false, window: [-Infinity, Infinity] }
  // A dial: as many as the arc shows, centred on it; the rest roll in as it turns.
  const shown = Math.max(1, pick.shown)
  const first = arc.start + (arc.span - (shown - 1) * step) / 2
  return { r, first, step, shown, turns: true, window: [first - 0.001, first + (shown - 1) * step + 0.001] }
}

/** One cap on the ring: its angle follows the dial, its distance the bloom; past the arc's ends it fades away. */
function WheelCap({
  item,
  index,
  wheel,
  dial,
  open,
  reduce,
  avatarSrc,
  avatarBlur,
  userName,
  onPick
}: {
  item: Item
  index: number
  wheel: Wheel
  dial: MotionValue<number>
  open: boolean
  reduce: boolean
  avatarSrc?: string
  avatarBlur: boolean
  userName?: string
  onPick: (to: string) => void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  // Out of the base in turn (a spring that overshoots a little), all back in together.
  const bloom = useMotionValue(0)
  useEffect(() => {
    if (reduce) return void bloom.set(open ? 1 : 0)
    const a = animate(bloom, open ? 1 : 0, open ? { ...UNFOLD, delay: index * 0.03 } : FOLD)
    return () => a.stop()
  }, [open, index, bloom, reduce])
  const theta = useTransform(dial, (d) => wheel.first + (index - d) * wheel.step)
  const x = useTransform([theta, bloom], ([t, b]: number[]) => wheel.r * b * Math.cos(t))
  const y = useTransform([theta, bloom], ([t, b]: number[]) => wheel.r * b * Math.sin(t))
  // How far past the arc's ends, in caps.
  const past = useTransform(theta, (t) => (wheel.turns ? Math.max(0, wheel.window[0] - t, t - wheel.window[1]) / wheel.step : 0))
  const opacity = useTransform([past, bloom], ([p, b]: number[]) => Math.max(0, 1 - p * 1.7) * Math.min(1, b * 1.6))
  const scale = useTransform([past, bloom], ([p, b]: number[]) => (0.3 + 0.7 * Math.min(1, Math.max(0, b))) * (1 - 0.32 * Math.min(1, p)))
  // A cap that has rolled away can't be tapped.
  useEffect(
    () =>
      opacity.on('change', (o) => {
        if (ref.current) ref.current.style.pointerEvents = o > 0.5 ? '' : 'none'
      }),
    [opacity]
  )
  return (
    <motion.div ref={ref} className="absolute" style={{ left: -CAP / 2, top: -CAP / 2, width: CAP, height: CAP, x, y, opacity, scale, willChange: 'transform' }}>
      <button
        type="button"
        aria-label={item.label}
        aria-current={item.active ? 'page' : undefined}
        onClick={() => onPick(item.to)}
        className={cn('phone-slot relative block size-full outline-none', open && 'pointer-events-auto')}
      >
        <span
          data-on={item.active ? 'true' : undefined}
          className={cn(
            'phone-cap clay-btn grid size-full place-items-center rounded-full [&>svg]:size-[19px]',
            item.active ? 'text-accent' : 'text-fg-2',
            item.avatar && 'p-1',
            item.pc && 'opacity-55'
          )}
        >
          {item.avatar ? (
            <Avatar
              src={avatarSrc}
              name={userName}
              size={CAP - 8}
              className={cn('transition-shadow duration-300', item.active && 'shadow-[0_0_0_1.5px_var(--accent),0_0_12px_var(--glow)]')}
              blur={avatarBlur}
            />
          ) : (
            item.icon
          )}
        </span>
        <span
          className={cn(
            'clay pointer-events-none absolute top-[calc(100%+4px)] left-1/2 max-w-[84px] -translate-x-1/2 truncate rounded-full px-2 py-0.5 text-center text-[10.5px] leading-[14px] font-semibold whitespace-nowrap',
            item.active ? 'text-accent' : 'text-fg',
            item.pc && 'text-fg-2'
          )}
        >
          {item.avatar ? 'Settings' : item.label}
        </span>
      </button>
    </motion.div>
  )
}

function Radial({ open, cx, cy, onClose }: { open: boolean; cx: number; cy: number; onClose: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { entries, avatarSrc, avatarBlur, userName } = useMoreEntries()
  const reduce = !!useReducedMotion()
  // The column's nearest pages (Settings, This phone, Assets…) come first.
  const items = useMemo(() => entries.filter((e): e is Item => e.kind === 'item').reverse(), [entries])
  const [box, setBox] = useState<Box | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const update = (): void => setBox(screenBox())
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open])
  const wheel = useMemo(() => (box ? wheelLayout(items.length, cx, cy, box) : null), [box, items.length, cx, cy])
  const disc = (wheel?.r ?? RING) + CAP / 2 + LABEL + 8
  const maxTurn = wheel?.turns ? items.length - wheel.shown : 0
  // The dial: how many caps it has turned by (0 = the first ones show).
  const dial = useMotionValue(0)
  useEffect(() => {
    if (open) dial.jump(0)
  }, [open, dial])

  useEffect(() => (open ? pushBack(onClose) : undefined), [open, onClose])

  const pick = useCallback(
    (to: string) => {
      tap()
      onClose()
      if (pathname !== to) navigate(to)
    },
    [navigate, onClose, pathname]
  )

  // Swipe along the ring to turn it (only when the pages don't all fit on the arc). A swipe isn't a tap on the cap
  // it started on; it rolls on a little and settles on a cap.
  const onPointerDown = (e: React.PointerEvent<HTMLElement>): void => {
    if (!wheel?.turns || !open) return
    const w = wheel
    const id = e.pointerId
    let last = Math.atan2(e.clientY - cy, e.clientX - cx)
    const sx = e.clientX
    const sy = e.clientY
    let raw = dial.get()
    let moved = false
    let v = 0
    let at = performance.now()
    dial.stop()
    const rubber = (d: number): number => (d < 0 ? d * 0.35 : d > maxTurn ? maxTurn + (d - maxTurn) * 0.35 : d)
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== id) return
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return
      moved = true
      const a = Math.atan2(ev.clientY - cy, ev.clientX - cx)
      let d = a - last
      if (d > Math.PI) d -= 2 * Math.PI
      if (d < -Math.PI) d += 2 * Math.PI
      last = a
      // The caps follow the finger round the base.
      const turn = -d / w.step
      raw += turn
      const now = performance.now()
      v = 0.7 * v + 0.3 * (turn / Math.max(1, now - at))
      at = now
      dial.set(rubber(raw))
    }
    const end = (ev: PointerEvent): void => {
      if (ev.pointerId !== id) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      if (!moved) return
      const swallow = (ce: MouseEvent): void => {
        ce.stopPropagation()
        ce.preventDefault()
      }
      window.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
      const goal = Math.min(maxTurn, Math.max(0, Math.round(dial.get() + v * 160)))
      if (goal !== Math.round(raw)) tap()
      animate(dial, goal, SETTLE)
    }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-[42]" onPointerDown={onPointerDown} style={{ touchAction: wheel?.turns && open ? 'none' : undefined }}>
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
      {wheel && (
        <motion.nav
          aria-label="More pages"
          inert={!open}
          className="absolute size-0"
          style={{ left: cx, top: cy }}
          initial={false}
          animate={{ rotate: open || reduce ? 0 : -32 }}
          transition={open ? UNFOLD : FOLD}
        >
          {items.map((item, i) => (
            <WheelCap
              key={item.key}
              item={item}
              index={i}
              wheel={wheel}
              dial={dial}
              open={open}
              reduce={reduce}
              avatarSrc={avatarSrc}
              avatarBlur={avatarBlur}
              userName={userName}
              onPick={pick}
            />
          ))}
        </motion.nav>
      )}
    </div>
  )
}

export function FloatingBase({ hidden }: { hidden: boolean }): React.JSX.Element {
  const docked = useBase((s) => s.docked)
  const logo = useBase((s) => s.logo)
  const fx = useBase((s) => s.x)
  const fy = useBase((s) => s.y)
  const drag = useBase((s) => s.drag)
  const landing = useBase((s) => s.landing)
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const [screen, setScreen] = useState({ w: window.innerWidth, h: window.innerHeight })
  const [logoSpot, setLogoSpot] = useState<Spot | null>(null)
  useEffect(() => {
    const on = (): void => {
      setScreen({ w: window.innerWidth, h: window.innerHeight })
      setLogoSpot(logoCenter())
    }
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  // The logo's place in the top bar (read again once the launch animation has landed on it).
  const onLogo = logo && !docked
  useLayoutEffect(() => {
    if (!onLogo || hidden) return
    setLogoSpot(logoCenter())
    const late = setTimeout(() => setLogoSpot(logoCenter()), 900)
    return () => clearTimeout(late)
  }, [onLogo, hidden])
  // Where it rests: on the logo, or where it floats (kept inside the screen and above the tab bar).
  const rest = useMemo(() => (onLogo && logoSpot ? logoSpot : clampFloat(fx * screen.w, fy * screen.h)), [onLogo, logoSpot, fx, fy, screen])
  const px = useMotionValue(rest.x)
  const py = useMotionValue(rest.y)
  const bx = useTransform(px, (v) => v - BASE / 2)
  const by = useTransform(py, (v) => v - BASE / 2)
  // On the logo it waits for the top bar to be there (it isn't on pages without one).
  const visible = !hidden && (!docked || !!drag || !!landing) && (!onLogo || !!logoSpot || !!drag || !!landing)
  // The unicorn is the base on the logo (and while it's held there or flying in).
  const unicorn = (onLogo && !drag && !landing) || !!drag?.onLogo || landing?.to === 'logo'
  const parked = onLogo && !drag && !landing

  // The logo's own reveal when the base lands on it (and when the app opens with it there).
  const [ripple, setRipple] = useState(() => (parked ? 0 : -1))
  const wasParked = useRef(parked)
  useEffect(() => {
    if (parked && !wasParked.current) setRipple((n) => Math.max(1, n + 1))
    wasParked.current = parked
  }, [parked])

  // Follow the finger (pulled onto the logo when it's near); fly into the tab bar's slot or onto the logo and land;
  // or settle where it rests.
  useLayoutEffect(() => {
    if (drag && !drag.onLogo) {
      px.set(drag.x)
      py.set(drag.y)
      return
    }
    const to = drag?.onLogo ? (logoCenter() ?? drag) : (landing ?? (docked ? null : rest))
    if (!to) return
    const s = landing || drag ? LAND : spring
    const done = landing ? (landing.to === 'logo' ? useBase.getState().setLogo : useBase.getState().dock) : undefined
    const a = animate(px, to.x, s)
    const b = animate(py, to.y, { ...s, onComplete: done })
    return () => {
      a.stop()
      b.stop()
    }
  }, [drag, landing, docked, rest, px, py])

  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!visible || drag) setOpen(false)
  }, [visible, drag])
  const close = useCallback(() => setOpen(false), [])
  const size = drag && !drag.onLogo ? 1.12 : unicorn ? LOGO_SIZE / BASE : 1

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
            data-on={!open && !unicorn && inMore(pathname) ? 'true' : undefined}
            className="phone-cap clay-btn fixed top-0 left-0 z-[43] grid place-items-center rounded-full text-[color-mix(in_oklab,var(--fg)_82%,var(--fg-2))] outline-none"
            style={{ x: bx, y: by, width: BASE, height: BASE, touchAction: 'none' }}
            initial={{ scale: 0.6, opacity: 0 }}
            animate={{ scale: size, opacity: 1 }}
            // Docking: the tab bar's own toggle takes over right where it landed. Leaving a page with no bars: shrink away.
            exit={landing?.to === 'bar' ? { opacity: 0, transition: { duration: 0 } } : { scale: 0.6, opacity: 0, transition: { duration: 0.2, ease } }}
            transition={spring}
            onPointerDown={(e) => pressBase(e, () => ({ x: px.get(), y: py.get() }), close)}
            onClick={() => {
              tap()
              setOpen((o) => !o)
            }}
          >
            <AnimatePresence initial={false}>
              <motion.span
                key={unicorn ? 'logo' : 'rings'}
                className="absolute inset-0 grid place-items-center"
                initial={{ opacity: 0, scale: 0.5, rotate: unicorn ? -35 : 35 }}
                animate={{ opacity: 1, scale: 1, rotate: 0 }}
                exit={{ opacity: 0, scale: 0.5, transition: { duration: 0.16, ease } }}
                transition={{ type: 'spring', stiffness: 420, damping: 24 }}
              >
                <motion.span className="grid" initial={false} animate={open ? 'open' : 'closed'} variants={TOGGLE_BOUNCE.variants} transition={TOGGLE_BOUNCE.transition}>
                  {unicorn ? parked && ripple >= 0 ? <RippleMark key={ripple} size={30} run={ripple} lead={ripple === 0 ? 0.4 : 0} /> : <LogoMark size={30} /> : <DockToggleIcon open={open} size={24} />}
                </motion.span>
              </motion.span>
            </AnimatePresence>
          </motion.button>
        )}
      </AnimatePresence>
    </MotionConfig>
  )
}
