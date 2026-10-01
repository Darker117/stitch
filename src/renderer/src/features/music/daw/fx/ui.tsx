// Small building blocks for the rack and the plugin browser: the knob, value formatting, a canvas that
// redraws each frame while it is live, theme colours for canvas drawing, and param controls by type.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from 'motion/react'
import { LiquidGroup } from '@/components/ui/liquid'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import type { FxParamSpec } from '../contract'
import { clamp, num, type FxValue } from './dsp'

// ─── Values ──────────────────────────────────────────────────────────────────

export function formatValue(spec: FxParamSpec, v: FxValue): string {
  if (spec.type === 'bool') return v ? 'On' : 'Off'
  if (spec.type === 'select') return spec.options?.find((o) => o.value === v)?.label ?? String(v).replace(/^asset:.*/, 'Custom')
  const n = num(v, 0)
  const u = spec.unit ?? ''
  if (u === 'Hz') return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 1 : 2)}k` : `${n < 10 ? n.toFixed(2) : Math.round(n)}`
  if (u === 'ms') return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`
  if (u === 'dB') return `${n > 0 ? '+' : ''}${n.toFixed(Math.abs(n) < 10 ? 1 : 0)}`
  if (u === ':1') return `${n.toFixed(n < 10 ? 1 : 0)}:1`
  if (u === '%') return `${Math.round(n)}%`
  if (u === 'st') return `${n > 0 ? '+' : ''}${Number.isInteger(n) ? n : n.toFixed(1)}`
  if (u === 's') return `${n.toFixed(1)} s`
  const step = spec.step ?? 1
  return step >= 1 ? String(Math.round(n)) : n.toFixed(step >= 0.1 ? 1 : 2)
}

/** The unit shown after a formatted value (formatValue already includes it for ms/%/:1). */
export function unitSuffix(spec: FxParamSpec): string {
  return spec.unit === 'Hz' ? 'Hz' : spec.unit === 'dB' ? 'dB' : spec.unit === 'st' ? 'st' : spec.unit === 'ct' ? 'ct' : spec.unit === '×' ? '×' : ''
}

/** Value ↔ 0–1 knob position (log for frequencies and times). */
export function toNorm(spec: FxParamSpec, v: number): number {
  const lo = spec.min ?? 0
  const hi = spec.max ?? 1
  if (spec.log && lo > 0) return Math.log(clamp(v, lo, hi) / lo) / Math.log(hi / lo)
  return (clamp(v, lo, hi) - lo) / (hi - lo || 1)
}
export function fromNorm(spec: FxParamSpec, x: number): number {
  const lo = spec.min ?? 0
  const hi = spec.max ?? 1
  const t = clamp(x, 0, 1)
  let v = spec.log && lo > 0 ? lo * Math.pow(hi / lo, t) : lo + (hi - lo) * t
  const step = spec.step
  if (step && step > 0) v = Math.round(v / step) * step
  return clamp(Number(v.toFixed(6)), lo, hi)
}

// ─── Knob ────────────────────────────────────────────────────────────────────

const ARC = 270
const polar = (cx: number, cy: number, r: number, deg: number): [number, number] => {
  const a = ((deg - 90) * Math.PI) / 180
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)]
}
function arcPath(cx: number, cy: number, r: number, from: number, to: number): string {
  const [x1, y1] = polar(cx, cy, r, from)
  const [x2, y2] = polar(cx, cy, r, to)
  const large = Math.abs(to - from) > 180 ? 1 : 0
  return `M ${x1} ${y1} A ${r} ${r} 0 ${large} ${to > from ? 1 : 0} ${x2} ${y2}`
}

/**
 * A rotary knob: drag up/down (Shift = fine), scroll, arrow keys; double-click resets. Bipolar ranges
 * (−x…+x) fill from the centre.
 */
