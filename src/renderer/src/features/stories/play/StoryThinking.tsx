// A story's thinking (`engine/thinking.ts`): the play panel's "Thinking" section — the narrator's level (the chat's
// effort slider, Low marked as recommended for stories), about how many tokens it thinks, the helpers' level (all at
// once, or per helper), how thinking shows, which passages keep it, and whether a script's reply format wins — plus
// the command bar's effort pill. Shown only for models that think.
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Lightbulb } from 'lucide-react'
import { THINK_BUDGET, effortLabel, type ThinkingEffort } from '@shared/llm-params'
import type { AdventureSettings, LlmConnector, LlmKind, LlmModelInfo, StoryHelper, StoryThinking } from '@shared/types'
import { Segmented, Slider, SwitchRow } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { EffortPanel, EffortPill } from '@/features/create/EffortControl'
import type { LlmChoice } from '@/lib/llm'
import { ease } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { useCollection } from '@/stores/db'
import { HELPERS, storyEffortSupport, storyThinking, thinkingPatch, type ThinkPlan } from '../engine/thinking'
import { Accordion } from './bits'

type SetSettings = (p: Partial<AdventureSettings>) => void

const kTokens = (n: number): string => (n >= 1024 && n % 1024 === 0 ? `${n / 1024}k` : n.toLocaleString())

function RowHead({ label, help }: { label: ReactNode; help?: ReactNode }): React.JSX.Element {
  return (
    <div>
      <div className="label-caps">{label}</div>
      {help && <div className="mt-1 text-[12px] font-medium text-fg-2">{help}</div>}
    </div>
  )
}

const HELPER_LEVELS: { value: ThinkingEffort | 'story'; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'story', label: 'Same' }
]

/** About how many tokens the narrator thinks (budget-forced models, Claude's budget models, OpenRouter). */
function BudgetRow({ plan, value, onChange }: { plan: ThinkPlan; value?: number; onChange: (v: number | undefined) => void }): React.JSX.Element {
  const level = plan.levelBudget
  const shown = Math.min(THINK_BUDGET.max, Math.max(THINK_BUDGET.min, value ?? level ?? THINK_BUDGET.max))
  const how =
    plan.support.how === 'budget'
      ? 'Stitch stops the narrator’s thinking at about this many tokens and the passage carries on.'
      : 'Sent to the model as its thinking budget.'
  return (
    <div className="flex flex-col gap-2">
      <RowHead
        label="Thinking budget"
        help={
          <>
            {how}
            {plan.capped !== undefined && <span className="text-warning"> Capped at {plan.capped.toLocaleString()} by this story’s context.</span>}
          </>
        }
      />
      <div className="flex min-h-5 items-center justify-between text-[12.5px]">
        <span className={cn('font-semibold tabular-nums transition-colors', value === undefined && 'text-fg-3')}>
          {value === undefined ? (level ? `About ${level.toLocaleString()} tokens (the level’s)` : 'No limit') : `About ${shown.toLocaleString()} tokens`}
        </span>
        <AnimatePresence initial={false}>
          {value !== undefined && (
            <motion.button
              key="reset"
              initial={{ opacity: 0, x: 4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 4 }}
              transition={{ duration: 0.18, ease }}
              className="text-[11px] font-semibold tracking-wide text-accent uppercase hover:brightness-125 max-md:-my-1.5 max-md:py-1.5"
              onClick={() => onChange(undefined)}
            >
              Reset{level ? ` (${kTokens(level)})` : ''}
            </motion.button>
          )}
        </AnimatePresence>
      </div>
      <Slider
        value={shown}
        onChange={(v) => onChange(v === level ? undefined : v)}
        min={THINK_BUDGET.min}
        max={THINK_BUDGET.max}
        step={THINK_BUDGET.step}
        className={cn('transition-opacity duration-300', value === undefined && 'opacity-45 hover:opacity-80')}
      />
    </div>
  )
}

