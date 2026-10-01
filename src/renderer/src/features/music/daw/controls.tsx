// Small DAW controls in the app's clay: the track volume fader (a milled well whose fill is lit in the track's
// colour, a white thumb), the half-circle pan knob, level meters (one rAF loop for every meter on screen), clay
// button rails, milled readout wells and help tooltips.
import { useEffect, useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/overlay'
import { Kbd } from '@/components/ui/misc'
import type { FxTarget } from './contract'
import { dawEngine } from './engine'
import { useLearn } from './learn'
import { useDaw } from './store'

// ─── Gain maths ──────────────────────────────────────────────────────────────

/** Fader position 0–1 ↔ linear gain 0–2 (unity sits at ~71%). */
export const gainToPos = (g: number): number => Math.sqrt(Math.max(0, g) / 2)
export const posToGain = (p: number): number => 2 * Math.max(0, Math.min(1, p)) ** 2
export function formatDb(g: number): string {
  if (g <= 0.0001) return '−∞ dB'
  const db = 20 * Math.log10(g)
  return `${db > 0 ? '+' : db < 0 ? '−' : ''}${Math.abs(db).toFixed(1)} dB`
}
export function formatPan(p: number): string {
  const v = Math.round(p * 50)
  return v === 0 ? 'Centre' : v < 0 ? `L ${-v}` : `R ${v}`
}

// ─── Tooltips ────────────────────────────────────────────────────────────────

/** A short tooltip (+ shortcut) — while What's This (Learn) is on its cards explain the controls instead. */
export function Tip({ label, keys, children, side }: { label: ReactNode; keys?: string; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right' }): React.JSX.Element {
  const learning = useLearn().on
  if (learning) return <>{children}</>
  return (
    <Tooltip
      side={side}
      content={
        <span className="flex items-center gap-2">
          {label}
          {keys && <Kbd>{keys}</Kbd>}
        </span>
      }
    >
      {children}
    </Tooltip>
  )
}

/** A raised clay rail that groups small round buttons (transport, zoom). */
export function Pill({ children, className }: { children: ReactNode; className?: string }): React.JSX.Element {
  return <div className={cn('clay flex h-9 shrink-0 items-center gap-0.5 rounded-full px-1', className)}>{children}</div>
}

/** A recessed readout well (time, bars, tempo) — the app's milled field. */
export function Well({ children, className }: { children: ReactNode; className?: string }): React.JSX.Element {
  return <div className={cn('milled flex h-7 shrink-0 items-center gap-0.5 rounded-full px-1.5', className)}>{children}</div>
}

// ─── Meters ──────────────────────────────────────────────────────────────────

const meters = new Map<HTMLElement, FxTarget>()
let raf = 0

function loop(): void {
  const playing = useDaw.getState().transport.playing
  const eng = dawEngine()
  for (const [el, target] of meters) {
    const v = playing ? eng.level(target) : 0
    const cur = Number(el.dataset.v ?? 0)
    // Fast attack, slow release.
    const next = v > cur ? v : Math.max(0, cur - 0.025)
    if (next === 0 && cur === 0 && el.dataset.v !== undefined) continue
    el.dataset.v = String(next)
    el.style.transform = `scaleX(${Math.sqrt(next).toFixed(3)})`
    el.style.opacity = next > 0.001 ? '1' : '0'
  }
  raf = meters.size ? requestAnimationFrame(loop) : 0
}

/** A horizontal level bar (scaleX) for a track or the master. */
export function useMeter(target: FxTarget): React.RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    meters.set(el, target)
    if (!raf) raf = requestAnimationFrame(loop)
    return () => {
      meters.delete(el)
    }
  }, [target])
  return ref
}

// ─── Volume ──────────────────────────────────────────────────────────────────

