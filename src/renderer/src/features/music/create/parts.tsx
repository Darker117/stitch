// Building blocks of the Create panel, in the app's clay look: glass cards (Lyrics, Styles, More Options) whose text sits
// in milled wells (`Well`), milled option rows with an inline
// two-way choice (Male / Female, Custom / Auto, Off / On), the tick slider (Weirdness, Style Influence, Variety) and
// the + Audio / + Voice / + Image bar.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Info, Plus } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LiquidGroup } from '@/components/ui/liquid'
import { ease, spring } from '@/lib/motion'
import { Tooltip } from '@/components/ui/overlay'
import { GlowRing, Spinner } from '@/components/ui/misc'

/** A card with a chevron header (open/closed), header actions, and its body. */
export function Card({
  title,
  icon,
  open,
  onOpen,
  actions,
  children,
  className,
  flash
}: {
  title: ReactNode
  icon?: ReactNode
  open: boolean
  onOpen: (open: boolean) => void
  actions?: ReactNode
  children: ReactNode
  className?: string
  /** Briefly glow (prefilled from an action). */
  flash?: number
}): React.JSX.Element {
  const [glow, setGlow] = useState(false)
  useEffect(() => {
    if (!flash) return
    setGlow(true)
    const t = setTimeout(() => setGlow(false), 1800)
    return () => clearTimeout(t)
  }, [flash])
  return (
    <motion.section
      layout="position"
      transition={{ duration: 0.3, ease }}
      className={cn('glass rounded-2xl shadow-[0_18px_40px_-28px_rgb(0_0_0/0.8),inset_0_1px_0_rgb(255_255_255/0.06)]', glow && 'glow-border', className)}
      data-active={glow ? 'true' : undefined}
    >
      {glow && <GlowRing />}
      <div className="flex min-h-11 items-center gap-1 pr-2 pl-1.5">
        <button onClick={() => onOpen(!open)} aria-expanded={open} className="group flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-2 pl-1.5 text-left">
          <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-300 group-hover:text-fg-2', !open && '-rotate-90')} />
          {icon && <span className="text-fg-3 [&>svg]:size-3.5">{icon}</span>}
          <span className="truncate text-[13px] font-semibold text-fg">{title}</span>
        </button>
        {actions && <div className="flex shrink-0 items-center gap-0.5">{actions}</div>}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="px-3 pb-3">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.section>
  )
}

/** A recessed well for a card's text (lyrics, styles, a sound's description): lights up while focused. */
export function Well({ children, className }: { children: ReactNode; className?: string }): React.JSX.Element {
  return <div className={cn('milled-field relative rounded-xl px-3 py-2.5', className)}>{children}</div>
}

/** A small round clay icon button for card headers and tool rows (`active` = the lit accent fill). */
export function ToolButton({
  label,
  onClick,
  children,
  disabled,
  active,
  className,
  busy
}: {
  label: string
  onClick?: () => void
  children: ReactNode
  disabled?: boolean
  active?: boolean
  className?: string
  busy?: boolean
}): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <motion.button
        type="button"
        aria-label={label}
        whileTap={{ scale: 0.9 }}
        transition={spring}
        disabled={disabled || busy}
        onClick={onClick}
        className={cn(
          'relative grid size-8 shrink-0 place-items-center rounded-full disabled:pointer-events-none disabled:opacity-35 max-md:size-9 [&>svg]:size-3.5',
          active ? 'clay-accent bg-grad text-white' : 'clay-ghost text-fg-2 hover:text-fg',
          busy && 'opacity-100',
          className
        )}
      >
        {busy ? <Spinner className="size-3.5" tone={active ? 'current' : undefined} /> : children}
      </motion.button>
    </Tooltip>
  )
}

export function InfoTip({ text }: { text: ReactNode }): React.JSX.Element {
  return (
    <Tooltip content={<span className="block max-w-[240px] leading-snug">{text}</span>}>
      <span className="inline-grid size-3.5 place-items-center rounded-full text-fg-3 hover:text-fg-2" tabIndex={0}>
        <Info className="size-3" />
      </span>
    </Tooltip>
  )
}

/** An option row inside More Options: label (+ info) on the left, the control on the right. */
export function OptionRow({ label, info, children, disabled, reason, className, below }: { label: ReactNode; info?: ReactNode; children?: ReactNode; disabled?: boolean; reason?: string; className?: string; below?: ReactNode }): React.JSX.Element {
  return (
    <div className={cn('milled rounded-xl transition-opacity', disabled && 'opacity-50', className)}>
      <div className="flex min-h-11 items-center gap-3 px-3 py-1.5 max-md:min-h-12">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-[12.5px] font-medium text-fg">
          {label}
          {info && <InfoTip text={info} />}
        </div>
        <div className={cn('flex min-w-0 flex-1 items-center justify-end', disabled && 'pointer-events-none')}>{children}</div>
      </div>
      {disabled && reason && <div className="-mt-1 px-3 pb-2 text-[11px] text-fg-3">{reason}</div>}
      {below}
    </div>
  )
}

