// The model pill at the top of Create (Suno's "v6 ▾"): Auto or one music model. Models that aren't installed show
// "Get it", which opens the Models install plan for their recipe.
import { useState } from 'react'
import { motion } from 'motion/react'
import { Check, ChevronDown, Download, Server, Sparkles, Workflow } from 'lucide-react'
import { MUSIC_MODELS, type MusicCreateInput, type MusicModelId, type MusicModelInfo } from '@shared/music'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { Popover, Tooltip } from '@/components/ui/overlay'
import { Switch } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { InstallDialog } from '@/features/models/install'
import { RunWhereDialog } from '@/components/run-where'
import { useGen } from '@/stores/gen'
import { modelState, resolveModel, shortLabel, useMusicRecipes } from '../engine/models'
import { useMusicAutomation } from '../engine/automation'

export function ModelPicker({ draft, onChange }: { draft: MusicCreateInput; onChange: (m: MusicModelId) => void }): React.JSX.Element {
  const recipes = useMusicRecipes()
  const [open, setOpen] = useState(false)
  const [install, setInstall] = useState<MusicModelInfo | null>(null)
  // A model the linked PC that runs music jobs lacks: where it runs and how to get it there.
  const [onNode, setOnNode] = useState<MusicModelInfo | null>(null)
  const blockedOn = (m: MusicModelInfo): string | undefined => recipes.find((r) => r.id === m.recipeId)?.runs?.blocked?.nodeName
  const auto = resolveModel({ ...draft, model: 'auto' }, recipes)
  const sounds = draft.mode === 'sounds'
  const pool = MUSIC_MODELS.filter((m) => (sounds ? m.caps.sounds : m.caps.songs))
  const chosen = draft.model !== 'auto' ? MUSIC_MODELS.find((m) => m.id === draft.model) : undefined
  const chosenState = chosen ? modelState(chosen, recipes) : auto.ready ? 'ready' : 'missing'
  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        align="end"
        className="w-[330px] p-1.5"
        trigger={
          <motion.button
            whileTap={{ scale: 0.96 }}
            transition={spring}
            className="flex h-8.5 items-center gap-1.5 rounded-full border border-line bg-white/[0.04] pr-2.5 pl-3 text-[12.5px] font-semibold text-fg transition hover:border-line-strong hover:bg-white/[0.08] max-md:h-10"
          >
            {draft.model === 'auto' && <Sparkles className="size-3.5 text-accent" />}
            {shortLabel(draft.model)}
            {chosenState !== 'ready' && <span className="size-1.5 rounded-full bg-warning" />}
            <ChevronDown className="size-3.5 text-fg-3" />
          </motion.button>
        }
      >
        <div className="label-caps px-2.5 pt-1.5 pb-1">Model</div>
        <Row
          active={draft.model === 'auto'}
          onClick={() => {
            onChange('auto')
            setOpen(false)
          }}
          title={
            <span className="flex items-center gap-1.5">
              <Sparkles className="size-3.5 text-accent" /> Auto
            </span>
          }
          blurb={auto.ready ? `Picks by what you ask — now ${auto.model.label}` : 'Picks the best installed model for what you ask'}
        />
        <div className="my-1 h-px bg-line" />
        {pool.map((m) => {
          const state = modelState(m, recipes)
          return (
            <Row
              key={m.id}
              active={draft.model === m.id}
              onClick={() => {
                onChange(m.id)
                setOpen(false)
              }}
              title={m.label}
              blurb={m.blurb}
              right={
                state === 'ready' ? undefined : state === 'missing' && blockedOn(m) ? (
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      setOpen(false)
                      setOnNode(m)
                    }}
                    className="flex h-6.5 items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2.5 text-[11px] font-semibold text-fg hover:bg-warning/15"
                  >
                    <Server className="size-3 text-warning" /> Put on {blockedOn(m)}
                  </button>
                ) : state === 'missing' ? (
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      setOpen(false)
                      setInstall(m)
                    }}
                    className="flex h-6.5 items-center gap-1 rounded-full bg-grad px-2.5 text-[11px] font-semibold text-white shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--accent)_70%,transparent)] hover:brightness-110"
                  >
                    <Download className="size-3" /> Get it
                  </button>
                ) : (
                  <Badge>Soon</Badge>
                )
              }
            />
          )
        })}
        {!sounds && (
          <p className="px-2.5 pt-1.5 pb-1 text-[11px] leading-snug text-fg-3">Sounds (effects, loops, one-shots) are made by Stable Audio in the Sounds tab.</p>
        )}
        <div className="my-1 h-px bg-line" />
        <SmartRow />
      </Popover>
      <InstallDialog open={!!install} onOpenChange={(o) => !o && setInstall(null)} recipeId={install?.recipeId} title={install?.label} />
      <RunWhereDialog open={!!onNode} onOpenChange={(o) => !o && setOnNode(null)} recipeId={onNode?.recipeId} title={`${onNode?.label ?? ''} on ${onNode ? (blockedOn(onNode) ?? 'the linked PC') : ''}`} />
    </>
  )
}

