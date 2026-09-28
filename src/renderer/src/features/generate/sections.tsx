// A1111-style sections of a recipe's settings (Sampling, Size & batch, Hires. fix…): collapsible cards with a
// one-line summary while closed; sections with a switch (Hires. fix, Refiner) turn the feature on from the header.
import type { ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown } from 'lucide-react'
import type { ParamSpec, RecipeInfo } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Switch } from '@/components/ui/controls'
import { sections, summary, type Values } from './spec'

export function ParamSections({
  recipe,
  values,
  open,
  onOpen,
  onToggle,
  render
}: {
  recipe: RecipeInfo
  values: Values
  /** Which sections are open (by id). */
  open: Record<string, boolean>
  onOpen: (id: string, open: boolean) => void
  /** A section's switch changed (its bool param). */
  onToggle: (key: string, on: boolean) => void
  render: (spec: ParamSpec) => ReactNode
}): React.JSX.Element | null {
  const list = sections(recipe, values)
  if (!list.length) return null
  return (
    <div className="space-y-2">
      {list.map((sec) => {
        const on = sec.toggle ? values[sec.toggle.key] === true : true
        const expanded = !!open[sec.id]
        const line = summary(recipe, sec.id, values)
        return (
          <motion.div
            key={sec.id}
            layout="position"
            transition={{ duration: 0.3, ease }}
            className={cn(
              'rounded-xl border transition-colors duration-300',
              sec.toggle && on ? 'border-[color-mix(in_oklab,var(--accent)_38%,transparent)] bg-[color-mix(in_oklab,var(--accent)_5%,transparent)]' : 'border-line'
            )}
          >
            <div className="flex min-h-10 items-center gap-2 pr-2 max-md:min-h-12">
              <button onClick={() => onOpen(sec.id, !expanded)} className="group flex min-w-0 flex-1 items-center gap-2.5 py-2 pl-3.5 text-left" aria-expanded={expanded}>
                <span className={cn('shrink-0 text-[12px] font-semibold transition-colors', expanded || (sec.toggle && on) ? 'text-fg' : 'text-fg-2 group-hover:text-fg')}>{sec.label}</span>
                <AnimatePresence initial={false}>
                  {!expanded && line && (
                    <motion.span key="sum" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} className="min-w-0 truncate text-[11px] text-fg-3">
                      {line}
                    </motion.span>
                  )}
                </AnimatePresence>
              </button>
              {sec.toggle && (
                <Switch
                  size="sm"
                  checked={on}
                  onChange={(v) => {
                    onToggle(sec.toggle!.key, v)
                    if (v) onOpen(sec.id, true)
                  }}
                />
              )}
              <button onClick={() => onOpen(sec.id, !expanded)} aria-label={expanded ? `Close ${sec.label}` : `Open ${sec.label}`} className="grid size-7 place-items-center rounded-md text-fg-3 transition hover:bg-white/[0.06] hover:text-fg max-md:size-9">
                <ChevronDown className={cn('size-3.5 transition-transform duration-300', expanded && 'rotate-180')} />
              </button>
            </div>
            <AnimatePresence initial={false}>
              {expanded && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
                  <div className="space-y-4 border-t border-line p-3.5">
                    {sec.toggle && !on ? (
                      <p className="text-[12px] leading-relaxed text-fg-3">
                        {sec.toggle.help ?? `${sec.label} is off.`} <span className="text-fg-2">Switch it on to set it up.</span>
                      </p>
                    ) : (
                      sec.specs.map((s) => <div key={s.key}>{render(s)}</div>)
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )
      })}
    </div>
  )
}
