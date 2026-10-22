// The loading indicator: a re-creation of creativeocean's "Sssscales" halftone
// wave (codepen.io/creativeocean/pen/pvEWZWv) without GSAP. Columns of dots,
// each dot clipped to its own cell; the columns bob on a staggered sine and in
// every cell a dot slides in from far away while it grows — the pen's timeline
// maths reproduced exactly (see `frame`). One shared requestAnimationFrame
// ticker drives every mounted loader; frames write SVG attributes directly
// (no React state per frame) and stop while a loader is off-screen or the
// window is hidden.
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'
import { decorResting } from '@/lib/idle'

interface Tier {
  /** Columns / rows of the pen's 10×10 grid that are drawn. */
  cols: number[]
  rows: number[]
  /** Dot scale at the start / end of its tween (the pen: 0.133 → 0.8). */
  from: number
  to: number
  /** How far the columns bob (the pen: 11). */
  bob: number
  /** How far across the columns reach towards --accent-2 (%). */
  mix: number
  /** Glow radius in px. */
  glow: number
}

const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]

// Small loaders sample the pen's grid — fewer, bigger dots near its middle
// rows, and a floor on the dot size — so the wave still reads at 14 px.
const TIERS: Record<'xs' | 'sm' | 'lg', Tier> = {
  xs: { cols: [0, 3, 6, 9], rows: [4, 5, 6], from: 0.45, to: 0.85, bob: 4, mix: 35, glow: 1.5 },
  sm: { cols: [0, 2, 4, 6, 8], rows: [3, 4, 5, 6, 7], from: 0.3, to: 0.82, bob: 7, mix: 60, glow: 2.5 },
  lg: { cols: ALL, rows: ALL, from: 0.133, to: 0.8, bob: 11, mix: 100, glow: 4 }
}
type TierName = keyof typeof TIERS

const tierFor = (px: number): TierName => (px <= 18 ? 'xs' : px <= 40 ? 'sm' : 'lg')

/** Best guess of the rendered size from a Tailwind `size-N` class (replaced by a measurement after mount). */
function guessPx(className?: string): number {
  const m = className?.match(/(?:^|\s)size-(\d+(?:\.\d+)?)(?:\s|$)/)
  return m ? Number(m[1]) * 4 : 16
}

// ── Shared ticker ───────────────────────────────────────────────────────────

interface Driver {
  visible: boolean
  draw: (t: number) => void
}

const drivers = new Set<Driver>()
const clock0 = typeof performance !== 'undefined' ? performance.now() : 0
let raf = 0
let io: IntersectionObserver | null = null
const byEl = new WeakMap<Element, Driver>()

/** Seconds on the pen's timeline. It starts at 50 (`tl.play(50)`) so every column is mid-wave. */
const now = (ms = performance.now()): number => 50 + (ms - clock0) / 1000

/**
 * Frames a second the wave is drawn at: its columns bob over 1.5 s, so 30 looks the same as the display's rate — which
 * on a 120 Hz phone redrew every dot (and the glass over it) 120 times a second while anything loaded. 15 while the
 * page is asked to stay calm (a hot phone).
 */
const FPS = 30
const CALM_FPS = 15
let lastDraw = 0

function tick(ms: number): void {
  raf = 0
  if (document.hidden) return
  if (ms - lastDraw < 1000 / (decorResting() ? CALM_FPS : FPS) - 2) {
    raf = requestAnimationFrame(tick)
    return
  }
  lastDraw = ms
  const t = now(ms)
  let any = false
  for (const d of drivers) {
    if (!d.visible) continue
    d.draw(t)
    any = true
  }
  if (any) raf = requestAnimationFrame(tick)
}

function wake(): void {
  if (!raf && !document.hidden && drivers.size) raf = requestAnimationFrame(tick)
}

function observer(): IntersectionObserver | null {
  if (io || typeof IntersectionObserver === 'undefined') return io
  io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const d = byEl.get(e.target)
      if (d) d.visible = e.isIntersecting
    }
    wake()
  })
  document.addEventListener('visibilitychange', wake)
  return io
}

const reducedMotion = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

// ── The wave ────────────────────────────────────────────────────────────────

const HALF_PI = Math.PI / 2

/**
 * One frame of the pen at time `t` (s):
 *  - `.col` → y 0…bob, 1.5 s sine.inOut, yoyo, staggered 3 s across 10 columns
 *    (so column i runs i/3 s late) — a sine yoyo is exactly a cosine;
 *  - each dot → fromTo y (77 − 15.4j → i − 0.2ij), scale (from → to), 1 s
 *    ease 'sine' (out), yoyo with yoyoEase 'sine.in' (GSAP inverts it on the
 *    way back: cos), column i offset by i/10 s. transformOrigin 50% = the
 *    circle's own centre, so it's just cy and r.
 */
