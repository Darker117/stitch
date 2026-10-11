// The Stitch unicorn mark and wordmark.
//
// The mark wears a holographic foil (the user's "holographic logo" reference): pearl with soft bands of the theme's
// accents drifting across it, a brighter sheen sweeping at another angle and pace, shading where the shape turns
// away, and a fine lit edge. The colours come from the live accent tokens, so it follows the theme / wallpaper.
//
// `LogoReveal` plays the "logo ripple" reference when it mounts: a dot swells into a foil disc with the mark cut out
// of it, the disc hollows into a ring as the mark turns solid, the ring ripples out to nothing, then the mark slides
// over while the wordmark wipes in letter by letter.
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { cn } from '@/lib/utils'
import { LOCKUP, MARK, WORDMARK } from './logo-paths'
import { useSlowLoop } from '@/lib/slow-loops'

const W = MARK.w
const H = MARK.h

/** Pearl tinted toward a colour. */
const pearl = (color: string, pct: number): string => `color-mix(in oklab, oklch(from ${color} l calc(c * 1.25) h) ${pct}%, #f6f3f8)`

/** The bands drift one period every 7 s, the sheen crosses every 4.6 s (moved by `lib/slow-loops`). */
const BANDS_S = 7
const SHEEN_S = 4.6

/**
 * The foil's gradients. `still` drops the drift (reduced motion). The drift is a few pixels a second, so it steps on
 * the shared slow clock (`lib/slow-loops`, 15 fps with the background's drift; it rests while the window is idle)
 * instead of an SVG animation that redrew the logo, and so the whole page, every frame.
 */
function HoloDefs({ id, still }: { id: string; still?: boolean }): React.JSX.Element {
  const mid = 'color-mix(in oklab, var(--accent) 50%, var(--accent-2))'
  const bands = useRef<SVGLinearGradientElement>(null)
  const sheen = useRef<SVGLinearGradientElement>(null)
  // On screen = the svg the gradients paint (they have no box of their own).
  const host = useMemo(() => ({ get current(): Element | null { return bands.current?.ownerSVGElement ?? null } }), [])
  useSlowLoop(
    host,
    (t) => {
      const a = (t % BANDS_S) / BANDS_S
      const b = (t % SHEEN_S) / SHEEN_S
      bands.current?.setAttribute('gradientTransform', `translate(${(W * 1.15 * a).toFixed(2)} ${(H * 0.55 * a).toFixed(2)})`)
      sheen.current?.setAttribute('gradientTransform', `translate(${(W * 0.8 * b).toFixed(2)} ${(-H * b).toFixed(2)})`)
    },
    15,
    !still
  )
  return (
    <>
      {/* Pearl and accent bands, repeating along a diagonal and drifting one period every 7 s. */}
      <linearGradient ref={bands} id={`${id}-h`} gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={W * 1.15} y2={H * 0.55} spreadMethod="repeat">
        <stop offset="0" style={{ stopColor: pearl('var(--accent)', 34) }} />
        <stop offset="0.17" style={{ stopColor: pearl('var(--accent)', 82) }} />
        <stop offset="0.33" style={{ stopColor: pearl(mid, 44) }} />
        <stop offset="0.5" style={{ stopColor: pearl('var(--accent-2)', 84) }} />
        <stop offset="0.67" style={{ stopColor: pearl(mid, 62) }} />
        <stop offset="0.83" style={{ stopColor: pearl('var(--accent)', 56) }} />
        <stop offset="1" style={{ stopColor: pearl('var(--accent)', 34) }} />
      </linearGradient>
      {/* A narrow bright sheen crossing the other way, at its own pace. */}
      <linearGradient ref={sheen} id={`${id}-s`} gradientUnits="userSpaceOnUse" x1={0} y1={H} x2={W * 0.8} y2={0} spreadMethod="repeat">
        <stop offset="0" stopColor="#fff" stopOpacity="0" />
        <stop offset="0.38" stopColor="#fff" stopOpacity="0" />
        <stop offset="0.5" stopColor="#fff" stopOpacity="0.85" />
        <stop offset="0.62" stopColor="#fff" stopOpacity="0" />
        <stop offset="1" stopColor="#fff" stopOpacity="0" />
      </linearGradient>
      {/* Shading where the shape turns away (lower left), so it reads as a surface. */}
      <radialGradient id={`${id}-d`} gradientUnits="userSpaceOnUse" cx={W * 0.25} cy={H * 1.02} r={H * 0.85}>
        <stop offset="0" style={{ stopColor: 'color-mix(in oklab, var(--accent-2) 35%, #000)', stopOpacity: 0.55 }} />
        <stop offset="1" stopColor="#000" stopOpacity="0" />
      </radialGradient>
    </>
  )
}