export function Knob({
  spec,
  value,
  onChange,
  size = 34,
  label,
  disabled,
  className
}: {
  spec: FxParamSpec
  value: number
  onChange: (v: number) => void
  size?: number
  label?: string
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  const [drag, setDrag] = useState(false)
  const start = useRef<{ y: number; norm: number } | null>(null)
  const norm = toNorm(spec, value)
  const bipolar = (spec.min ?? 0) < 0 && (spec.max ?? 0) > 0 && !spec.log
  const zero = bipolar ? toNorm(spec, 0) : 0
  const start0 = -ARC / 2
  const angle = start0 + norm * ARC
  const zeroAngle = start0 + zero * ARC
  const c = size / 2
  const r = size / 2 - 3
  const set = (n: number): void => {
    const v = fromNorm(spec, n)
    if (v !== value) onChange(v)
  }
  return (
    <div className={cn('flex min-w-0 flex-col items-center gap-0.5 select-none', disabled && 'pointer-events-none opacity-40', className)}>
      <motion.div
        role="slider"
        tabIndex={0}
        aria-label={label ?? spec.label}
        aria-valuemin={spec.min}
        aria-valuemax={spec.max}
        aria-valuenow={value}
        aria-valuetext={`${formatValue(spec, value)} ${unitSuffix(spec)}`}
        whileTap={{ scale: 0.94 }}
        transition={springSnappy}
        className="relative cursor-ns-resize touch-none rounded-full outline-none focus-visible:shadow-[var(--ring)]"
        style={{ width: size, height: size }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          start.current = { y: e.clientY, norm }
          setDrag(true)
        }}
        onPointerMove={(e) => {
          if (!start.current) return
          const k = e.shiftKey ? 0.001 : 0.005
          set(start.current.norm + (start.current.y - e.clientY) * k)
        }}
        onPointerUp={() => {
          start.current = null
          setDrag(false)
        }}
        onPointerCancel={() => {
          start.current = null
          setDrag(false)
        }}
        onDoubleClick={() => onChange(num(spec.default as number, value))}
        onWheel={(e) => {
          e.stopPropagation()
          set(norm + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 0.005 : 0.02))
        }}
        onKeyDown={(e) => {
          const d = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0
          if (!d) return
          e.preventDefault()
          set(norm + d * (e.shiftKey ? 0.005 : 0.02))
        }}
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="overflow-visible">
          <defs>
            <linearGradient id="knob-grad" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" stopColor="var(--accent-2)" />
              <stop offset="100%" stopColor="var(--accent)" />
            </linearGradient>
          </defs>
          <circle cx={c} cy={c} r={r - 3.5} fill="rgb(255 255 255 / 0.045)" stroke="rgb(255 255 255 / 0.08)" />
          <path d={arcPath(c, c, r, start0, start0 + ARC)} stroke="rgb(255 255 255 / 0.1)" strokeWidth={2.5} fill="none" strokeLinecap="round" />
          {Math.abs(angle - zeroAngle) > 0.5 && (
            <path d={arcPath(c, c, r, Math.min(zeroAngle, angle), Math.max(zeroAngle, angle))} stroke="url(#knob-grad)" strokeWidth={2.5} fill="none" strokeLinecap="round" />
          )}
          <line x1={polar(c, c, r * 0.18, angle)[0]} y1={polar(c, c, r * 0.18, angle)[1]} x2={polar(c, c, r - 5, angle)[0]} y2={polar(c, c, r - 5, angle)[1]} stroke="var(--fg)" strokeWidth={2} strokeLinecap="round" />
        </svg>
        {drag && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            className="pointer-events-none absolute -top-7 left-1/2 z-20 -translate-x-1/2 rounded-md border border-line-strong bg-[var(--panel-solid)] px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-fg tabular-nums shadow-lg"
          >
            {formatValue(spec, value)} {unitSuffix(spec)}
          </motion.div>
        )}
      </motion.div>
      <div className="max-w-full truncate text-[10px] leading-tight font-semibold tracking-wide text-fg-2">{label ?? spec.label}</div>
      <div className="text-[10px] leading-tight text-fg-3 tabular-nums">
        {formatValue(spec, value)}
        {unitSuffix(spec) && <span className="ml-0.5">{unitSuffix(spec)}</span>}
      </div>
    </div>
  )
}

/** Tiny segmented pills (shapes, modes). */
export function Pills({ value, options, onChange, className }: { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; className?: string }): React.JSX.Element {
  // The app's segmented switch at rack size: a milled rail, the raised clay pill travelling like a drop.
  return (
    <LiquidGroup active={value} surface="clay" round={6} lift className={cn('milled flex flex-wrap items-center gap-0.5 rounded-lg p-0.5', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          role="tab"
          aria-selected={o.value === value}
          data-liquid={o.value}
          onClick={() => onChange(o.value)}
          className={cn('relative h-5 rounded-md px-1.5 text-[10px] font-semibold transition-colors duration-200', o.value === value ? 'text-fg' : 'text-fg-3 hover:text-fg')}
        >
          {o.label}
        </button>
      ))}
    </LiquidGroup>
  )
}

/** On/off chip for bool params. */
export function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  return (
    <button
      onClick={() => onChange(!value)}
      aria-pressed={value}
      data-on={value || undefined}
      className={cn('clay-btn inline-flex h-5.5 items-center gap-1 rounded-md px-1.5 text-[10px] font-semibold', value ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}
    >
      <span className={cn('size-1.5 rounded-full transition-colors', value ? 'bg-accent shadow-[0_0_6px_var(--accent)]' : 'bg-white/20')} />
      {label}
    </button>
  )
}

/** A compact dropdown for long option lists (note divisions). */
export function MiniSelect({ value, options, onChange, label }: { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; label?: string }): React.JSX.Element {
  return (
    <label className="inline-flex h-5.5 items-center gap-1 rounded-md border border-line bg-white/[0.03] pr-1 pl-1.5 text-[10px] font-semibold text-fg-2 hover:border-line-strong">
      {label && <span className="text-fg-3">{label}</span>}
      <select value={value} onChange={(e) => onChange(e.target.value)} className="cursor-pointer bg-transparent text-fg outline-none [&>option]:bg-[var(--panel-solid)]">
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  )
}

// ─── Canvas ──────────────────────────────────────────────────────────────────

export interface Palette {
  accent: string
  accent2: string
  fg: string
  fg2: string
  fg3: string
  line: string
  danger: string
  success: string
}

