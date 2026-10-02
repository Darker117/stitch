// The desktop navigation: a floating dock of round clay buttons in a slim milled capsule at the bottom left.
//
// Collapsed it is just the toggle (four rings). Opening pops every other button out of the toggle, nearest first,
// each flying up to its place while it springs from small to full size; the capsule's well opens with them
// (clip-path) and the rings morph into an "X" (`dock-icons.tsx`). Closing sucks them back into the toggle.
// Only transforms, opacity and the well's clip move, and pages never reflow: the gutter the dock lives in is the same
// width in both states.
//
// The whole dock slides up and down: drag it (the capsule, or any button once the pointer has travelled a few px) —
// the spot is remembered per machine (`useDockLift`).
//
// The phone app has its own take on it (`mobile/src/shell/TabBar.tsx` + `MoreDock.tsx`: a clay tab bar whose
// rings toggle pops the other pages out with this same wave); both read the nav lists and chat list from `sidebar.tsx`.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useTransform, type MotionValue, type Transition, type Variants } from 'motion/react'
import { create } from 'zustand'
import { Cpu, Ellipsis, MessagesSquare, Plus, RotateCw, Search } from 'lucide-react'
import { fileUrl } from '@/lib/api'
import { ease, springSoft } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { useAppSettings } from '@/stores/settings'
import { Button } from '../ui/button'
import { Avatar } from '../ui/misc'
import { DockToggleIcon } from './dock-icons'
import { DockStyles } from './dock-style'
import { LogoReveal } from './logo'
import { ChatList, NAV, NAV_MORE, isNavActive, useComfyStatus, useUpdateReady, type NavDef } from './sidebar'
import { useAssetNsfw } from '../nsfw'

const BTN = 40
const GAP = 6
const PAD = 5
const CAP = BTN + PAD * 2
const DIV = 2
/** Room the content leaves for the dock (column + a gap on each side); the same open or closed. */
export const DOCK_GUTTER = 8 + CAP + 8

const STORE_KEY = 'stitch.dock.open'
const LIFT_KEY = 'stitch.dock.lift'

/**
 * Expanded / collapsed, remembered per machine (first run: expanded). A store of its own so a toggle re-renders
 * only the dock, never the page beside it (that would cost the animation its first frames).
 */
export const useDockOpen = create<{ open: boolean; toggle: () => void }>((set, get) => ({
  open: (() => {
    try {
      return localStorage.getItem(STORE_KEY) !== '0'
    } catch {
      return true
    }
  })(),
  toggle: () => {
    const open = !get().open
    set({ open })
    try {
      localStorage.setItem(STORE_KEY, open ? '1' : '0')
    } catch {
      // Storage unavailable: the dock still works, it just won't remember.
    }
  }
}))

/**
 * Where the dock sits: how far its toggle is lifted off the bottom of the column, as a share of the room there is
 * (0 = the bottom, 1 = the top), so it keeps its place when the window changes size. Remembered per machine.
 */
export const useDockLift = create<{ frac: number; set: (frac: number) => void }>((set) => ({
  frac: (() => {
    try {
      const v = Number(localStorage.getItem(LIFT_KEY))
      return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0
    } catch {
      return 0
    }
  })(),
  set: (frac) => {
    const f = Math.min(1, Math.max(0, frac))
    set({ frac: f })
    try {
      localStorage.setItem(LIFT_KEY, String(Math.round(f * 1000) / 1000))
    } catch {
      // Storage unavailable: it just won't be remembered.
    }
  }
}))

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
  /** Centre of the button, px from the top of the dock column. */
  y: number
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

type TipInfo = Omit<Tip, 'y'>