function frame(tier: Tier, colEls: SVGGElement[], dots: SVGCircleElement[][], t: number): void {
  const { cols, rows, from, to, bob } = tier
  for (let ci = 0; ci < cols.length; ci++) {
    const i = cols[ci]
    const y = (bob / 2) * (1 - Math.cos((Math.PI * (t - i / 3)) / 1.5))
    colEls[ci].setAttribute('transform', `translate(${ci * 10} ${y.toFixed(2)})`)
    const lt = t - i / 10
    const k = Math.floor(lt)
    const a = (lt - k) * HALF_PI
    const p = k & 1 ? Math.cos(a) : Math.sin(a)
    const r = (5 * (from + (to - from) * p)).toFixed(2)
    const col = dots[ci]
    for (let rj = 0; rj < rows.length; rj++) {
      const j = rows[rj]
      const dy = (77 - 15.4 * j) * (1 - p) + i * (1 - 0.2 * j) * p
      const c = col[rj]
      c.setAttribute('cy', (5 + dy).toFixed(2))
      c.setAttribute('r', r)
    }
  }
}

export interface LoaderProps {
  /** Size in px (width = height). Without it the element is sized by `className` (default `size-4`). */
  size?: number
  className?: string
  style?: CSSProperties
  /**
   * `accent` (default): the theme accents. `current`: the text colour — for loaders on
   * an accent fill. Inside kit primary/accent buttons this happens by itself through
   * `--loader-1` / `--loader-2`.
   */
  tone?: 'accent' | 'current'
  /** Accessible name; makes the loader a `role="status"`. Without it the loader is decorative. */
  label?: string
}

/** The app's loading indicator: the "Sssscales" halftone wave in the theme accents. */
export function Loader({ size, className, style, tone = 'accent', label }: LoaderProps): React.JSX.Element {
  const [tierName, setTierName] = useState<TierName>(() => tierFor(size ?? guessPx(className)))
  const host = useRef<HTMLSpanElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const tier = TIERS[tierName]
  const clip = `ldr-${useStableId()}`

  // Pick the tier from the real size (Tailwind classes, parents, zoom).
  useLayoutEffect(() => {
    const el = host.current
    if (!el || size) return
    const pick = (): void => {
      const r = el.getBoundingClientRect()
      const px = Math.min(r.width, r.height)
      if (px > 0) setTierName(tierFor(px))
    }
    pick()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(pick)
    ro.observe(el)
    return () => ro.disconnect()
  }, [size])

  useLayoutEffect(() => {
    if (size) setTierName(tierFor(size))
  }, [size])

  // Drive the frames.
  useLayoutEffect(() => {
    const root = svg.current
    const el = host.current
    if (!root || !el) return
    const colEls = Array.from(root.querySelectorAll<SVGGElement>('g[data-col]'))
    const dots = colEls.map((g) => Array.from(g.querySelectorAll<SVGCircleElement>('circle')))
    const still = reducedMotion()
    let drawnStill = false
    const d: Driver = {
      visible: true,
      draw: (t) => {
        if (!still) return frame(tier, colEls, dots, t)
        // Reduced motion: one full, calm frame that only breathes.
        if (!drawnStill) {
          frame(tier, colEls, dots, 51.35)
          drawnStill = true
        }
        root.style.opacity = (0.72 + 0.28 * Math.cos((t * Math.PI * 2) / 2.6)).toFixed(3)
      }
    }
    d.draw(now())
    drivers.add(d)
    byEl.set(el, d)
    const obs = observer()
    obs?.observe(el)
    wake()
    return () => {
      drivers.delete(d)
      byEl.delete(el)
      obs?.unobserve(el)
    }
  }, [tier])

  const n = tier.cols.length
  const m = tier.rows.length
  const glowColor = tone === 'current' ? 'color-mix(in oklab, currentColor 45%, transparent)' : 'color-mix(in oklab, var(--loader-1, var(--accent)) 55%, transparent)'
  return (
    <span
      ref={host}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('inline-grid size-4 shrink-0 place-items-center', className)}
      style={size ? { width: size, height: size, ...style } : style}
    >
      <svg
        ref={svg}
        viewBox={`0 0 ${n * 10 - 2} ${m * 10 + tier.bob - 3}`}
        className="block size-full overflow-hidden"
        style={{ filter: `drop-shadow(0 0 ${tier.glow}px ${glowColor})` }}
      >
        <defs>
          <clipPath id={clip}>
            <rect width="10" height="10" />
          </clipPath>
        </defs>
        {tier.cols.map((i, ci) => (
          <g key={`${tierName}-${i}`} data-col="" style={{ fill: columnFill(tone, ci, n, tier.mix) }}>
            {tier.rows.map((j, rj) => (
              <g key={j} transform={`translate(0 ${rj * 10})`} clipPath={`url(#${clip})`}>
                <circle cx="5" cy="5" r="0" />
              </g>
            ))}
          </g>
        ))}
      </svg>
    </span>
  )
}

/** accent → accent-2 across the columns (a stepped horizontal gradient). */
function columnFill(tone: 'accent' | 'current', ci: number, n: number, mix: number): string {
  const f = n > 1 ? ci / (n - 1) : 0
  if (tone === 'current') return `color-mix(in oklab, currentColor ${Math.round(100 - f * 38)}%, transparent)`
  return `color-mix(in oklab, var(--loader-1, var(--accent)) ${Math.round(100 - f * mix)}%, var(--loader-2, var(--accent-2)))`
}

// useId() ids contain ':' / '«»', which aren't safe inside url(#…) everywhere.
let idSeq = 0
function useStableId(): string {
  const [id] = useState(() => (++idSeq).toString(36))
  return id
}
