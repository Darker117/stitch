import type { HTMLAttributes, ReactNode } from 'react'
import { motion } from 'motion/react'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Loader } from './loader'

export { Loader } from './loader'
export type { LoaderProps } from './loader'

/**
 * The loading indicator everywhere: the "Sssscales" halftone wave in the theme accents
 * (`Loader`). Sized by `className` (default `size-4`). `tone="current"` draws it in the
 * text colour — kit primary/accent buttons do that by themselves.
 */
export function Spinner({ className, tone, label }: { className?: string; tone?: 'accent' | 'current'; label?: string }): React.JSX.Element {
  return <Loader className={className} tone={tone} label={label} />
}

/** Circular progress: a milled ring with a glowing accent arc. value 0..1, undefined = indeterminate (the Loader). */
export function ProgressRing({ value, size = 28, stroke = 2.5, className }: { value?: number; size?: number; stroke?: number; className?: string }): React.JSX.Element {
  if (value === undefined) return <Loader size={size} className={className} />
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const id = `pr-${size}-${stroke}`
  return (
    <svg width={size} height={size} className={cn('shrink-0 overflow-visible', className)} viewBox={`0 0 ${size} ${size}`}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="var(--accent-2)" />
          <stop offset="100%" stopColor="var(--accent)" />
        </linearGradient>
      </defs>
      {/* milled track: a dark groove with a faint lit lip below */}
      <circle cx={size / 2} cy={size / 2 + 0.5} r={r} stroke="rgb(255 255 255 / 0.05)" strokeWidth={stroke} fill="none" />
      <circle cx={size / 2} cy={size / 2} r={r} stroke="rgb(0 0 0 / 0.42)" strokeWidth={stroke} fill="none" />
      <motion.circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={`url(#${id})`}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        style={{ filter: `drop-shadow(0 0 ${Math.max(1.5, stroke * 0.8)}px var(--glow))` }}
        initial={false}
        animate={{ strokeDashoffset: c * (1 - value) }}
        transition={{ duration: 0.5, ease }}
      />
    </svg>
  )
}

/** Milled track with a glowing liquid fill. value 0..1, undefined = indeterminate. */
export function ProgressBar({ value, className }: { value?: number; className?: string }): React.JSX.Element {
  return (
    <div
      className={cn(
        'relative h-1 rounded-full bg-[color:var(--milled)] shadow-[inset_0_1px_2px_rgb(0_0_0/0.6),0_1px_0_rgb(255_255_255/0.045)]',
        value === undefined && 'overflow-hidden',
        className
      )}
    >
      {value === undefined ? (
        <motion.div
          className="absolute inset-y-0 w-1/3 rounded-full bg-[image:var(--liquid)] shadow-[0_0_8px_var(--glow)]"
          animate={{ left: ['-35%', '105%'] }}
          transition={{ duration: 1.3, repeat: Infinity, ease: 'easeInOut' }}
        />
      ) : (
        <motion.div
          className="h-full rounded-full bg-[image:var(--liquid)] shadow-[0_0_8px_-1px_var(--glow)]"
          initial={false}
          animate={{ width: `${Math.max(2, value * 100)}%` }}
          transition={{ duration: 0.4, ease }}
        />
      )}
    </div>
  )
}

export function Badge({
  children,
  tone = 'default',
  className
}: {
  children: ReactNode
  tone?: 'default' | 'accent' | 'success' | 'warning' | 'danger' | 'outline'
  className?: string
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-semibold tracking-wide whitespace-nowrap',
        // Milled labels: pressed into the surface; the accent one glows a little.
        tone !== 'outline' && 'shadow-[inset_0_1px_2px_rgb(0_0_0/0.45),0_1px_0_rgb(255_255_255/0.04)]',
        tone === 'default' && 'bg-black/25 text-fg-2',
        tone === 'accent' && 'bg-[color-mix(in_oklab,var(--accent)_15%,rgb(0_0_0/0.28))] text-accent [text-shadow:0_0_10px_var(--glow-soft)]',
        tone === 'success' && 'bg-[color-mix(in_oklab,var(--success)_13%,rgb(0_0_0/0.25))] text-success',
        tone === 'warning' && 'bg-[color-mix(in_oklab,var(--warning)_13%,rgb(0_0_0/0.25))] text-warning',
        tone === 'danger' && 'bg-[color-mix(in_oklab,var(--danger)_13%,rgb(0_0_0/0.25))] text-danger',
        tone === 'outline' && 'border border-line-strong text-fg-2',
        className
      )}
    >
      {children}
    </span>
  )
}

export function Kbd({ children }: { children: ReactNode }): React.JSX.Element {
  return <kbd className="clay rounded-[5px] px-1 font-mono text-[10px] text-fg-2">{children}</kbd>
}