/** The mark in foil: bands, sheen, shading and a lit edge. */
function HoloMark({ id }: { id: string }): React.JSX.Element {
  return (
    <>
      <path fill={`url(#${id}-h)`} fillRule="evenodd" d={MARK.d} />
      <path fill={`url(#${id}-s)`} fillRule="evenodd" d={MARK.d} opacity={0.5} style={{ mixBlendMode: 'screen' }} />
      <path fill={`url(#${id}-d)`} fillRule="evenodd" d={MARK.d} />
      <path fill="none" stroke="#fff" strokeOpacity={0.32} strokeWidth={W / 150} d={MARK.d} />
    </>
  )
}

/** The Stitch unicorn mark. `size` is the height in px. */
export function LogoMark({ size = 26, className }: { size?: number; className?: string }): React.JSX.Element {
  const id = useId().replace(/:/g, '')
  const still = !!useReducedMotion()
  return (
    <svg width={(size * W) / H} height={size} viewBox={`0 0 ${W} ${H}`} className={cn('shrink-0', className)} aria-hidden>
      <defs>
        <HoloDefs id={id} still={still} />
      </defs>
      <HoloMark id={id} />
    </svg>
  )
}

/** The “stitch” wordmark. Uses currentColor so it reads on dark and light surfaces. */
export function Wordmark({ height = 16, className }: { height?: number; className?: string }): React.JSX.Element {
  return (
    <svg width={(height * WORDMARK.w) / WORDMARK.h} height={height} viewBox={`0 0 ${WORDMARK.w} ${WORDMARK.h}`} className={cn('shrink-0', className)} aria-label="stitch">
      <path fill="currentColor" fillRule="evenodd" d={WORDMARK.d} />
    </svg>
  )
}

/** Mark + wordmark lockup, proportioned like the brand artwork (the horn overhangs the “s”). `height` is the mark height. */
export function LogoLockup({ height = 40, className, ink }: { height?: number; className?: string; ink?: string }): React.JSX.Element {
  const id = useId().replace(/:/g, '')
  const still = !!useReducedMotion()
  const totalW = W + LOCKUP.gap + WORDMARK.w
  const totalH = Math.max(H, LOCKUP.dy + WORDMARK.h)
  return (
    <svg width={(height * totalW) / totalH} height={height} viewBox={`0 0 ${totalW} ${totalH}`} className={cn('shrink-0', className)} aria-label="Stitch">
      <defs>
        <HoloDefs id={id} still={still} />
      </defs>
      <HoloMark id={id} />
      <path transform={`translate(${W + LOCKUP.gap} ${LOCKUP.dy})`} fill={ink ?? 'currentColor'} fillRule="evenodd" d={WORDMARK.d} />
    </svg>
  )
}

// ─── The ripple reveal ──────────────────────────────────────────────────────

/** Read off the reference at 30 fps: the disc grows (0–0.5 s), hollows (0.5–0.8 s), the ring fades (to 1.15 s). */
const T = 1.2
const at = (s: number): number => s / T
/** Disc radius in mark units (it clears the mark with a margin). */
const R = H * 0.66
const EASE_OUT = [0.22, 1, 0.36, 1] as const

/**
 * The mark with its ripple: a foil disc with the mark cut out swells from a dot, hollows into a ring while the mark
 * turns solid, and the ring ripples out. `run` replays it (a new number); the mark simply shows when reduced motion.
 * Also the dock's toggle when it takes the brand's place in the corner (it ripples in as it lands there).
 */
