// "More" on the phone: the desktop dock's pop-out, sized for thumbs. The tab bar's rings toggle opens a column of
// clay caps (each with its name on a clay label) that springs up out of the toggle: the column unfolds like an
// accordion while a wave of pops runs up it, nearest first, each overshooting a little (`slotVariants` from
// `dock.tsx`); a milled well rises with them. Closing sucks everything back into the toggle, which morphs back
// from "X" to rings. Only transforms and opacity move; the well is revealed by sliding it up inside a static
// capsule clip. Always mounted (inert while folded), so opening only animates.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useReducedMotion, type Variants } from 'motion/react'
import { FOLD, UNFOLD, slotVariants, type SlotPos } from '@/components/shell/dock'
import { Avatar } from '@/components/ui/misc'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { useAppSettings } from '@/stores/settings'
import { needsPc } from '@mobile/offline/guard'
import { useOfflineMode } from '@mobile/offline/state'
import { MORE, SETTINGS_MATCH } from './nav'
import { pushBack } from './back'
import { tap } from './haptics'
import { useAssetNsfw } from '@/components/nsfw'

/** Gap between caps, the well's padding, a groove's height, and how far above the toggle's cap the column starts. */
const GAP = 8
const PAD = 6
const DIV = 3
const LIFT = 16

const WIDE = '(min-width: 600px)'

/** Reduced motion: nothing travels or scales — the column just fades in and out where it stands. */
const still: Variants = {
  hidden: { y: 0, scale: 1, opacity: 0, transition: { duration: 0.15 } },
  shown: { y: 0, scale: 1, opacity: 1, transition: { duration: 0.15 } }
}

export function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches)
  useEffect(() => {
    const mq = matchMedia(WIDE)
    const on = (): void => setWide(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return wide
}

export type MoreEntry =
  | { kind: 'divider'; key: string }
  | { kind: 'item'; key: string; to: string; label: string; icon: ReactNode; active: boolean; pc: boolean; avatar?: boolean }
type Entry = MoreEntry

/**
 * The pages behind the rings: `MORE` top to bottom (grooves between groups), then Settings as the profile avatar —
 * the column here and the floating base's radial menu (`FloatingBase`) both show them.
 */
export function useMoreEntries(): { entries: MoreEntry[]; avatarSrc?: string; avatarBlur: boolean; userName?: string } {
  const { pathname } = useLocation()
  const engaged = useOfflineMode((s) => s.engaged)
  const settings = useAppSettings()
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId)
  const avatarNsfw = useAssetNsfw(avatar)
  const entries: MoreEntry[] = []
  for (const m of MORE) {
    if (m.group) entries.push({ kind: 'divider', key: `div-${m.to}` })
    entries.push({ kind: 'item', key: m.to, to: m.to, label: m.label, icon: m.icon, active: m.match(pathname), pc: engaged && needsPc(m.to) })
  }
  entries.push({ kind: 'item', key: 'settings', to: '/settings', label: settings?.userName ? `${settings.userName} · Settings` : 'Settings', icon: null, active: SETTINGS_MATCH(pathname), pc: false, avatar: true })
  return { entries, avatarSrc: avatar ? fileUrl(avatar.path) : undefined, avatarBlur: avatarNsfw.blur, userName: settings?.userName }
}

/** Distances from the toggle's centre, walking up from it (the desktop dock's `positions`). */
function positions(entries: Entry[], btn: number, cap: number): SlotPos[] {
  const out: SlotPos[] = []
  let edge = cap / 2 + LIFT + PAD - GAP
  for (let i = entries.length - 1, k = 0; i >= 0; i--, k++) {
    const h = entries[i].kind === 'divider' ? DIV : btn
    edge += GAP
    out[i] = { d: edge + h / 2, k }
    edge += h
  }
  return out
}

interface Anchor {
  /** The toggle cap's centre x and top edge (viewport px). */
  x: number
  top: number
  /** Room above the column (px). */
  room: number
}

function measure(el: HTMLElement | null): Anchor | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  const sat = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sat')) || 0
  return { x: r.left + r.width / 2, top: r.top, room: r.top - LIFT - sat - 12 }
}

