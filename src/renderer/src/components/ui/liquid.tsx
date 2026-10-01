// Liquid switchers: the highlight of every tab / segment switcher moves like a drop of liquid (the user's reference:
// a tab that swells out of its bar and slides with a liquid lag). One measurement hook and two looks:
//   - `LiquidPill`  — pill / segment switchers (Segmented, the music studio's header, chips): the highlight travels
//     with its leading edge running ahead and the trailing edge catching up, thinning at the waist while it's
//     stretched, then settles.
//   - `LiquidUnderline` — underline tabs (`Tabs`): the baseline swells into a lit mound under the active tab
//     (`components/shell/liquid.ts`), and the mound slides along it, stretching as it goes.
// Items carry `data-liquid="<key>"` inside a positioned container; the indicator is measured from layout (offsets,
// not transforms), so it lands where the item is, and follows resizes. Only clip-path / SVG paths and opacity change.
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { animate, motion, useMotionValue, useReducedMotion, type MotionValue } from 'motion/react'
import { cn } from '@/lib/utils'
import { liquidPath } from '@/components/shell/liquid'

type Axis = 'x' | 'y'

/** The edge moving in the travel direction leads (stiff); the other trails (soft) — the stretch. */
const LEAD = { type: 'spring', stiffness: 560, damping: 40, mass: 0.8 } as const
const TRAIL = { type: 'spring', stiffness: 230, damping: 26, mass: 1 } as const
/** Across the axis (row height changes, wrapping): no stretch. */
const CROSS = { type: 'spring', stiffness: 420, damping: 38 } as const

export interface LiquidEdges {
  /** Along the axis: start and end of the highlight (px in the container). */
  a: MotionValue<number>
  b: MotionValue<number>
  /** Across: start and size. */
  c: MotionValue<number>
  size: MotionValue<number>
  /** Width (or height) of the item it's going to — the stretch is measured against it. */
  natural: MotionValue<number>
  /** 1 while an item is active, 0 when none is. */
  on: MotionValue<number>
}

/**
 * Tracks the active item (`[data-liquid="<active>"]` inside `container`) with two springs. `deps` re-measure when the
 * items themselves change (labels, counts) without the active key changing.
 */
