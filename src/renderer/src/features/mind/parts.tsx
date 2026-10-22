// Small pieces of the Mind page: the mood orb, labelled bars, cards.
import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { useDecorRest } from '@/lib/idle'
import { cn } from '@/lib/utils'

/**
 * Its mood as a living orb: warm and bright when it's well, cooler and dimmer when it's low; it breathes faster when
 * stirred, slow and dim asleep. Rests while nobody's looking.
 */
export function MindOrb({ valence = 0, arousal = 0.4, asleep, size = 132, off }: { valence?: number; arousal?: number; asleep?: boolean; size?: number; off?: boolean }): React.JSX.Element {
  const rest = useDecorRest()
  // Positive moods lean to the theme's warm accent, low ones toward a cool, desaturated tone.
  const warm = Math.max(0, Math.min(1, (valence + 1) / 2))
  const sat = off ? 0 : asleep ? 30 : 55 + warm * 45
  const period = asleep ? 7 : 5.5 - arousal * 3.5
  return (
    <div className="relative grid place-items-center" style={{ width: size, height: size }}>
      <motion.div
        aria-hidden
        className="absolute inset-0 rounded-full"
        style={{
          background: `radial-gradient(circle at 35% 30%, color-mix(in oklab, var(--accent) ${Math.round(40 + warm * 50)}%, white) 0%, color-mix(in oklab, var(--accent-2) ${Math.round(50 + warm * 40)}%, #1d2340) 55%, transparent 72%)`,
          filter: `saturate(${sat}%) blur(${asleep ? 2 : 0}px)`,
          opacity: off ? 0.25 : asleep ? 0.55 : 0.95
        }}
        animate={rest || off ? { scale: 1 } : { scale: [1, 1.05 + arousal * 0.04, 1] }}
        transition={rest || off ? { duration: 0.3 } : { duration: period, repeat: Infinity, ease: 'easeInOut' }}
      />
      <div aria-hidden className="absolute inset-[18%] rounded-full bg-[radial-gradient(circle_at_40%_35%,rgb(255_255_255/0.28),transparent_60%)]" style={{ opacity: off ? 0.1 : 0.6 }} />
    </div>
  )
}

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