/** Each helper's own level ("Default" = the helpers' setting above). */
function PerHelper({ t, onChange }: { t: StoryThinking; onChange: (h: StoryHelper, v: ThinkingEffort | 'story' | undefined) => void }): React.JSX.Element {
  const set = HELPERS.filter((h) => t.helper?.[h.id] !== undefined).length
  const [open, setOpen] = useState(set > 0)
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-white/[0.02]">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex h-10 w-full items-center gap-2 px-3 text-left transition-colors hover:bg-white/[0.03] max-md:h-11">
        <span className="flex-1 text-[11.5px] font-bold tracking-[0.06em] uppercase">Per helper</span>
        {set > 0 && <Badge tone="accent">{set} set</Badge>}
        <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ duration: 0.3, ease }} className="text-fg-3">
          <ChevronDown className="size-4" />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }}>
            <div className="flex flex-col gap-4 border-t border-line px-3 pt-4 pb-5">
              {HELPERS.map((h) => (
                <div key={h.id} className="flex flex-col gap-2">
                  <RowHead label={h.label} help={h.help} />
                  <Segmented
                    size="sm"
                    className="w-full [&>button]:flex-1 [&>button]:justify-center"
                    value={t.helper?.[h.id] ?? 'default'}
                    onChange={(v) => onChange(h.id, v === 'default' ? undefined : v)}
                    items={[{ value: 'default' as const, label: 'Default' }, ...HELPER_LEVELS]}
                  />
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/**
 * Play panel → Gameplay → Thinking. `plan` = the narrator's plan for this story's model and context (budget, its cap,
 * the room it takes); nothing shows for a model that doesn't think.
 */
export function StoryThinkingSettings({ settings, set, kind, info, plan }: { settings: AdventureSettings; set: SetSettings; kind?: LlmKind; info?: LlmModelInfo; plan: ThinkPlan }): React.JSX.Element | null {
  const support = storyEffortSupport(kind, info)
  if (!support.levels.length) return null
  const t = storyThinking(settings)
  const own = settings.thinking ?? {}
  const patch = (p: Partial<StoryThinking>): void => set(thinkingPatch(settings, p))
  return (
    <Accordion title="Thinking" icon={<Lightbulb />} aside={plan.runs ? <Badge>{effortLabel(plan.runs)}</Badge> : undefined}>
      <div className="flex flex-col gap-2">
        <RowHead label="Narrator" help="How much the story model thinks before each passage. Lower is faster; higher plans the story more carefully." />
        <div className="-mx-1 rounded-xl border border-line bg-white/[0.02]">
          <EffortPanel value={t.effort} support={support} onChange={(effort) => patch({ effort })} />
        </div>
      </div>
      {plan.takesBudget && plan.runs && plan.runs !== 'off' && <BudgetRow plan={plan} value={own.budget} onChange={(budget) => patch({ budget })} />}
      <div className="flex flex-col gap-2">
        <RowHead label="Helpers" help="The story model’s other jobs — planning pictures, who says what, the summary and memories, story characters, covers. Off keeps them quick; Same thinks like the narrator." />
        <Segmented size="sm" className="w-full [&>button]:flex-1 [&>button]:justify-center" value={t.helpers} onChange={(helpers) => patch({ helpers })} items={HELPER_LEVELS} />
      </div>
      <PerHelper t={own} onChange={(h, v) => patch({ helper: { ...own.helper, [h]: v } })} />
      <div className="flex flex-col gap-2">
        <RowHead label="Show thinking" help={t.show === 'open' ? 'Open while it’s written, then folded away.' : t.show === 'hidden' ? 'Never shown — the passage just takes a moment longer.' : 'Folded above the passage — tap to read it.'} />
        <Segmented
          size="sm"
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={t.show}
          onChange={(show) => patch({ show })}
          items={[
            { value: 'collapsed', label: 'Folded' },
            { value: 'open', label: 'Open' },
            { value: 'hidden', label: 'Hidden' }
          ]}
        />
      </div>
      <div className="flex flex-col gap-2">
        <RowHead
          label="Keep thinking"
          help={t.keep === 'all' ? 'Every passage keeps its thinking (the story grows faster).' : t.keep === 'none' ? 'Thinking is only kept while the story is open.' : 'The last few passages keep their thinking; older ones let it go to keep the story light.'}
        />
        <Segmented
          size="sm"
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={t.keep}
          onChange={(keep) => patch({ keep })}
          items={[
            { value: 'last', label: 'Last few' },
            { value: 'all', label: 'All' },
            { value: 'none', label: 'None' }
          ]}
        />
      </div>
      <SwitchRow
        label="Scripts’ reply format first"
        help="When a script starts the reply for the model (Inner Self’s thoughts), that turn runs without thinking where the model can stop thinking. Off: thinking wins and the format is left to the model."
        checked={t.scripts === 'format'}
        onChange={(v) => patch({ scripts: v ? undefined : 'think' })}
      />
      <p className="-mt-1 text-[11.5px] leading-snug text-fg-3">Thinking never appears in the story or in what the model reads next.</p>
    </Accordion>
  )
}

/** The command bar's effort pill: the narrator's level. Nothing for a model that doesn't think. */
export function StoryEffortPill({ settings, model, onSettings, className }: { settings: AdventureSettings; model?: LlmChoice; onSettings: SetSettings; className?: string }): React.JSX.Element | null {
  const conn = useCollection('connectors').find((c): c is LlmConnector => c.category === 'llm' && c.id === model?.connectorId)
  const support = storyEffortSupport(conn?.kind, conn?.models?.find((m) => m.id === model?.model))
  return <EffortPill value={storyThinking(settings).effort} support={support} onChange={(effort) => onSettings(thinkingPatch(settings, { effort }))} className={className} />
}