export function useLiquidEdges(container: RefObject<HTMLElement | null>, active: string | undefined, axis: Axis = 'x', deps: unknown[] = []): LiquidEdges {
  const a = useMotionValue(0)
  const b = useMotionValue(0)
  const c = useMotionValue(0)
  const size = useMotionValue(0)
  const natural = useMotionValue(0)
  const on = useMotionValue(0)
  const placed = useRef(false)
  const reduce = useReducedMotion()

  const measure = useCallback((): { a: number; b: number; c: number; size: number } | null => {
    const root = container.current
    if (!root || active === undefined) return null
    const el = root.querySelector<HTMLElement>(`[data-liquid="${CSS.escape(active)}"]`)
    if (!el) return null
    // Offsets from the container's padding box (layout positions, so transforms mid-animation don't count),
    // through any positioned wrappers in between.
    let x = 0
    let y = 0
    let n: HTMLElement | null = el
    while (n && n !== root) {
      x += n.offsetLeft
      y += n.offsetTop
      const parent = n.offsetParent as HTMLElement | null
      if (parent === root) n = root
      else if (!parent || !root.contains(parent)) n = null
      else {
        x += parent.clientLeft
        y += parent.clientTop
        n = parent
      }
    }
    if (n !== root) {
      // The container isn't positioned: fall back to rects (right while nothing is mid-transform).
      const r = el.getBoundingClientRect()
      const o = root.getBoundingClientRect()
      x = r.left - o.left + root.scrollLeft - root.clientLeft
      y = r.top - o.top + root.scrollTop - root.clientTop
    }
    return axis === 'x' ? { a: x, b: x + el.offsetWidth, c: y, size: el.offsetHeight } : { a: y, b: y + el.offsetHeight, c: x, size: el.offsetWidth }
  }, [container, active, axis])

  const place = useCallback(
    (jump: boolean) => {
      const m = measure()
      if (!m) {
        void animate(on, 0, { duration: jump ? 0 : 0.2 })
        return
      }
      natural.set(m.b - m.a)
      if (jump || !placed.current || reduce || on.get() < 0.05) {
        a.set(m.a)
        b.set(m.b)
        c.set(m.c)
        size.set(m.size)
        on.set(1)
        placed.current = true
        return
      }
      const forward = m.a + m.b > a.get() + b.get()
      void animate(a, m.a, forward ? TRAIL : LEAD)
      void animate(b, m.b, forward ? LEAD : TRAIL)
      void animate(c, m.c, CROSS)
      void animate(size, m.size, CROSS)
      void animate(on, 1, { duration: 0.15 })
    },
    [measure, a, b, c, size, natural, on, reduce]
  )

  useLayoutEffect(() => {
    place(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place, ...deps])

  // Layout changes (fonts loading, the window or a count changing width): follow at once.
  useEffect(() => {
    const root = container.current
    if (!root) return
    const ro = new ResizeObserver(() => place(true))
    ro.observe(root)
    for (const el of root.querySelectorAll<HTMLElement>('[data-liquid]')) ro.observe(el)
    return () => ro.disconnect()
  }, [container, place])

  return { a, b, c, size, natural, on }
}

const r1 = (n: number): number => Math.round(n * 10) / 10

/**
 * A value computed from motion values, recomputed on each change and whenever it (re)subscribes. (useTransform batches
 * its update into the next frame; React's dev double-mount cancels that frame and nothing changes afterwards, so a
 * switcher that never moves would keep its empty first shape.)
 */
function useDerived<T>(inputs: MotionValue<number>[], compute: () => T): MotionValue<T> {
  const out = useMotionValue(compute())
  const fn = useRef(compute)
  fn.current = compute
  useLayoutEffect(() => {
    const update = (): void => out.set(fn.current())
    update()
    const subs = inputs.map((v) => v.on('change', update))
    return () => subs.forEach((off) => off())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [out, ...inputs])
  return out
}

/**
 * A pill from a to b (across: c … c + size) whose middle thins while it's stretched past its natural length — the
 * drop in travel. `round` = corner radius (capped at half the pill's thickness).
 */
export function liquidPillPath(axis: Axis, a: number, b: number, c: number, size: number, natural: number, round: number): string {
  const len = Math.max(0, b - a)
  if (len < 1 || size < 1) return 'M0 0Z'
  const r = Math.max(0, Math.min(round, size / 2, len / 2))
  const w = Math.max(0, Math.min(size * 0.3, (len - natural) * 0.12))
  const m = (a + b) / 2
  const s = a + r
  const e = b - r
  const q = (m - s) * 0.55
  const c1 = c + size
  // Written along x; mapped for y.
  const P = (u: number, v: number): string => (axis === 'x' ? `${r1(u)} ${r1(v)}` : `${r1(v)} ${r1(u)}`)
  // Arc sweep flips when the axes swap (x ↔ y mirrors the plane).
  const sw = axis === 'x' ? 1 : 0
  return [
    `M${P(s, c)}`,
    `C${P(s + q, c)} ${P(m - q, c + w)} ${P(m, c + w)}`,
    `C${P(m + q, c + w)} ${P(e - q, c)} ${P(e, c)}`,
    `A${r1(r)} ${r1(r)} 0 0 ${sw} ${P(b, c + r)}`,
    `L${P(b, c1 - r)}`,
    `A${r1(r)} ${r1(r)} 0 0 ${sw} ${P(e, c1)}`,
    `C${P(e - q, c1)} ${P(m + q, c1 - w)} ${P(m, c1 - w)}`,
    `C${P(m - q, c1 - w)} ${P(s + q, c1)} ${P(s, c1)}`,
    `A${r1(r)} ${r1(r)} 0 0 ${sw} ${P(a, c1 - r)}`,
    `L${P(a, c + r)}`,
    `A${r1(r)} ${r1(r)} 0 0 ${sw} ${P(s, c)}`,
    'Z'
  ].join('')
}

/**
 * The travelling highlight for a pill / segment switcher. Put it first inside the switcher's (positioned) container;
 * `className` is the highlight's surface (e.g. `clay`, or `bg-white/[0.08]`), `rim` an optional outline class for its
 * edge (an SVG stroke along the same path), `lift` a drop shadow under it (true: the raised-clay one; a string: your own
 * `drop-shadow-…` classes — outer box-shadows would be clipped with the waist).
 */
export function LiquidPill({
  edges,
  axis = 'x',
  round = 999,
  className,
  rim,
  lift
}: {
  edges: LiquidEdges
  axis?: Axis
  round?: number
  className?: string
  rim?: string
  lift?: boolean | string
}): React.JSX.Element {
  // The surface is the pill's own box (so its clay light and inner shadows sit on its edges); the clip only takes
  // the waist out of it while it's stretched.
  const inputs = [edges.a, edges.b, edges.size, edges.natural]
  const len = useDerived(inputs, () => Math.max(0, edges.b.get() - edges.a.get()))
  const path = useDerived(inputs, () => liquidPillPath(axis, 0, Math.max(0, edges.b.get() - edges.a.get()), 0, edges.size.get(), edges.natural.get(), round))
  const clipPath = useDerived(inputs, () => `path('${path.get()}')`)
  const radius = useDerived(inputs, () => Math.max(0, Math.min(round, edges.size.get() / 2, (edges.b.get() - edges.a.get()) / 2)))
  const box =
    axis === 'x'
      ? { x: edges.a, y: edges.c, width: len, height: edges.size, borderRadius: radius }
      : { x: edges.c, y: edges.a, width: edges.size, height: len, borderRadius: radius }
  return (
    <motion.div aria-hidden className={cn('pointer-events-none absolute top-0 left-0', lift === true ? 'drop-shadow-[0_2px_3px_rgb(0_0_0/0.45)]' : lift || undefined)} style={{ ...box, opacity: edges.on }}>
      <motion.div className={cn('absolute inset-0', className)} style={{ clipPath, borderRadius: radius }} />
      {rim && (
        <svg className="absolute inset-0 size-full overflow-visible">
          <motion.path d={path} className={cn('fill-none', rim)} />
        </svg>
      )}
    </motion.div>
  )
}

/**
 * A switcher row (or column) with the liquid highlight behind its active item: children mark themselves with
 * `data-liquid="<key>"` and render above it (give their content `relative` if they have no position of their own).
 * `surface` / `rim` / `round` / `lift` style the highlight like `LiquidPill`. `boxRef` when the caller needs the
 * container too (scrolling it into view…).
 */
export function LiquidGroup({
  active,
  axis = 'x',
  surface,
  rim,
  round = 999,
  lift,
  deps = [],
  boxRef,
  className,
  style,
  children,
  ...rest
}: {
  active: string | undefined
  axis?: Axis
  surface?: string
  rim?: string
  round?: number
  lift?: boolean | string
  deps?: unknown[]
  boxRef?: RefObject<HTMLDivElement | null>
  className?: string
  style?: React.CSSProperties
  children: React.ReactNode
} & Omit<React.HTMLAttributes<HTMLDivElement>, 'className' | 'style' | 'children'>): React.JSX.Element {
  const own = useRef<HTMLDivElement>(null)
  const ref = boxRef ?? own
  const edges = useLiquidEdges(ref, active, axis, deps)
  return (
    <div ref={ref} className={cn('relative', className)} style={style} {...rest}>
      <LiquidPill edges={edges} axis={axis} className={surface} rim={rim} round={round} lift={lift} />
      {children}
    </div>
  )
}

/**
 * The baseline of underline tabs and the lit mound that swells out of it under the active tab. Sits along the
 * container's bottom edge (the container draws no border of its own); `height` = how tall the mound gets.
 */
export function LiquidUnderline({ edges, height = 5, className }: { edges: LiquidEdges; height?: number; className?: string }): React.JSX.Element {
  const thick = 1
  const box = height + thick + 8
  const width = useMotionValue(0)
  const svg = useRef<SVGSVGElement>(null)
  useLayoutEffect(() => {
    const el = svg.current
    if (!el) return
    const ro = new ResizeObserver(() => width.set(el.clientWidth))
    ro.observe(el)
    width.set(el.clientWidth)
    return () => ro.disconnect()
  }, [width])
  const mound = useDerived([edges.a, edges.b, edges.natural, edges.on, width], () => {
    const [a, b, natural, on, w] = [edges.a.get(), edges.b.get(), edges.natural.get(), edges.on.get(), width.get()]
    const len = b - a
    const stretch = Math.max(0, len - natural)
    const shoulder = 12
    return liquidPath(
      { thick, round: 0, start: -shoulder * 2, end: Math.max(w, b + shoulder * 2) + shoulder * 2, at: (a + b) / 2, depth: height * on * (1 - Math.min(0.35, stretch / 400)), radius: shoulder, crown: Math.max(0, len / 2 - 4), stretch: 0 },
      { side: 'top', y0: box }
    )
  })
  const x1 = useDerived([edges.a], () => edges.a.get() - 14)
  const x2 = useDerived([edges.b], () => edges.b.get() + 14)
  const id = useRef(`lq-${Math.random().toString(36).slice(2, 8)}`).current
  return (
    <svg ref={svg} aria-hidden className={cn('pointer-events-none absolute left-0 w-full overflow-visible', className)} style={{ bottom: 0, height: box }}>
      <defs>
        <motion.linearGradient id={id} gradientUnits="userSpaceOnUse" x1={x1} x2={x2} y1={0} y2={0}>
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0" />
          <stop offset="0.2" stopColor="var(--accent)" />
          <stop offset="0.8" stopColor="var(--accent-2)" />
          <stop offset="1" stopColor="var(--accent-2)" stopOpacity="0" />
        </motion.linearGradient>
      </defs>
      <rect x="0" y={box - thick} width="100%" height={thick} className="fill-[var(--line)]" />
      <motion.path d={mound} fill={`url(#${id})`} opacity={0.55} style={{ filter: 'blur(4px)' }} />
      <motion.path d={mound} fill={`url(#${id})`} />
    </svg>
  )
}