function tipHandlers(col: RefObject<HTMLElement | null>, info: TipInfo): Record<string, (e: React.SyntheticEvent<HTMLElement>) => void> {
  const show = (el: HTMLElement): void => {
    const c = col.current?.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (c) useTip.getState().show({ ...info, y: r.top + r.height / 2 - c.top })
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

function DockTip(): React.JSX.Element {
  const tip = useTip((s) => s.tip)
  return (
    <AnimatePresence>
      {tip && (
        <motion.div
          key="tip"
          role="tooltip"
          className="sd-tip"
          data-active={tip.active ? 'true' : undefined}
          initial={{ opacity: 0, x: -10, y: tip.y, scale: 0.92 }}
          animate={{ opacity: 1, x: 0, y: tip.y, scale: 1 }}
          exit={{ opacity: 0, x: -8, scale: 0.95, transition: { duration: 0.14, ease } }}
          transition={{ x: tipSpring, scale: tipSpring, y: { type: 'spring', stiffness: 560, damping: 44 }, opacity: { duration: 0.14 } }}
          style={{ transformOrigin: 'left center' }}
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
  /** Distance of the slot's centre above the toggle's centre (px): where it flies from / back to. */
  d: number
  /** Order from the toggle (0 = nearest), for the stagger. */
  k: number
}

/** The unfold spring, shared by the buttons' travel and the well's opening so the capsule rides with them. */
export const UNFOLD = { type: 'spring', stiffness: 250, damping: 26, mass: 1 } as const
const SLIDE = { type: 'spring', stiffness: 420, damping: 36 } as const
/** Folding back: quick off the mark, all together (the well uses it too). */
export const FOLD = { duration: 0.3, ease: [0.36, 0, 0.2, 1] } as const

/** The toggle's squash-and-bounce when it's pressed (open / closed). */
export const TOGGLE_BOUNCE = {
  variants: { open: { scale: [null, 0.88, 1.05, 1] }, closed: { scale: [null, 0.86, 1.04, 1] } } as Variants,
  transition: { duration: 0.5, times: [0, 0.18, 0.55, 1], ease: 'easeOut' } as Transition
}

export const slotVariants: Variants = {
  // Closing: everything is sucked back into the toggle at once, shrinking and fading on the way.
  hidden: ({ d }: SlotPos) => ({
    y: d,
    scale: 0.3,
    opacity: 0,
    transition: {
      y: FOLD,
      scale: FOLD,
      opacity: { duration: 0.16, delay: 0.1 }
    }
  }),
  // Opening: the column unfolds out of the toggle like an accordion (all together, so nothing passes through
  // anything), and a wave of pops runs up it: nearest first, each springing from small to full size with a little
  // overshoot.
  shown: ({ k }: SlotPos) => ({
    y: 0,
    scale: 1,
    opacity: 1,
    transition: {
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

/** Height a stack of buttons and dividers takes inside the capsule. */
function stackHeight(buttons: number, dividers: number): number {
  return PAD * 2 + buttons * BTN + dividers * DIV + (buttons + dividers - 1) * GAP
}

/** Distances from the toggle, walking up from it. */
function positions(entries: Entry[]): SlotPos[] {
  const out: SlotPos[] = []
  let edge = BTN / 2
  for (let i = entries.length - 1, k = 0; i >= 0; i--, k++) {
    const h = entries[i].kind === 'divider' ? DIV : BTN
    edge += GAP
    out[i] = { d: edge + h / 2, k }
    edge += h
  }
  return out
}

function useHeight(ref: RefObject<HTMLElement | null>): number {
  const [h, setH] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setH(el.clientHeight)
    const ro = new ResizeObserver(() => setH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return h
}

type Fly = 'chats' | 'more' | null

/** Distance past which a press on the dock becomes a drag (px). */
const DRAG_FROM = 5

export function Dock({ onSearch, extraNav = [] }: { onSearch: () => void; extraNav?: NavDef[] }): React.JSX.Element {
  const open = useDockOpen((s) => s.open)
  const onToggle = useDockOpen((s) => s.toggle)
  const liftFrac = useDockLift((s) => s.frac)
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
  const avail = useHeight(col)
  const [fly, setFly] = useState<Fly>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
  }, [])

  // Menus close when the page changes or the dock folds away.
  useEffect(() => setFly(null), [pathname])
  useEffect(() => {
    if (!open) {
      setFly(null)
      // Folded buttons lose their label; the toggle keeps its own (now "Expand").
      const tip = useTip.getState().tip
      if (tip && tip.id !== 'toggle') useTip.getState().hide(tip.id)
    }
  }, [open])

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
    ...(update.show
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

  // Fit: everything → secondary pages folded into "More" → the stack scrolls.
  const nUtil = utilities.length
  const full = stackHeight(NAV.length + secondary.length + nUtil + 1, 2)
  const folded = stackHeight(NAV.length + 1 + nUtil + 1, 2)
  const mode = !avail || full <= avail ? 'full' : folded <= avail ? 'more' : 'scroll'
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
  const pos = positions(entries)
  const stackH = Math.min(mode === 'full' ? full : folded, avail || Infinity)

  // Scrolling stack: start at the bottom, where the toggle is.
  useLayoutEffect(() => {
    if (mode === 'scroll' && open && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
  }, [mode, open])

  // ── Where the capsule is: its visible height and how far it's lifted off the bottom of the column (motion values,
  // so the well and the buttons move in the same frame without re-rendering the dock). Open, the stack needs more
  // room, so the toggle may sit lower than where it was put; folded, it goes back there.
  const span = open ? stackH : CAP
  const liftTarget = Math.min(liftFrac * Math.max(0, avail - CAP), Math.max(0, avail - span))
  const shown = useMotionValue(span)
  const lift = useMotionValue(liftTarget)
  const dragging = useRef(false)
  // Until the column has been measured once, everything takes its place without animating.
  const settled = useRef(false)

  useEffect(() => {
    if (!settled.current) {
      shown.set(span)
      return
    }
    const a = animate(shown, span, open ? UNFOLD : FOLD)
    return () => a.stop()
  }, [span, open, shown])

  useEffect(() => {
    if (dragging.current) return
    if (!settled.current) {
      lift.set(liftTarget)
      return
    }
    const a = animate(lift, liftTarget, open ? UNFOLD : FOLD)
    return () => a.stop()
  }, [liftTarget, open, lift])

  // After the effects above have placed everything for the first measured column.
  useEffect(() => {
    if (avail) settled.current = true
  }, [avail])

  // ── Slide the dock up and down: press anywhere on it and drag (a press that doesn't travel stays a click).
  const onPointerDown = (e: React.PointerEvent<HTMLElement>): void => {
    if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest('.sd-fly, .sd-tip')) return
    if (!e.target.closest('.sd-well, .sd-btn, .sd-scroll')) return
    const startY = e.clientY
    const from = lift.get()
    const max = Math.max(0, (col.current?.clientHeight ?? avail) - shown.get())
    let moved = false
    const move = (ev: PointerEvent): void => {
      const dy = startY - ev.clientY
      if (!moved) {
        if (Math.abs(dy) < DRAG_FROM || max <= 0) return
        moved = true
        dragging.current = true
        lift.stop()
        setFly(null)
        useTip.getState().hide()
        document.documentElement.dataset.dockDrag = 'true'
      }
      lift.set(Math.min(max, Math.max(0, from + dy)))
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
      // Remember where the toggle was put, as a share of the room a folded dock has.
      useDockLift.getState().set(lift.get() / Math.max(1, (col.current?.clientHeight ?? avail) - CAP))
      dragging.current = false
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  const stackY = useTransform(lift, (l) => -l)

  return (
    <MotionConfig reducedMotion="user">
      <nav ref={col} aria-label="Main navigation" className="sd-col" onPointerDown={onPointerDown}>
        <DockStyles />
        {avail > 0 && <Well avail={avail} shown={shown} lift={lift} />}
        <motion.div className="sd-stack" style={{ y: stackY }}>
          {/* Always mounted (folded into the toggle and inert while closed), so opening only animates. */}
          <div
            ref={scroller}
            className="sd-scroll"
            inert={!open}
            data-scroll={mode === 'scroll' ? 'true' : undefined}
            style={mode === 'scroll' ? { maxHeight: avail - PAD * 2 - BTN - GAP } : undefined}
          >
            <AnimatePresence initial={false}>
              {entries.map((e, i) => (
                <Slot key={e.key} pos={pos[i]} open={open} divider={e.kind === 'divider'} appear={mounted.current}>
                  {e.kind === 'button' && <DockButton entry={e} col={col} avatarSrc={avatar ? fileUrl(avatar.path) : undefined} avatarBlur={avatarNsfw.blur} userName={settings?.userName} />}
                </Slot>
              ))}
            </AnimatePresence>
          </div>
          <Toggle open={open} onToggle={onToggle} col={col} />
        </motion.div>
        <DockTip />
        <Flyout open={fly === 'chats'} trigger={chatsBtn} col={col} label="Chats" onClose={closeFly}>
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
        <Flyout open={fly === 'more'} trigger={moreBtn} col={col} label="More" onClose={closeFly}>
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
 * The recessed well behind the buttons: full column height, clipped to what the stack needs and moved up with the
 * dock's lift. Driven from the same frame loop as the buttons (not a compositor animation) so the capsule and the
 * buttons stay in step. The clip is also what can be grabbed to slide the dock.
 *
 * Inside it, the underglow: accent light pooling at the bottom of the well and fading out on its way up behind
 * the buttons. It is as tall as the column and scaled to the height the well shows, so it grows out of the toggle
 * and folds back into it with the capsule (a transform and a fade; the well's clip keeps it inside the outline).
 */
function Well({ avail, shown, lift }: { avail: number; shown: MotionValue<number>; lift: MotionValue<number> }): React.JSX.Element {
  const column = useMotionValue(avail)
  useLayoutEffect(() => column.set(avail), [avail, column])
  const clipPath = useTransform([shown, column], ([h, a]: number[]) => `inset(${Math.max(0, a - h)}px 0px 0px 0px round ${CAP / 2}px)`)
  const y = useTransform(lift, (l) => -l)
  const glowScale = useTransform([shown, column], ([h, a]: number[]) => (a > 0 ? Math.min(1, h / a) : 0))
  // Folded around the toggle the pool is a touch dimmer.
  const glowOpacity = useTransform(shown, [CAP, CAP * 3], [0.8, 1])
  return (
    <motion.div aria-hidden className="sd-well" style={{ clipPath, y }}>
      <motion.div className="sd-glow" style={{ scaleY: glowScale, opacity: glowOpacity }} />
    </motion.div>
  )
}

function DockButton({
  entry,
  col,
  avatarSrc,
  avatarBlur,
  userName
}: {
  entry: Extract<Entry, { kind: 'button' }>
  col: RefObject<HTMLElement | null>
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
      {e.avatar ? <Avatar src={avatarSrc} name={userName} size={32} blur={avatarBlur} /> : e.icon}
      {e.led && <span className="sd-led" data-state={e.led} />}
    </button>
  )
}

function Toggle({ open, onToggle, col }: { open: boolean; onToggle: () => void; col: RefObject<HTMLElement | null> }): React.JSX.Element {
  const label = open ? 'Collapse' : 'Expand'
  // The label under the pointer follows the state it now toggles to.
  useEffect(() => {
    const t = useTip.getState().tip
    if (t?.id === 'toggle') useTip.getState().show({ ...t, label })
  }, [label])
  return (
    <motion.div className="sd-slot" initial={false} animate={open ? 'open' : 'closed'} variants={TOGGLE_BOUNCE.variants} transition={TOGGLE_BOUNCE.transition}>
      <button
        type="button"
        className="sd-btn sd-toggle"
        aria-label={open ? 'Collapse navigation' : 'Expand navigation'}
        aria-expanded={open}
        onClick={onToggle}
        {...tipHandlers(col, { id: 'toggle', label, sub: 'drag to move', hint: 'Ctrl B' })}
      >
        <DockToggleIcon open={open} />
      </button>
    </motion.div>
  )
}

// ─── Flyout ─────────────────────────────────────────────────────────────────

function Flyout({
  open,
  trigger,
  col,
  label,
  onClose,
  children
}: {
  open: boolean
  trigger: RefObject<HTMLButtonElement | null>
  col: RefObject<HTMLElement | null>
  label: string
  onClose: () => void
  children: ReactNode
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ bottom?: number; top?: number; max: number }>({ bottom: 0, max: 400 })

  // Open beside the button: growing upwards from its bottom edge, or downwards from its top when there's no room.
  useLayoutEffect(() => {
    if (!open) return
    const c = col.current?.getBoundingClientRect()
    const t = trigger.current?.getBoundingClientRect()
    if (!c || !t) return
    const above = t.bottom - c.top
    if (above >= 260) setPlace({ bottom: c.bottom - t.bottom, max: above })
    else setPlace({ top: t.top - c.top, max: c.bottom - t.top })
  }, [open, col, trigger])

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

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={ref}
          role="dialog"
          aria-label={label}
          className="sd-fly glass-strong shadow-[var(--shadow-pop)]"
          style={{ bottom: place.bottom, top: place.top, maxHeight: Math.min(place.max, 560), transformOrigin: place.top !== undefined ? 'left top' : 'left bottom' }}
          initial={{ opacity: 0, x: -12, scale: 0.94 }}
          animate={{ opacity: 1, x: 0, scale: 1, transition: springSoft }}
          exit={{ opacity: 0, x: -8, scale: 0.96, transition: { duration: 0.16, ease } }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

// ─── Brand ──────────────────────────────────────────────────────────────────

/** The Stitch mark + wordmark in the title bar, above the dock. */
export function DockBrand(): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/')} aria-label="Stitch home" className="sd-brand rounded-xl outline-none">
      {/* Ripples in on launch (the reference's logo reveal); hovering it plays the ripple again. */}
      <LogoReveal size={24} wordHeight={14} gap={8} />
    </button>
  )
}
