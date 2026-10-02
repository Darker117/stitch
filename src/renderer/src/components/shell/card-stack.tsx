// Pop-out card stacks (the user's "interactive cards" reference): one card at rest. On hover (keyboard focus, or a
// tap on touch screens) a count badge pops onto its corner, the card lifts and the cards behind it slide out from
// under it, "View all" fading in below them; leaving folds them back behind the first card. The generation queue
// and the Now Playing pop-out are built on it.
//
// Timings read off the reference frame by frame (30 fps): the badge comes first — a dot that springs past full
// size and settles (~4 frames in, ~0.25 s to rest) — the cards follow ~0.1 s later and settle in ~0.4 s, each a
// touch after the one above, rising out of the first card narrower, faded and soft; "View all" fades in last.
// Folding back is quicker: the badge is gone in ~3 frames while the cards tuck in over ~0.3 s.
import { useEffect, useRef, type ReactNode } from 'react'
import { AnimatePresence, motion, type Transition } from 'motion/react'
import { cn } from '@/lib/utils'

export const CARD_H = 60
export const CARD_GAP = 8
const FOOT_H = 30

const BADGE_IN: Transition = { type: 'spring', stiffness: 640, damping: 19, mass: 0.7 }
const BADGE_OUT: Transition = { duration: 0.09, ease: [0.4, 0, 1, 1] }
const OPEN: Transition = { type: 'spring', stiffness: 230, damping: 25, mass: 0.9 }
const CLOSE: Transition = { type: 'spring', stiffness: 420, damping: 34, mass: 0.9 }
/** A card tucked behind the first: narrower, faded, soft (it grows out from under the first card's top edge). */
const TUCKED = { y: 0, scale: 0.86, opacity: 0, filter: 'blur(3px)' }

export interface StackCard {
  key: string
  content: ReactNode
  /** Click on the card (not on its own buttons). */
  onClick?: () => void
}

/** How tall a stack is (rest: one card; open: every card plus the footer) — for laying pop-outs out above it. */
export function stackHeight(cards: number, open: boolean, footer: boolean, cardH = CARD_H): number {
  if (!open) return cardH
  return cards * cardH + Math.max(0, cards - 1) * CARD_GAP + (footer ? FOOT_H : 0)
}