export function VolumeSlider({ value, onChange, meter, className, learn = 'track-volume', color }: { value: number; onChange: (v: number) => void; meter?: FxTarget; className?: string; learn?: string; color?: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const meterRef = useMeter(meter ?? '__none__')
  const set = (clientX: number): void => {
    const r = ref.current!.getBoundingClientRect()
    const pos = (clientX - r.left - 6) / Math.max(1, r.width - 12)
    const g = posToGain(pos)
    onChange(Math.abs(g - 1) < 0.03 ? 1 : Math.round(g * 1000) / 1000)
  }
  return (
    <Tip label={`Volume ${formatDb(value)} · double-click resets`}>
      <div
        ref={ref}
        data-learn={learn}
        role="slider"
        aria-label="Volume"
        aria-valuenow={Math.round(value * 100)}
        className={cn('milled group/vol relative h-6 min-w-10 flex-1 cursor-ew-resize touch-none overflow-hidden rounded-full', className)}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.stopPropagation()
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          set(e.clientX)
        }}
        onPointerMove={(e) => {
          if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) set(e.clientX)
        }}
        onDoubleClick={() => onChange(1)}
      >
        {/* The level up to the fader, lit in the track's colour (a soft glass fill, brighter at its edge). */}
        <div
          className="pointer-events-none absolute inset-y-[3px] left-[3px] rounded-full opacity-80 transition-opacity group-hover/vol:opacity-100"
          style={{ width: `calc(${gainToPos(value) * 100}% - ${gainToPos(value) * 6}px)`, background: `linear-gradient(90deg, color-mix(in oklab, ${color ?? 'var(--accent-2)'} 10%, transparent), color-mix(in oklab, ${color ?? 'var(--accent)'} 34%, transparent))` }}
        />
        {meter && <div ref={meterRef} className="pointer-events-none absolute inset-y-[10px] left-1.5 right-1.5 origin-left rounded-full opacity-0" style={{ background: `color-mix(in oklab, ${color ?? 'var(--accent)'} 85%, white)`, boxShadow: `0 0 6px color-mix(in oklab, ${color ?? 'var(--accent)'} 70%, transparent)` }} />}
        <div className="pointer-events-none absolute top-1/2 h-3.5 w-[4px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_1px_4px_rgb(0_0_0/0.55)] transition-[height] group-hover/vol:h-4" style={{ left: `calc(6px + ${gainToPos(value) * 100}% - ${gainToPos(value) * 12}px)` }} />
      </div>
    </Tip>
  )
}

// ─── Pan ─────────────────────────────────────────────────────────────────────

export function PanKnob({ value, onChange, size = 30 }: { value: number; onChange: (v: number) => void; size?: number }): React.JSX.Element {
  const start = useRef<{ y: number; x: number; v: number } | null>(null)
  const w = size
  const h = size * 0.62
  const r = w / 2 - 2
  const cx = w / 2
  const cy = h - 1
  const ang = (value * Math.PI) / 2
  const x2 = cx + Math.sin(ang) * (r - 3)
  const y2 = cy - Math.cos(ang) * (r - 3)
  // Filled arc from the centre to the value.
  const arcTo = (a: number): string => `${cx + Math.sin(a) * r} ${cy - Math.cos(a) * r}`
  return (
    <Tip label={`Pan ${formatPan(value)} · double-click centres`}>
      <div
        data-learn="track-pan"
        role="slider"
        aria-label="Pan"
        className="milled shrink-0 cursor-ns-resize touch-none rounded-t-full"
        style={{ width: w, height: h }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.stopPropagation()
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          start.current = { y: e.clientY, x: e.clientX, v: value }
        }}
        onPointerMove={(e) => {
          const s0 = start.current
          if (!s0 || !(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return
          const d = (s0.y - e.clientY + (e.clientX - s0.x)) / 120
          const v = Math.max(-1, Math.min(1, s0.v + d))
          onChange(Math.abs(v) < 0.03 ? 0 : Math.round(v * 100) / 100)
        }}
        onPointerUp={() => (start.current = null)}
        onDoubleClick={() => onChange(0)}
      >
        <svg width={w} height={h} className="block">
          {Math.abs(value) > 0.01 && <path d={`M ${arcTo(0)} A ${r} ${r} 0 0 ${value > 0 ? 1 : 0} ${arcTo(ang)}`} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" opacity="0.9" />}
          <line x1={cx} y1={cy} x2={x2} y2={y2} stroke="white" strokeOpacity="0.85" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
      </div>
    </Tip>
  )
}

/** Two stacked level bars (the Main bus). */
export function StereoMeter({ target }: { target: FxTarget }): React.JSX.Element {
  const a = useMeter(target)
  return (
    <div className="milled flex h-[18px] w-[30px] shrink-0 flex-col justify-center gap-[3px] rounded-t-full px-1">
      <div className="h-[3px] overflow-hidden rounded-full bg-white/[0.06]">
        <div ref={a} className="h-full origin-left rounded-full bg-grad opacity-0" />
      </div>
    </div>
  )
}