/** A small LED: lit and glowing in its state colour, dark and sunk in when offline. */
export function StatusDot({ state }: { state: 'online' | 'offline' | 'busy' | 'warn' }): React.JSX.Element {
  const color = { online: 'text-success', offline: 'text-fg-3', busy: 'text-accent', warn: 'text-warning' }[state]
  return (
    <span className={cn('relative inline-flex size-2', color)}>
      {state !== 'offline' && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-50" style={{ animationDuration: '2.4s' }} />}
      <span
        className={cn(
          'relative size-2 rounded-full',
          state === 'offline'
            ? 'bg-[color-mix(in_oklab,currentColor_70%,rgb(0_0_0/0.5))] shadow-[inset_0_1px_1.5px_rgb(0_0_0/0.55),0_1px_0_rgb(255_255_255/0.07)]'
            : 'bg-current shadow-[0_0_7px_color-mix(in_oklab,currentColor_75%,transparent),inset_0_-1px_1px_rgb(0_0_0/0.22)]'
        )}
      />
    </span>
  )
}

export function Surface({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return (
    <div className={cn('glass rounded-2xl shadow-[0_18px_44px_-26px_rgb(0_0_0/0.75),inset_0_1px_0_rgb(255_255_255/0.06)]', className)} {...rest}>
      {children}
    </div>
  )
}

export function Divider({ className, vertical }: { className?: string; vertical?: boolean }): React.JSX.Element {
  return <div className={cn(vertical ? 'w-px self-stretch bg-line' : 'h-px w-full bg-line', className)} />
}

/**
 * The lit outline of a `.glow-border` box (styles.css): put it first inside the box. The light shows while the box
 * is active (`data-active`) or focused, and turns on the compositor — no restyling or repainting while it moves. Outside a
 * `.glow-border` box it always shows.
 */
export function GlowRing(): React.JSX.Element {
  return (
    <span aria-hidden className="glow-ring">
      <span data-idle-pause className="glow-turn" />
    </span>
  )
}

export function Skeleton({ className }: { className?: string }): React.JSX.Element {
  return <div className={cn('shimmer rounded-lg shadow-[inset_0_1px_3px_rgb(0_0_0/0.3)]', className)} />
}

export function Field({
  label,
  help,
  count,
  max,
  children,
  className,
  action
}: {
  label?: ReactNode
  help?: ReactNode
  count?: number
  max?: number
  children: ReactNode
  className?: string
  action?: ReactNode
}): React.JSX.Element {
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {(label || action) && (
        <div className="flex items-center justify-between gap-2">
          {label && <span className="label-caps">{label}</span>}
          {action}
        </div>
      )}
      {children}
      {(help || max !== undefined) && (
        <div className="flex items-start justify-between gap-3 text-[11px] text-fg-3">
          <span>{help}</span>
          {max !== undefined && (
            <span className={cn('tabular-nums whitespace-nowrap', (count ?? 0) > max && 'text-danger')}>
              <b className="font-semibold text-fg-2">{count ?? 0}</b> / {max}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  body,
  action,
  className
}: {
  icon?: ReactNode
  title: ReactNode
  body?: ReactNode
  action?: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, ease }}
      className={cn('flex flex-col items-center justify-center gap-3 py-16 text-center', className)}
    >
      {icon && (
        <div className="clay grid size-12 place-items-center rounded-2xl text-fg-2 [&>svg]:size-5">{icon}</div>
      )}
      <div className="display text-[17px] font-semibold tracking-tight">{title}</div>
      {body && <p className="max-w-sm text-[12.5px] text-fg-3">{body}</p>}
      {action && <div className="mt-1">{action}</div>}
    </motion.div>
  )
}

/** `blur`: the picture is labelled NSFW and the setting says blur (`components/nsfw.tsx`). */
export function Avatar({ src, name, size = 28, className, blur }: { src?: string; name?: string; size?: number; className?: string; blur?: boolean }): React.JSX.Element {
  const initials = (name ?? '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
  return (
    <div
      className={cn('relative shrink-0 overflow-hidden rounded-full bg-grad shadow-[0_0_0_1.5px_var(--clay-top),0_3px_8px_-2px_rgb(0_0_0/0.6)]', className)}
      style={{ width: size, height: size }}
    >
      {src ? (
        <img src={src} alt="" className={cn('size-full object-cover transition-[filter,scale] duration-500', blur && 'scale-125 blur-[6px]')} draggable={false} />
      ) : (
        <span className="grid size-full place-items-center font-semibold text-white" style={{ fontSize: size * 0.38 }}>
          {initials}
        </span>
      )}
    </div>
  )
}

export function SectionTitle({ children, icon, action, className }: { children: ReactNode; icon?: ReactNode; action?: ReactNode; className?: string }): React.JSX.Element {
  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-fg">
        {icon && <span className="text-accent drop-shadow-[0_0_6px_var(--glow-soft)] [&>svg]:size-4">{icon}</span>}
        {children}
      </h2>
      {action}
    </div>
  )
}
