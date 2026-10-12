// Premiere-style value controls in Stitch's look: scrubbable numbers (drag sideways to change, click to type; Shift =
// ×10, Ctrl = ÷10), points, colour swatches, the keyframe stopwatch and navigator. One drag = one undo step (the
// engine's `begin` / `merge`).
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Diamond, RotateCcw, Timer } from 'lucide-react'
import { cn } from '@/lib/utils'

/** A number you can scrub: drag sideways, or click to type. */
export function ScrubNumber({
  value,
  onChange,
  onCommit,
  min,
  max,
  step = 0.1,
  unit,
  decimals = 1,
  disabled,
  label
}: {
  value: number
  /** While dragging (first = the drag began). */
  onChange: (v: number, first: boolean) => void
  /** Typed in, or the drag ended. */
  onCommit?: (v: number) => void
  min?: number
  max?: number
  step?: number
  unit?: string
  decimals?: number
  disabled?: boolean
  label: string
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [live, setLive] = useState<number | null>(null)
  const shown = live ?? value
  const clamp = (v: number): number => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v))
  const fmt = (v: number): string => (Number.isFinite(v) ? v.toFixed(decimals).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1') : '—')
  if (editing)
    return (
      <input
        autoFocus
        aria-label={label}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          setEditing(false)
          const v = Number(text.replace(/[^\d.+-eE]/g, ''))
          if (!Number.isFinite(v)) return
          if (onCommit) onCommit(clamp(v))
          else onChange(clamp(v), true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') setEditing(false)
          e.stopPropagation()
        }}
        className="milled-field h-5.5 w-[64px] rounded-md px-1 text-right font-mono text-[11px] tabular-nums"
      />
    )
  return (
    <button
      role="spinbutton"
      aria-label={label}
      aria-valuenow={shown}
      aria-valuemin={min}
      aria-valuemax={max}
      disabled={disabled}
      className={cn('h-5.5 cursor-ew-resize touch-none rounded px-1 font-mono text-[11px] tabular-nums transition-colors', disabled ? 'text-fg-3' : 'text-accent hover:bg-white/[0.05] [text-shadow:0_0_8px_var(--glow-soft)]')}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return
        e.preventDefault()
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const x0 = e.clientX
        const v0 = value
        let moved = false
        let first = true
        let last = v0
        const move = (ev: PointerEvent): void => {
          const dx = ev.clientX - x0
          if (!moved && Math.abs(dx) < 3) return
          moved = true
          const k = ev.shiftKey ? 10 : ev.ctrlKey || ev.metaKey ? 0.1 : 1
          last = clamp(Number((v0 + dx * step * k).toFixed(decimals + (k < 1 ? 1 : 0))))
          setLive(last)
          onChange(last, first)
          first = false
        }
        const up = (): void => {
          el.removeEventListener('pointermove', move)
          el.removeEventListener('pointerup', up)
          el.removeEventListener('pointercancel', up)
          setLive(null)
          if (!moved) {
            setText(fmt(value))
            setEditing(true)
          } else onCommit?.(last)
        }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', up)
        el.addEventListener('pointercancel', up)
      }}
    >
      {fmt(shown)}
      {unit && <span className="ml-0.5 text-fg-3">{unit}</span>}
    </button>
  )
}

/** A colour swatch that opens the system picker. */
export function ColorSwatch({ value, onChange, label }: { value: string; onChange: (hex: string) => void; label: string }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <label className="relative inline-flex h-5 w-8 cursor-pointer items-center" title={label}>
      <span className="milled absolute inset-0 rounded-md" />
      <span className="absolute inset-[3px] rounded-[4px] ring-1 ring-white/15" style={{ background: v }} />
      <input
        ref={ref}
        type="color"
        aria-label={label}
        value={v.slice(0, 7)}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => v !== value && onChange(v)}
        className="absolute inset-0 cursor-pointer opacity-0"
      />
    </label>
  )
}

/** Engine colours ([r, g, b, a] 0–1) as hex, and back. */
export const toHex = (c: unknown): string =>
  Array.isArray(c)
    ? `#${c
        .slice(0, 3)
        .map((x) => Math.round(Math.max(0, Math.min(1, Number(x))) * 255).toString(16).padStart(2, '0'))
        .join('')}`
    : typeof c === 'string' && c.startsWith('#')
      ? c
      : '#ffffff'