let palette: Palette | null = null
let paletteAt = 0

/** Theme colours for canvas drawing (re-read twice a second, so wallpaper accents follow). */
export function colors(): Palette {
  const now = performance.now()
  if (!palette || now - paletteAt > 500) {
    const cs = getComputedStyle(document.documentElement)
    const v = (k: string, d: string): string => cs.getPropertyValue(k).trim() || d
    palette = {
      accent: v('--accent', '#f08a6c'),
      accent2: v('--accent-2', '#8c84e6'),
      fg: v('--fg', '#eeebf5'),
      fg2: v('--fg-2', '#aaa4b9'),
      fg3: v('--fg-3', '#6d687c'),
      line: 'rgba(255,255,255,0.07)',
      danger: v('--danger', '#f06f7e'),
      success: v('--success', '#6fd4a4')
    }
    paletteAt = now
  }
  return palette
}

/** A colour with alpha (works for #rgb/#rrggbb and rgb() values). */
export function alpha(color: string, a: number): string {
  if (color.startsWith('#')) {
    const h = color.length === 4 ? color.replace(/#(.)(.)(.)/, '#$1$1$2$2$3$3') : color
    const n = parseInt(h.slice(1, 7), 16)
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
  }
  return `color-mix(in srgb, ${color} ${Math.round(a * 100)}%, transparent)`
}

export type Draw = (g: CanvasRenderingContext2D, w: number, h: number, t: number) => void

/**
 * A crisp canvas (device pixels) that redraws every frame while `live`, otherwise when `deps` change.
 * Pointer handlers get coordinates in CSS pixels.
 */
export function FxCanvas({ draw, live, deps = [], className, children, ...rest }: { draw: Draw; live?: boolean; deps?: unknown[]; className?: string; children?: ReactNode } & Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawRef = useRef(draw)
  drawRef.current = draw
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])
  useEffect(() => {
    const cv = canvas.current
    if (!cv || !size.w || !size.h) return
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    cv.width = Math.round(size.w * dpr)
    cv.height = Math.round(size.h * dpr)
    const g = cv.getContext('2d')
    if (!g) return
    const paint = (t: number): void => {
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.clearRect(0, 0, size.w, size.h)
      drawRef.current(g, size.w, size.h, t / 1000)
    }
    if (!live) {
      paint(performance.now())
      return
    }
    let raf = 0
    let visible = true
    const io = new IntersectionObserver(([e]) => (visible = e.isIntersecting))
    io.observe(cv)
    const loop = (t: number): void => {
      if (visible && !document.hidden) paint(t)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => {
      cancelAnimationFrame(raf)
      io.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h, live, ...deps])
  return (
    <div ref={box} className={cn('relative overflow-hidden', className)} {...rest}>
      <canvas ref={canvas} className="absolute inset-0 size-full" />
      {children}
    </div>
  )
}

/** Faint grid lines for graphs. */
export function grid(g: CanvasRenderingContext2D, w: number, h: number, cols: number, rows: number): void {
  g.strokeStyle = 'rgba(255,255,255,0.05)'
  g.lineWidth = 1
  g.beginPath()
  for (let i = 1; i < cols; i++) {
    const x = Math.round((w * i) / cols) + 0.5
    g.moveTo(x, 0)
    g.lineTo(x, h)
  }
  for (let j = 1; j < rows; j++) {
    const y = Math.round((h * j) / rows) + 0.5
    g.moveTo(0, y)
    g.lineTo(w, y)
  }
  g.stroke()
}

/** Stroke a polyline with the accent gradient, optionally filling under it. */
export function curve(g: CanvasRenderingContext2D, pts: [number, number][], w: number, h: number, opts: { fill?: boolean; width?: number; baseline?: number } = {}): void {
  if (pts.length < 2) return
  const p = colors()
  const grad = g.createLinearGradient(0, 0, w, 0)
  grad.addColorStop(0, p.accent2)
  grad.addColorStop(1, p.accent)
  if (opts.fill) {
    g.beginPath()
    g.moveTo(pts[0][0], opts.baseline ?? h)
    for (const [x, y] of pts) g.lineTo(x, y)
    g.lineTo(pts[pts.length - 1][0], opts.baseline ?? h)
    g.closePath()
    const fillGrad = g.createLinearGradient(0, 0, 0, h)
    fillGrad.addColorStop(0, alpha(p.accent, 0.28))
    fillGrad.addColorStop(1, alpha(p.accent2, 0.02))
    g.fillStyle = fillGrad
    g.fill()
  }
  g.beginPath()
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))
  g.strokeStyle = grad
  g.lineWidth = opts.width ?? 1.75
  g.lineJoin = 'round'
  g.stroke()
}

/** Peak level (0–1) of an analyser right now. */
export function analyserPeak(a: AnalyserNode | undefined, buf?: Float32Array<ArrayBuffer>): number {
  if (!a) return 0
  const b = buf ?? new Float32Array(a.fftSize)
  a.getFloatTimeDomainData(b)
  let m = 0
  for (let i = 0; i < b.length; i++) m = Math.max(m, Math.abs(b[i]))
  return m
}