export function RippleMark({ size, run, lead = 0 }: { size: number; run: number; /** Seconds before it starts (after the window has painted). */ lead?: number }): React.JSX.Element {
  const raw = useId().replace(/:/g, '')
  const id = `${raw}-${run}`
  const still = !!useReducedMotion()
  const cx = W / 2
  const cy = H / 2
  if (still || run < 0) return <LogoMark size={size} />
  const kf = { duration: T, ease: 'linear' as const, delay: lead }
  return (
    <svg width={(size * W) / H} height={size} viewBox={`0 0 ${W} ${H}`} className="shrink-0 overflow-visible" aria-hidden>
      <defs>
        <HoloDefs id={id} />
        <mask id={`${id}-m`} maskUnits="userSpaceOnUse" x={cx - R * 1.6} y={cy - R * 1.6} width={R * 3.2} height={R * 3.2}>
          <rect x={cx - R * 1.6} y={cy - R * 1.6} width={R * 3.2} height={R * 3.2} fill="#fff" />
          {/* the mark cut out of the disc, turning in as it grows */}
          <motion.path
            d={MARK.d}
            fillRule="evenodd"
            fill="#000"
            initial={{ rotate: -28, scale: 0.6 }}
            animate={{ rotate: 0, scale: 1 }}
            transition={{ duration: 0.5, ease: EASE_OUT, delay: lead }}
          />
          {/* the hollow that turns the disc into a ring */}
          <motion.circle cx={cx} cy={cy} fill="#000" initial={{ r: 0 }} animate={{ r: [0, 0, R * 0.86, R * 1.17] }} transition={{ ...kf, times: [0, at(0.5), at(0.8), at(1.15)], ease: ['linear', EASE_OUT, 'easeOut'] }} />
        </mask>
      </defs>
      {/* the foil disc (then ring) */}
      <motion.circle
        cx={cx}
        cy={cy}
        fill={`url(#${id}-h)`}
        mask={`url(#${id}-m)`}
        initial={{ r: 0, opacity: 1 }}
        animate={{ r: [0, R, R * 1.04, R * 1.18], opacity: [1, 1, 1, 0] }}
        transition={{ ...kf, times: [0, at(0.5), at(0.8), at(1.15)], ease: [EASE_OUT, 'easeOut', 'easeOut'] }}
      />
      {/* the mark, solid once the disc hollows */}
      <motion.g
        initial={{ opacity: 0, scale: 0.92 }}
        animate={{ opacity: [0, 0, 1, 1], scale: [0.92, 0.92, 1, 1] }}
        transition={{ ...kf, times: [0, at(0.48), at(0.72), 1], ease: ['linear', EASE_OUT, 'linear'] }}
      >
        <HoloMark id={id} />
      </motion.g>
    </svg>
  )
}

/**
 * The mark and wordmark side by side (title bars), revealed with the ripple when it first shows: the mark ripples
 * where the lockup's middle is, slides over to its place and the wordmark wipes in after it. Hovering replays the
 * ripple (at most every few seconds); the wordmark stays.
 */
export function LogoReveal({
  size = 24,
  wordHeight = 14,
  gap = 8,
  className,
  intro = true,
  lead: introLead = 0.4,
  markHidden = false
}: {
  size?: number
  wordHeight?: number
  gap?: number
  className?: string
  intro?: boolean
  /** Seconds before the launch ripple starts (a window that is still painting needs a beat). */
  lead?: number
  /** Something sits in the mark's place (the phone's floating base dropped on it): only the wordmark shows. */
  markHidden?: boolean
}): React.JSX.Element {
  const still = !!useReducedMotion()
  const [run, setRun] = useState(intro && !still ? 0 : -1)
  const last = useRef(Date.now())
  const markW = (size * W) / H
  const wordW = (wordHeight * WORDMARK.w) / WORDMARK.h
  const toCenter = (markW + gap + wordW) / 2 - markW / 2
  const first = run === 0
  // On launch the window is still painting: start a beat later so the dot's first growth is seen.
  const lead = first ? introLead : 0
  useEffect(() => {
    if (still) setRun(-1)
  }, [still])
  return (
    <span
      className={cn('relative inline-flex items-center transition-[gap] duration-200', className)}
      style={{ gap }}
      onPointerEnter={() => {
        if (still || Date.now() - last.current < 3500) return
        last.current = Date.now()
        setRun((n) => (n < 0 ? 1 : n + 1))
      }}
    >
      <motion.span
        className="inline-flex"
        initial={first ? { x: toCenter } : false}
        animate={{ x: 0 }}
        transition={{ delay: lead + 1.05, duration: 0.6, ease: [0.65, 0, 0.35, 1] }}
      >
        {/* `data-logo-mark`: where the phone's floating base lands when it's dropped on the logo. */}
        <span data-logo-mark className="inline-flex transition-opacity duration-200" style={{ opacity: markHidden ? 0 : 1 }}>
          <RippleMark key={run} size={size} run={run} lead={lead} />
        </span>
      </motion.span>
      <motion.span
        className="mt-0.5 inline-flex text-fg"
        initial={first ? { opacity: 0, maskPosition: '100% 0%' } : false}
        animate={{ opacity: 1, maskPosition: '0% 0%' }}
        transition={{ delay: lead + 1.15, duration: 0.75, ease: [0.33, 0, 0.2, 1] }}
        style={
          first
            ? {
                maskImage: 'linear-gradient(90deg, #000 40%, rgb(0 0 0 / 0.35) 50%, transparent 60%)',
                maskSize: '260% 100%'
              }
            : undefined
        }
      >
        <Wordmark height={wordHeight} />
      </motion.span>
    </span>
  )
}
