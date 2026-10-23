// Small pieces of the Mind page: labelled bars, cards, times.
import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { cn } from '@/lib/utils'

/** A labelled bar (0..1), optionally with a marker for where it started. */
export function Meter({ label, value, mark, hint, tone = 'accent', right }: { label: ReactNode; value: number; mark?: number; hint?: ReactNode; tone?: 'accent' | 'warm' | 'cool' | 'danger'; right?: ReactNode }): React.JSX.Element {
  const v = Math.max(0, Math.min(1, value))
  const fill = tone === 'danger' ? 'bg-danger' : tone === 'cool' ? 'bg-[color-mix(in_oklab,var(--accent-2)_70%,#6b7cff)]' : tone === 'warm' ? 'bg-grad' : 'bg-accent'
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="font-medium text-fg">{label}</span>
        <span className="text-[11px] text-fg-3">{right ?? `${Math.round(v * 100)}%`}</span>
      </div>
      <div className="milled relative h-2 overflow-hidden rounded-full">
        <motion.div className={cn('absolute inset-y-0 left-0 rounded-full', fill)} initial={false} animate={{ width: `${v * 100}%` }} transition={{ type: 'spring', stiffness: 160, damping: 24 }} />
        {mark !== undefined && <div className="absolute inset-y-0 w-0.5 bg-white/70" style={{ left: `calc(${Math.max(0, Math.min(1, mark)) * 100}% - 1px)` }} />}
      </div>
      {hint && <div className="text-[11px] leading-snug text-fg-3">{hint}</div>}
    </div>
  )
}

export function Card({ title, icon, children, className, action }: { title: ReactNode; icon?: ReactNode; children: ReactNode; className?: string; action?: ReactNode }): React.JSX.Element {
  return (
    <section className={cn('glass flex flex-col gap-3 rounded-2xl border border-line p-4', className)}>
      <header className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-[13px] font-semibold text-fg [&>svg]:size-4 [&>svg]:text-fg-2">
          {icon}
          {title}
        </h3>
        {action}
      </header>
      {children}
    </section>
  )
}

/** "3:12 p.m." / "yesterday 9:40 p.m." / "12 Oct" */
export function when(at: number): string {
  const d = new Date(at)
  const now = new Date()
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.toDateString() === now.toDateString()) return time
  const y = new Date(now.getTime() - 86_400_000)
  if (d.toDateString() === y.toDateString()) return `yesterday ${time}`
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}

/** A length of time in words. */
export function span(ms: number): string {
  const m = ms / 60_000
  if (m < 1) return 'moments'
  if (m < 60) return `${Math.round(m)} min`
  const h = m / 60
  if (h < 24) return `${Math.round(h)} h`
  const d = h / 24
  return d < 30 ? `${Math.round(d)} day${Math.round(d) === 1 ? '' : 's'}` : `${Math.round(d / 30)} mo`
}