export function CardStack({
  cards,
  open,
  onOpenChange,
  badge,
  footer,
  max = 4,
  cardH = CARD_H,
  className,
  style,
  label
}: {
  /** The first is the card at rest. */
  cards: StackCard[]
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The count on the first card's corner while open (nothing = no badge). */
  badge?: ReactNode
  /** Small links under the open stack ("View all"). */
  footer?: ReactNode
  /** Cards shown while open. */
  max?: number
  cardH?: number
  className?: string
  style?: React.CSSProperties
  label: string
}): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const touch = useRef(false)
  const shown = cards.slice(0, max)
  const last = shown.length - 1
  const foot = footer ? FOOT_H : 0
  /** Where card i rests while open, from the stack's bottom (up = negative): the first on top, "View all" under the last. */
  const openY = (i: number): number => -((last - i) * (cardH + CARD_GAP) + foot)

  // Touch: a tap opened it, a tap outside folds it.
  useEffect(() => {
    if (!open || !touch.current) return
    const away = (e: PointerEvent): void => {
      if (!root.current?.contains(e.target as Node)) onOpenChange(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open, onOpenChange])

  return (
    <div
      ref={root}
      role="region"
      aria-label={label}
      className={cn('relative', className)}
      style={{ height: cardH, ...style }}
      onPointerDown={(e) => (touch.current = e.pointerType === 'touch')}
      onPointerEnter={(e) => e.pointerType !== 'touch' && onOpenChange(true)}
      onPointerLeave={(e) => e.pointerType !== 'touch' && onOpenChange(false)}
      onFocus={() => onOpenChange(true)}
      onBlur={(e) => !root.current?.contains(e.relatedTarget as Node) && onOpenChange(false)}
    >
      {/* While open the whole stack holds the hover, gaps included. */}
      {open && <div aria-hidden className="absolute inset-x-0 bottom-0" style={{ height: stackHeight(shown.length, true, !!footer, cardH) }} />}
      <AnimatePresence initial={false}>
        {shown.map((c, i) => {
          const face = i === 0
          return (
            <motion.div
              key={c.key}
              className="absolute inset-x-0 bottom-0 cursor-default"
              style={{ height: cardH, zIndex: shown.length - i, transformOrigin: '50% 0%' }}
              initial={TUCKED}
              animate={open ? { y: openY(i), scale: 1, opacity: 1, filter: 'blur(0px)' } : face ? { y: 0, scale: 1, opacity: 1, filter: 'blur(0px)' } : TUCKED}
              exit={{ ...TUCKED, transition: { duration: 0.18 } }}
              transition={open ? { ...OPEN, delay: face ? 0.06 : 0.1 + i * 0.035 } : CLOSE}
              whileHover={open ? { scale: 1.02, transition: OPEN } : undefined}
              onClick={(e) => {
                // A tap on the folded stack opens it instead of acting on the first card.
                if (touch.current && !open) {
                  e.stopPropagation()
                  onOpenChange(true)
                  return
                }
                c.onClick?.()
              }}
            >
              {c.content}
              {face && (
                <AnimatePresence>
                  {open && badge !== undefined && badge !== null && (
                    <motion.span
                      key="badge"
                      initial={{ scale: 0, opacity: 1 }}
                      animate={{ scale: 1, opacity: 1, transition: BADGE_IN }}
                      exit={{ scale: 0, transition: BADGE_OUT }}
                      className="pointer-events-none absolute -top-2 -right-2 z-10 grid h-5 min-w-5 place-items-center rounded-full bg-grad px-1.5 text-[10.5px] font-bold text-white tabular-nums shadow-[0_0_14px_var(--glow),0_0_0_2px_var(--panel-solid)]"
                    >
                      {badge}
                    </motion.span>
                  )}
                </AnimatePresence>
              )}
            </motion.div>
          )
        })}
      </AnimatePresence>
      {footer && (
        <motion.div
          className={cn('absolute inset-x-0 bottom-0 flex items-center justify-center gap-3', !open && 'pointer-events-none')}
          style={{ height: FOOT_H - 4 }}
          initial={false}
          animate={open ? { opacity: 1, y: 0, transition: { duration: 0.22, delay: 0.24, ease: [0.22, 1, 0.36, 1] } } : { opacity: 0, y: -8, transition: { duration: 0.1 } }}
        >
          {footer}
        </motion.div>
      )}
    </div>
  )
}

/** A small link under an open stack ("View all", "Minimize"). */
export function StackLink({ children, onClick }: { children: ReactNode; onClick: () => void }): React.JSX.Element {
  return (
    <button onClick={onClick} className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-fg-3 transition-colors hover:text-fg">
      {children}
    </button>
  )
}

/** One card of a stack: a glass slab with a square thumbnail, a quiet line over the title, and whatever goes right. */
export function StackCardBody({ thumb, caption, title, right, bottom, className }: { thumb: ReactNode; caption?: ReactNode; title: ReactNode; right?: ReactNode; bottom?: ReactNode; className?: string }): React.JSX.Element {
  return (
    <div className={cn('glass-strong relative flex h-full items-center gap-3 overflow-hidden rounded-[16px] p-2 pr-2.5 shadow-[0_14px_34px_-14px_rgb(0_0_0/0.85),inset_0_1px_0_rgb(255_255_255/0.07)]', className)}>
      <div className="relative size-11 shrink-0 overflow-hidden rounded-[10px] shadow-[0_6px_14px_-8px_rgb(0_0_0/0.9)] ring-1 ring-white/10">{thumb}</div>
      <div className="min-w-0 flex-1">
        {caption && <div className="truncate text-[10.5px] leading-tight text-fg-3">{caption}</div>}
        <div className="truncate text-[12.5px] leading-snug font-semibold tracking-tight text-fg">{title}</div>
      </div>
      {right}
      {bottom}
    </div>
  )
}

/** The reference's thumbnail: big words stacked in a square, scrolling up slowly and forever (for things with no picture). */
export function WordMarquee({ words, className, style }: { words: string[]; className?: string; style?: React.CSSProperties }): React.JSX.Element {
  const list = (words.length ? words : ['Stitch']).map((w) => w.toUpperCase().slice(0, 7))
  // About half a line a second, like the reference.
  const seconds = Math.max(4, list.length * 2)
  return (
    <div className={cn('relative size-full overflow-hidden bg-grad', className)} style={style}>
      <div className="absolute inset-x-0 top-0 flex flex-col items-center motion-safe:animate-[marquee-y_var(--marquee)_linear_infinite]" style={{ ['--marquee' as string]: `${seconds}s` }}>
        {[...list, ...list].map((w, i) => (
          <span key={i} className="block text-center leading-[0.92] font-black tracking-[-0.04em] text-black/80" style={{ fontSize: Math.min(13, Math.floor(66 / Math.max(4, w.length))) }}>
            {w}
          </span>
        ))}
      </div>
    </div>
  )
}

/** Words for a marquee from a title ("Black clover lies" → BLACK / CLOVER / LIES). */
export function marqueeWords(text: string | undefined): string[] {
  const words = (text ?? '').split(/[\s\-_·:|/]+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
  return (words.length >= 2 ? words : [...words, ...words]).slice(0, 5)
}