/** The stopwatch: animation on / off for a parameter (lit while it's animated). */
export function Stopwatch({ on, onClick, disabled }: { on: boolean; onClick: () => void; disabled?: boolean }): React.JSX.Element {
  return (
    <button
      aria-label={on ? 'Toggle animation (on)' : 'Toggle animation'}
      aria-pressed={on}
      title="Toggle animation"
      disabled={disabled}
      data-on={on ? 'true' : undefined}
      onClick={onClick}
      className={cn('grid size-5 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-25 [&>svg]:size-3', on ? 'glow-accent' : 'text-fg-3 hover:text-fg')}
    >
      <Timer />
    </button>
  )
}

/** ◀ ◆ ▶ — go to the previous / next key, add or remove one at the playhead. */
export function KeyNav({ onPrev, onToggle, onNext, atKey }: { onPrev: () => void; onToggle: () => void; onNext: () => void; atKey: boolean }): React.JSX.Element {
  return (
    <span className="flex shrink-0 items-center">
      <button aria-label="Go to previous keyframe" onClick={onPrev} className="grid size-4.5 place-items-center text-fg-3 hover:text-fg">
        <ChevronLeft className="size-3" />
      </button>
      <button aria-label={atKey ? 'Remove keyframe' : 'Add keyframe'} onClick={onToggle} className={cn('grid size-4.5 place-items-center', atKey ? 'text-accent drop-shadow-[0_0_4px_var(--glow)]' : 'text-fg-3 hover:text-fg')}>
        <Diamond className={cn('size-2.5', atKey && 'fill-current')} />
      </button>
      <button aria-label="Go to next keyframe" onClick={onNext} className="grid size-4.5 place-items-center text-fg-3 hover:text-fg">
        <ChevronRight className="size-3" />
      </button>
    </span>
  )
}

export function ResetButton({ onClick, label = 'Reset parameter' }: { onClick: () => void; label?: string }): React.JSX.Element {
  return (
    <button aria-label={label} title={label} onClick={onClick} className="grid size-5 shrink-0 place-items-center rounded-md text-fg-3 opacity-0 transition-opacity group-hover/row:opacity-100 hover:text-fg">
      <RotateCcw className="size-3" />
    </button>
  )
}

/** A twirl-down section header (Premiere's effect headers). */
export function Twirl({ open, onToggle, children, right, depth = 0 }: { open: boolean; onToggle: () => void; children: ReactNode; right?: ReactNode; depth?: number }): React.JSX.Element {
  return (
    <div className="group/row flex h-7 items-center gap-1 pr-1.5" style={{ paddingLeft: 6 + depth * 12 }}>
      <button aria-expanded={open} onClick={onToggle} className="grid size-4 shrink-0 place-items-center text-fg-3 hover:text-fg">
        <ChevronRight className={cn('size-3 transition-transform duration-200', open && 'rotate-90')} />
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">{children}</div>
      {right}
    </div>
  )
}

/**
 * A labelled slider row (Lumetri, Essential Graphics / Sound): the value as a scrubbable number and a fader whose fill
 * starts at zero — from the middle for −100…100 settings, as in Premiere. Double-click the label to reset.
 */
export function SliderRow({
  label,
  value,
  min,
  max,
  step = 0.1,
  decimals = 1,
  unit,
  defaultValue,
  onChange,
  onCommit,
  disabled
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  decimals?: number
  unit?: string
  defaultValue?: number
  onChange: (v: number, first: boolean) => void
  onCommit: (v: number) => void
  disabled?: boolean
}): React.JSX.Element {
  const [live, setLive] = useState<number | null>(null)
  const v = live ?? value
  const zero = min < 0 && max > 0 ? 0 : min
  const pct = (x: number): number => ((Math.min(max, Math.max(min, x)) - min) / (max - min)) * 100
  const a = Math.min(pct(zero), pct(v))
  const b = Math.max(pct(zero), pct(v))
  const trackRef = useRef<HTMLDivElement>(null)
  const fromX = (x: number): number => {
    const r = trackRef.current!.getBoundingClientRect()
    const raw = min + Math.min(1, Math.max(0, (x - r.left) / r.width)) * (max - min)
    return Number((Math.round(raw / step) * step).toFixed(decimals))
  }
  return (
    <div className={cn('group/row flex flex-col gap-1 py-1', disabled && 'pointer-events-none opacity-45')}>
      <div className="flex items-center justify-between gap-2">
        <button className="truncate text-left text-[11.5px] text-fg-2 hover:text-fg" title={defaultValue !== undefined ? 'Double-click to reset' : undefined} onDoubleClick={() => defaultValue !== undefined && onCommit(defaultValue)}>
          {label}
        </button>
        <ScrubNumber label={label} value={v} min={min} max={max} step={step} decimals={decimals} unit={unit} onChange={(x, first) => onChange(x, first)} onCommit={onCommit} />
      </div>
      <div
        ref={trackRef}
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={v}
        tabIndex={0}
        className="group/sl relative h-4 cursor-pointer touch-none outline-none"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          e.stopPropagation()
          const next = Math.min(max, Math.max(min, Number((v + (e.key === 'ArrowRight' ? 1 : -1) * step * (e.shiftKey ? 10 : 1)).toFixed(decimals))))
          onCommit(next)
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          let first = true
          let last = fromX(e.clientX)
          setLive(last)
          onChange(last, true)
          first = false
          const move = (ev: PointerEvent): void => {
            last = fromX(ev.clientX)
            setLive(last)
            onChange(last, first)
          }
          const up = (): void => {
            el.removeEventListener('pointermove', move)
            el.removeEventListener('pointerup', up)
            setLive(null)
            onCommit(last)
          }
          el.addEventListener('pointermove', move)
          el.addEventListener('pointerup', up)
        }}
      >
        <div className="milled absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full">
          <div className="absolute inset-y-0 rounded-full bg-[image:var(--liquid)] shadow-[0_0_10px_-1px_var(--glow)]" style={{ left: `${a}%`, width: `${b - a}%` }} />
          {zero !== min && <div className="absolute top-1/2 h-2.5 w-px -translate-y-1/2 bg-white/25" style={{ left: `${pct(zero)}%` }} />}
        </div>
        <div className="clay-btn absolute top-1/2 grid h-[16px] w-3 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[4px]" style={{ left: `${pct(v)}%` }}>
          <span className="h-1.5 w-[2px] rounded-full bg-black/55 transition-colors group-hover/sl:bg-accent group-focus-visible/sl:bg-accent" />
        </div>
      </div>
    </div>
  )
}

