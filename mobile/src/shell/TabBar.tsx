// The phone's navigation bar in the desktop dock's clay: four raised caps in a recessed milled capsule (the
// current page pressed in, its icon lit) and, at the thumb's end, the dock's rings toggle — the "base". The toggle
// pops every other page out above it (`MoreDock`) with the dock's accordion wave and morphs into an "X"
// (`dock-icons.tsx`). The base can be dragged off the bar to float anywhere (`base.ts`, `FloatingBase`); its slot
// then folds away and the tabs share the bar, and comes back (a ghost of the cap) while it's carried over the bar.
import type { ReactNode, RefObject } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, MotionConfig, motion, type Variants } from 'motion/react'
import { TOGGLE_BOUNCE } from '@/components/shell/dock'
import { DockToggleIcon } from '@/components/shell/dock-icons'
import { cn } from '@/lib/utils'
import { spring, springSnappy } from '@/lib/motion'
import { TABS, inMore } from './nav'
import { tap } from './haptics'
import { useKeyboard } from './insets'
import { pressBase, useBase } from './base'

/** A tap anywhere in the slot presses its cap (the label is part of the target). */
const press: Variants = { rest: { scale: 1 }, tap: { scale: 0.9 } }

function Slot({
  label,
  active,
  onClick,
  children,
  capRef,
  expanded,
  labelKey,
  onPointerDown
}: {
  label: string
  active: boolean
  onClick: () => void
  children: ReactNode
  capRef?: RefObject<HTMLSpanElement | null>
  expanded?: boolean
  labelKey?: string
  /** The base's slot: a press may become a drag that carries it off the bar. */
  onPointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  return (
    <motion.button
      onClick={onClick}
      onPointerDown={onPointerDown}
      style={onPointerDown ? { touchAction: 'none' } : undefined}
      initial="rest"
      animate="rest"
      whileTap="tap"
      aria-current={active && expanded === undefined ? 'page' : undefined}
      aria-expanded={expanded}
      aria-label={expanded === undefined ? undefined : label}
      className="phone-slot relative flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-[3px] outline-none min-[600px]:gap-1"
    >
      <motion.span variants={press} transition={springSnappy} className="grid place-items-center">
        <span
          ref={capRef}
          data-on={active ? 'true' : undefined}
          className={cn(
            'phone-cap clay-btn grid size-9 place-items-center rounded-full min-[600px]:size-[42px] [&>svg]:size-[18px] min-[600px]:[&>svg]:size-[21px]',
            active ? 'text-accent' : expanded !== undefined ? 'text-[color-mix(in_oklab,var(--fg)_82%,var(--fg-2))]' : 'text-fg-2'
          )}
        >
          {children}
        </span>
      </motion.span>
      <span className="relative h-[13px] w-full min-[600px]:h-[15px]">
        <AnimatePresence initial={false}>
          <motion.span
            key={labelKey ?? label}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
            className={cn(
              'absolute inset-x-0 text-center text-[10.5px] leading-[13px] font-semibold tracking-wide transition-[color,text-shadow] duration-300 min-[600px]:text-[12px] min-[600px]:leading-[15px]',
              active ? 'text-accent [text-shadow:0_0_10px_var(--glow-soft)]' : 'text-fg-2'
            )}
          >
            {label}
          </motion.span>
        </AnimatePresence>
      </span>
    </motion.button>
  )
}

export function TabBar({
  onMore,
  moreOpen,
  hidden,
  toggleRef
}: {
  onMore: () => void
  moreOpen: boolean
  hidden?: boolean
  /** The toggle's cap: `MoreDock` pops out of it. */
  toggleRef: RefObject<HTMLSpanElement | null>
}): React.JSX.Element {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const keyboard = useKeyboard((s) => s.open)
  const elsewhere = inMore(pathname)
  const docked = useBase((s) => s.docked)
  const over = useBase((s) => !!s.drag?.over)
  const carried = useBase((s) => !!s.drag)
  const landing = useBase((s) => !!s.landing)
  // The base's slot: here (docked), a ghost (being carried over the bar / flying in) or folded away.
  const slot = (docked && !carried) ? 'here' : over || landing ? 'ghost' : 'gone'
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence initial={false}>
        {!keyboard && !hidden && (
          <motion.nav
            key="tabbar"
            aria-label="Main navigation"
            initial={{ y: 90, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 90, opacity: 0 }}
            transition={spring}
            // Above MoreDock's scrim (z-35): the toggle stays in reach to close it, and the tabs to jump.
            data-tabbar
            className="relative z-40 shrink-0 px-3 pt-1.5 pb-[calc(var(--sab)+8px)] min-[600px]:pb-[calc(var(--sab)+14px)]"
          >
            {/* Tablets: a centred bar with bigger caps instead of one stretched edge to edge. */}
            <div className="phone-well flex h-[var(--tabbar)] items-stretch rounded-full px-1.5 min-[600px]:mx-auto min-[600px]:max-w-[640px] min-[600px]:px-3">
              {/* Underglow inside the capsule, under the caps: accent along the bottom edge, fading out on the way up. */}
              <div aria-hidden className="phone-glow" />
              {TABS.map((t) => {
                const active = t.match(pathname)
                return (
                  <Slot
                    key={t.to}
                    label={t.label}
                    active={active}
                    onClick={() => {
                      tap()
                      if (moreOpen) onMore()
                      if (!active) navigate(t.to)
                    }}
                  >
                    {t.icon}
                  </Slot>
                )
              })}
              <motion.div
                data-base-slot
                inert={slot === 'gone'}
                className={cn('flex min-w-0', slot !== 'here' && 'overflow-hidden')}
                style={{ flexBasis: 0 }}
                initial={false}
                animate={{ flexGrow: slot === 'gone' ? 0.0001 : 1, opacity: slot === 'here' ? 1 : slot === 'ghost' ? 0.45 : 0 }}
                transition={spring}
              >
                <Slot
                  label={moreOpen ? 'Close' : 'More'}
                  labelKey={moreOpen ? 'close' : 'more'}
                  active={!moreOpen && elsewhere}
                  expanded={moreOpen}
                  capRef={toggleRef}
                  onClick={() => {
                    tap()
                    onMore()
                  }}
                  onPointerDown={(e) =>
                    pressBase(
                      e,
                      () => {
                        const r = toggleRef.current?.getBoundingClientRect()
                        return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: e.clientX, y: e.clientY }
                      },
                      () => {
                        if (moreOpen) onMore()
                      }
                    )
                  }
                >
                  <motion.span className="grid min-[600px]:scale-[1.12]" initial={false} animate={moreOpen ? 'open' : 'closed'} variants={TOGGLE_BOUNCE.variants} transition={TOGGLE_BOUNCE.transition}>
                    <DockToggleIcon open={moreOpen} size={22} />
                  </motion.span>
                </Slot>
              </motion.div>
            </div>
          </motion.nav>
        )}
      </AnimatePresence>
    </MotionConfig>
  )
}