export function MoreDock({ open, onClose, toggle }: { open: boolean; onClose: () => void; toggle: RefObject<HTMLElement | null> }): React.JSX.Element {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { entries, avatarSrc, avatarBlur, userName } = useMoreEntries()
  const wide = useWide()
  const variants = useReducedMotion() ? still : slotVariants
  const btn = wide ? 50 : 44
  const cap = wide ? 42 : 36
  const col = btn + PAD * 2
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const scroller = useRef<HTMLDivElement>(null)

  // Where the toggle is: measured as it opens (before paint) and whenever the window changes shape.
  useLayoutEffect(() => {
    if (!open) return
    const update = (): void => setAnchor(measure(toggle.current))
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, toggle])

  useEffect(() => (open ? pushBack(onClose) : undefined), [open, onClose])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const pos = positions(entries, btn, cap)
  const stackH = PAD * 2 + entries.reduce((h, e) => h + (e.kind === 'divider' ? DIV : btn), 0) + GAP * (entries.length - 1)
  const room = anchor?.room ?? stackH
  const scroll = stackH > room
  const wellH = Math.max(btn + PAD * 2, Math.min(stackH, room))

  // Scrolling column (short screens, landscape): start at the bottom, next to the toggle.
  useLayoutEffect(() => {
    if (open && scroll && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
  }, [open, scroll])

  const go = useCallback(
    (to: string) => {
      tap()
      onClose()
      if (pathname !== to) navigate(to)
    },
    [navigate, onClose, pathname]
  )

  return (
    <MotionConfig reducedMotion="user">
      <div className="pointer-events-none fixed inset-0 z-[35]">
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
        {anchor && (
          <nav
            aria-label="More pages"
            className="absolute flex flex-col items-end"
            style={{ right: window.innerWidth - anchor.x - col / 2, bottom: window.innerHeight - anchor.top + LIFT }}
          >
            <Well width={col} height={wellH} open={open} />
            <div
              ref={scroller}
              inert={!open}
              // Taps between the rows fall through to "close", like the scrim around them.
              onClick={(ev) => {
                if (!(ev.target as HTMLElement).closest('button')) onClose()
              }}
              className={cn('phone-pop relative flex flex-col items-end', scroll && 'overflow-y-auto overscroll-contain [mask-image:linear-gradient(to_bottom,transparent_0,#000_16px)]', open && 'pointer-events-auto')}
              style={{ gap: GAP, padding: PAD, maxHeight: scroll ? wellH : undefined, maxWidth: anchor.x + col / 2 - 12 }}
            >
              {entries.map((e, i) =>
                e.kind === 'divider' ? (
                  <motion.div key={e.key} custom={pos[i]} variants={variants} initial="hidden" animate={open ? 'shown' : 'hidden'} className="flex shrink-0 justify-center" style={{ width: btn, height: DIV }}>
                    <span className="milled h-full w-5 rounded-full" />
                  </motion.div>
                ) : (
                  <motion.div
                    key={e.key}
                    custom={pos[i]}
                    variants={variants}
                    // Mounted folded (the first open measures the toggle, then pops out like every other).
                    initial="hidden"
                    animate={open ? 'shown' : 'hidden'}
                    className="flex max-w-full shrink-0 justify-end"
                    // Scale around the cap (the row's right end), so the label pops out of it too.
                    style={{ height: btn, transformOrigin: `calc(100% - ${btn / 2}px) 50%`, willChange: 'transform' }}
                  >
                    <button
                      type="button"
                      onClick={() => go(e.to)}
                      aria-current={e.active ? 'page' : undefined}
                      className="phone-slot flex min-w-0 items-center gap-2.5 outline-none"
                    >
                      <span
                        className={cn(
                          'clay flex min-w-0 flex-col items-end rounded-full px-3.5 py-1.5 text-right text-[13px] leading-tight font-semibold whitespace-nowrap transition-[color,text-shadow] duration-300 min-[600px]:text-[14px]',
                          e.active ? 'text-accent [text-shadow:0_0_10px_var(--glow-soft)]' : 'text-fg',
                          e.pc && 'text-fg-2'
                        )}
                      >
                        <span className="max-w-full truncate">{e.label}</span>
                        {e.pc && <span className="text-[10.5px] font-medium text-fg-3">Needs your PC</span>}
                      </span>
                      <span
                        data-on={e.active ? 'true' : undefined}
                        className={cn(
                          'phone-cap clay-btn relative grid shrink-0 place-items-center rounded-full [&>svg]:size-[19px] min-[600px]:[&>svg]:size-[22px]',
                          e.active ? 'text-accent' : 'text-fg-2',
                          e.avatar && 'p-1',
                          e.pc && 'opacity-55'
                        )}
                        style={{ width: btn, height: btn }}
                      >
                        {e.avatar ? (
                          <Avatar
                            src={avatarSrc}
                            name={userName}
                            size={btn - 8}
                            className={cn('transition-shadow duration-300', e.active && 'shadow-[0_0_0_1.5px_var(--accent),0_0_12px_var(--glow)]')}
                            blur={avatarBlur}
                          />
                        ) : (
                          e.icon
                        )}
                      </span>
                    </button>
                  </motion.div>
                )
              )}
            </div>
          </nav>
        )}
      </div>
    </MotionConfig>
  )
}

/**
 * The recessed well behind the caps. It rises out of the bottom of a static capsule-shaped clip (so the visible
 * part is always a capsule growing upward from the toggle), on the same spring as the caps — a transform only.
 */
function Well({ width, height, open }: { width: number; height: number; open: boolean }): React.JSX.Element {
  // Starts below its clip (hidden); opening slides it up, closing drops it back.
  const y = useMotionValue(height)
  const reduce = useReducedMotion()
  useEffect(() => {
    // Reduced motion: the well is simply there (the caps fade in on their own).
    if (reduce) return void y.set(open ? 0 : height)
    const a = animate(y, open ? 0 : height, open ? UNFOLD : FOLD)
    return () => a.stop()
  }, [open, height, y, reduce])
  return (
    <div aria-hidden className="pointer-events-none absolute right-0 bottom-0 overflow-hidden rounded-full" style={{ width, height }}>
      {/* The milled surface, and inside it the underglow (`.phone-glow` draws the recessed shadow over its light):
          it pools at the bottom of the column and rises with the well, clipped to the capsule like the well is. */}
      <motion.div className="phone-frost relative size-full rounded-full bg-(--milled)" style={{ y, willChange: 'transform' }}>
        <div className="phone-glow" />
      </motion.div>
    </div>
  )
}