/** A colour wheel (Lumetri's Shadows / Midtones / Highlights): drag the puck; double-click to centre. */
export function ColorWheel({ label, value, onChange, onCommit, size = 92 }: { label: string; value: number[]; onChange: (v: [number, number], first: boolean) => void; onCommit: (v: [number, number]) => void; size?: number }): React.JSX.Element {
  const [live, setLive] = useState<[number, number] | null>(null)
  const v = live ?? [Number(value[0]) || 0, Number(value[1]) || 0]
  const ref = useRef<HTMLDivElement>(null)
  const at = (cx: number, cy: number): [number, number] => {
    const r = ref.current!.getBoundingClientRect()
    let x = ((cx - r.left) / r.width) * 2 - 1
    let y = -(((cy - r.top) / r.height) * 2 - 1)
    const d = Math.hypot(x, y)
    if (d > 1) {
      x /= d
      y /= d
    }
    return [Number(x.toFixed(3)), Number(y.toFixed(3))]
  }
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div
        ref={ref}
        role="slider"
        aria-label={label}
        aria-valuetext={`${v[0].toFixed(2)}, ${v[1].toFixed(2)}`}
        className="relative cursor-crosshair touch-none rounded-full shadow-[inset_0_2px_6px_rgb(0_0_0/0.6),0_0_0_1px_rgb(255_255_255/0.06)]"
        style={{ width: size, height: size, background: 'radial-gradient(circle, rgb(128 128 128 / 0.9) 0%, rgb(128 128 128 / 0) 70%), conic-gradient(from 90deg, #f44, #ff4, #4f4, #4ff, #44f, #f4f, #f44)' }}
        onDoubleClick={() => onCommit([0, 0])}
        onPointerDown={(e) => {
          e.preventDefault()
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          let last = at(e.clientX, e.clientY)
          setLive(last)
          onChange(last, true)
          const move = (ev: PointerEvent): void => {
            last = at(ev.clientX, ev.clientY)
            setLive(last)
            onChange(last, false)
          }
          const up = (): void => {
            el.removeEventListener('pointermove', move)
            el.removeEventListener('pointerup', up)
            setLive(null)
            onCommit(last)
          }
          el.addEventListener('pointermove', move)
          el.addEventListener('pointerup', up)
        }}
      >
        <div className="absolute inset-[28%] rounded-full bg-[radial-gradient(circle,rgb(60_60_60/0.9),transparent_75%)]" />
        <div className="absolute top-1/2 left-1/2 h-px w-3 -translate-x-1/2 -translate-y-1/2 bg-white/40" />
        <div className="absolute top-1/2 left-1/2 h-3 w-px -translate-x-1/2 -translate-y-1/2 bg-white/40" />
        <div
          className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_6px_rgb(0_0_0/0.8)]"
          style={{ left: `${50 + v[0] * 50}%`, top: `${50 - v[1] * 50}%` }}
        />
      </div>
      <span className="text-[11px] text-fg-2">{label}</span>
    </div>
  )
}