function Row({ active, onClick, title, blurb, right }: { active: boolean; onClick: () => void; title: React.ReactNode; blurb: string; right?: React.ReactNode }): React.JSX.Element {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onClick())}
      className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl px-2.5 py-2 outline-none transition-colors hover:bg-white/[0.06] focus-visible:bg-white/[0.06]', active && 'bg-white/[0.06]')}
    >
      <span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border transition', active ? 'border-transparent bg-grad text-white' : 'border-line-strong')}>
        {active && <Check className="size-2.5" strokeWidth={3.5} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] font-semibold text-fg">{title}</span>
        <span className="block text-[11px] leading-snug text-fg-3">{blurb}</span>
      </span>
      {right && <span className="shrink-0 self-center">{right}</span>}
    </div>
  )
}

/** "Get <model>" for the Create button when the chosen model isn't installed. */
export function GetModelButton({ model, className }: { model: MusicModelInfo; className?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const node = useGen((s) => s.recipes.find((r) => r.id === model.recipeId)?.runs?.blocked?.nodeName)
  if (node) return <PutOnNodeButton model={model} node={node} className={className} />
  return (
    <>
      <motion.button
        whileTap={{ scale: 0.97 }}
        transition={spring}
        onClick={() => setOpen(true)}
        className={cn('flex h-12 flex-1 items-center justify-center gap-2 rounded-full border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] text-[13.5px] font-semibold text-fg transition hover:bg-[color-mix(in_oklab,var(--accent)_18%,transparent)]', className)}
      >
        <Download className="size-4 text-accent" /> Get {model.label}
      </motion.button>
      <InstallDialog open={open} onOpenChange={setOpen} recipeId={model.recipeId} title={model.label} />
    </>
  )
}

/** "Put <model> on <PC>" when the linked PC that runs music jobs lacks it (copy / download there / run here). */
function PutOnNodeButton({ model, node, className }: { model: MusicModelInfo; node: string; className?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <motion.button
        whileTap={{ scale: 0.97 }}
        transition={spring}
        onClick={() => setOpen(true)}
        className={cn('flex h-12 flex-1 items-center justify-center gap-2 rounded-full border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] text-[13.5px] font-semibold text-fg transition hover:bg-[color-mix(in_oklab,var(--accent)_18%,transparent)]', className)}
      >
        <Server className="size-4 text-accent" /> Put {model.label} on {node}
      </motion.button>
      <RunWhereDialog open={open} onOpenChange={setOpen} recipeId={model.recipeId} title={`${model.label} on ${node}`} />
    </>
  )
}

const SMART_HELP = 'Plan which models run where and make room on your GPUs before each song. Off: songs go straight to the queue.'

/** "Smart model management" for music (settings.automation.music), next to the model pill. */
export function SmartSwitch(): React.JSX.Element {
  const [on, setOn] = useMusicAutomation()
  return (
    <Tooltip
      content={
        <span className="block max-w-[260px] leading-snug">
          <b className="font-semibold">Smart model management {on ? 'on' : 'off'}</b>
          <br />
          {SMART_HELP}
        </span>
      }
    >
      <label
        className={cn(
          'flex h-8.5 cursor-default items-center gap-1.5 rounded-full border pr-1.5 pl-2.5 transition-colors max-md:hidden',
          on ? 'border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'border-line bg-white/[0.04]'
        )}
      >
        <Workflow className={cn('size-3.5', on ? 'text-accent' : 'text-fg-3')} aria-hidden />
        <span className="sr-only">Smart model management</span>
        <Switch size="sm" checked={on} onChange={setOn} />
      </label>
    </Tooltip>
  )
}

function SmartRow(): React.JSX.Element {
  const [on, setOn] = useMusicAutomation()
  return (
    <label className="flex cursor-default items-start gap-2.5 rounded-xl px-2.5 py-2 transition-colors hover:bg-white/[0.04]">
      <Workflow className={cn('mt-0.5 size-4 shrink-0', on ? 'text-accent' : 'text-fg-3')} />
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] font-semibold text-fg">Smart model management</span>
        <span className="block text-[11px] leading-snug text-fg-3">{SMART_HELP}</span>
      </span>
      <Switch size="sm" checked={on} onChange={setOn} />
    </label>
  )
}