/** Inline choice between a few options (Suno's "Male  Female", "Custom  Auto", "Off  On"). Click the chosen one again to clear when `clearable`. */
export function Choice<T extends string>({
  value,
  onChange,
  options,
  clearable,
  size = 'md'
}: {
  value: T | undefined
  onChange: (v: T | undefined) => void
  options: { value: T; label: ReactNode }[]
  clearable?: boolean
  size?: 'sm' | 'md'
}): React.JSX.Element {
  return (
    <LiquidGroup active={value} round={8} surface="clay" lift deps={[size, options.length]} className="flex items-center gap-0.5">
      {options.map((o) => {
        const on = value === o.value
        return (
          <button
            key={o.value}
            type="button"
            data-liquid={o.value}
            onClick={() => onChange(on && clearable ? undefined : o.value)}
            className={cn('relative rounded-lg font-medium transition-colors duration-200', size === 'md' ? 'h-7.5 px-2.5 text-[12px] max-md:h-9' : 'h-6.5 px-2 text-[11.5px]', on ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}
          >
            <span className="relative">{o.label}</span>
          </button>
        )
      })}
    </LiquidGroup>
  )
}

/** Tick-mark slider (Weirdness, Style Influence, Variety): drag or click the ticks; arrows step. */
export function TickSlider({ value, onChange, ticks = 11, format, disabled, label }: { value: number; onChange: (v: number) => void; ticks?: number; format?: (v: number) => string; disabled?: boolean; label: string }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const set = (clientX: number): void => {
    const r = box.current?.getBoundingClientRect()
    if (!r) return
    const v = Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * 100)
    onChange(Math.round(v / 5) * 5)
  }
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-3">
      <div
        ref={box}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={format ? format(value) : `${value}%`}
        className="relative h-7 w-full max-w-[150px] cursor-pointer touch-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_oklab,var(--accent)_45%,transparent)]"
        onPointerDown={(e) => {
          if (disabled) return
          e.currentTarget.setPointerCapture(e.pointerId)
          set(e.clientX)
        }}
        onPointerMove={(e) => e.buttons === 1 && !disabled && set(e.clientX)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') onChange(Math.max(0, value - 5))
          else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') onChange(Math.min(100, value + 5))
          else return
          e.preventDefault()
        }}
      >
        <div className="absolute inset-0 flex items-center justify-between px-[3px]">
          {Array.from({ length: ticks }, (_, i) => {
            const at = (i / (ticks - 1)) * 100
            return <span key={i} className={cn('h-3.5 w-px rounded-full transition-colors duration-300', at <= value ? 'bg-[color-mix(in_oklab,var(--accent)_70%,white)] shadow-[0_0_4px_var(--glow-soft)]' : 'bg-white/15')} />
          })}
        </div>
        <motion.span
          className="absolute top-1/2 h-5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-grad shadow-[0_0_12px_color-mix(in_oklab,var(--accent)_70%,transparent)]"
          animate={{ left: `calc(3px + (100% - 6px) * ${value / 100})` }}
          transition={spring}
        />
      </div>
      <span className="w-[52px] shrink-0 text-right text-[12px] font-semibold text-fg tabular-nums">{format ? format(value) : `${value}%`}</span>
    </div>
  )
}

/** "+ Audio  + Voice  + Image" as clay tiles; one with something attached is pressed in and lit. */
export function AddBar({ items }: { items: { key: string; label: string; onClick: () => void; attached?: string; disabled?: boolean; reason?: string }[] }): React.JSX.Element {
  return (
    <div className="flex items-stretch gap-2">
      {items.map((it) => (
        <Tooltip key={it.key} content={it.disabled ? it.reason : it.attached ? `${it.label}: ${it.attached}` : undefined}>
          <motion.button
            type="button"
            whileTap={{ scale: 0.97 }}
            transition={spring}
            onClick={it.onClick}
            disabled={it.disabled}
            data-on={it.attached ? 'true' : undefined}
            className={cn(
              'clay-btn group relative flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 text-[13px] font-semibold disabled:opacity-40 max-md:h-12',
              it.attached ? 'glow-accent' : 'text-fg-2 hover:text-fg'
            )}
          >
            {it.attached && <span className="absolute inset-x-5 bottom-1 h-[2px] rounded-full bg-grad shadow-[0_0_8px_var(--glow)]" />}
            <Plus className={cn('size-3.5 shrink-0 transition-transform duration-300', it.attached && 'rotate-45 opacity-0 max-w-0')} />
            <span className="truncate">{it.label}</span>
          </motion.button>
        </Tooltip>
      ))}
    </div>
  )
}

/** An attachment line under the add bar (thumb, name, what it's used for, remove). */
export function Attachment({ icon, title, detail, onOpen, onRemove, warn, children }: { icon: ReactNode; title: ReactNode; detail?: ReactNode; onOpen?: () => void; onRemove: () => void; warn?: string; children?: ReactNode }): React.JSX.Element {
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -4, scale: 0.98 }}
      transition={spring}
      className={cn('clay flex items-center gap-2.5 rounded-xl p-1.5 pr-1', warn && 'ring-1 ring-warning/40')}
    >
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <span className="milled grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg text-fg-2 [&>svg]:size-4">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium text-fg">{title}</span>
          {(detail || warn) && <span className={cn('block truncate text-[11px]', warn ? 'text-warning' : 'text-fg-3')}>{warn ?? detail}</span>}
        </span>
      </button>
      {children}
      <button type="button" aria-label="Remove" onClick={onRemove} className="clay-ghost grid size-7 shrink-0 place-items-center rounded-lg text-fg-3 hover:text-fg max-md:size-9">
        <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </motion.div>
  )
}
