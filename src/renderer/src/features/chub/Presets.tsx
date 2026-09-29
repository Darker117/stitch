// Story presets (collection `storyPresets`): generation presets from Chub or preset files (SillyTavern / Chub
// style), applied to a story's model settings (`presetSettings` from @shared/tavern), and listed in
// Settings → Chub.ai.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ExternalLink, FileUp, SlidersHorizontal, Trash2 } from 'lucide-react'
import type { StoryPreset } from '@shared/chub'
import type { AdventureSettings } from '@shared/types'
import { formatParam, PARAM_SPECS } from '@shared/llm-params'
import { presetSettings } from '@shared/tavern'
import { Button, IconButton } from '@/components/ui/button'
import { Select } from '@/components/ui/overlay'
import { cn, timeAgo } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { openOnChub } from './api'
import { useCardFile } from './Files'

export function useStoryPresets(): StoryPreset[] {
  const list = useCollection('storyPresets')
  return useMemo(() => [...list].sort((a, b) => b.createdAt - a.createdAt), [list])
}

const SHORT: Partial<Record<string, string>> = { temperature: 'temp', topP: 'top-p', topK: 'top-k', minP: 'min-p' }

/** "temp 0.9 · min-p 0.05 · 400-token replies" */
export function presetSummary(p: StoryPreset): string {
  const s = presetSettings(p)
  const bits: string[] = []
  const add = (k: string, v: number | undefined): void => {
    if (v === undefined) return
    const spec = PARAM_SPECS.find((p) => p.key === k)
    if (spec?.off !== undefined && v === spec.off) return
    bits.push(`${SHORT[k] ?? spec?.label.toLowerCase() ?? k} ${spec ? formatParam(spec, v) : v}`)
  }
  add('temperature', s.temperature)
  add('topP', s.topP)
  add('topK', s.topK)
  for (const [k, v] of Object.entries(s.samplers ?? {})) add(k, v)
  if (s.responseLength) bits.push(`${s.responseLength}-token replies`)
  if (s.contextLength) bits.push(`${Math.round(s.contextLength / 1024)}k context`)
  return bits.join(' · ') || 'No settings Stitch uses'
}

/** Story model settings → "Preset": pick one and apply its samplers and lengths to this story. */
export function PresetApply({ onApply, className }: { onApply: (s: Partial<AdventureSettings>) => void; className?: string }): React.JSX.Element {
  const presets = useStoryPresets()
  const navigate = useNavigate()
  const [id, setId] = useState<string | undefined>(undefined)
  const [applied, setApplied] = useState<string | null>(null)
  const current = presets.find((p) => p.id === id) ?? presets[0]
  const apply = (): void => {
    if (!current) return
    onApply(presetSettings(current))
    setApplied(current.id)
    setTimeout(() => setApplied((a) => (a === current.id ? null : a)), 1800)
    toast.success(`Preset “${current.name}” applied`, presetSummary(current))
  }
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="label-caps">Preset</div>
      {presets.length ? (
        <>
          <div className="flex items-center gap-2">
            <Select size="md" value={current?.id} onChange={setId} options={presets.map((p) => ({ value: p.id, label: p.name, hint: presetSummary(p) }))} className="min-w-0 flex-1" />
            <Button variant="secondary" onClick={apply} icon={applied === current?.id ? <Check className="size-3.5 text-success" /> : <SlidersHorizontal className="size-3.5" />}>
              Apply
            </Button>
          </div>
          <div className="text-[11.5px] leading-snug text-fg-3">Sets this story’s samplers{current?.responseLength || current?.contextLength ? ' and lengths' : ''}. Everything stays adjustable below.</div>
        </>
      ) : (
        <div className="text-[12px] leading-snug text-fg-3">
          No presets yet.{' '}
          <button className="font-semibold text-accent hover:brightness-125" onClick={() => navigate('/stories/chub?kind=preset')}>
            Find some on Chub
          </button>{' '}
          or import a preset file in Settings → Chub.ai.
        </div>
      )}
    </div>
  )
}

/** Settings → Chub.ai → Story presets. */
export function PresetList(): React.JSX.Element {
  const presets = useStoryPresets()
  const navigate = useNavigate()
  const file = useCardFile()
  const remove = (p: StoryPreset): void => {
    void db.remove('storyPresets', p.id)
    useToasts.getState().push({ title: `Removed “${p.name}”`, action: { label: 'Undo', run: () => void db.put('storyPresets', p) } })
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="label-caps flex-1">Story presets</div>
        <Button size="sm" variant="ghost" icon={<FileUp className="size-3.5" />} onClick={() => void file.pick()}>
          Preset file
        </Button>
        <Button size="sm" variant="secondary" onClick={() => navigate('/stories/chub?kind=preset')}>
          Browse presets
        </Button>
      </div>
      {presets.length ? (
        <div className="flex flex-col gap-1.5">
          <AnimatePresence initial={false}>
            {presets.map((p) => (
              <motion.div key={p.id} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: -10 }} transition={spring} className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-white/[0.06] text-fg-2">
                  <SlidersHorizontal className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold">{p.name}</div>
                  <div className="truncate text-[11.5px] text-fg-3">
                    {presetSummary(p)} · {p.fullPath ? `Chub · ${p.fullPath}` : p.source || 'file'} · {timeAgo(p.createdAt)}
                  </div>
                </div>
                {p.fullPath && (
                  <IconButton label="Open on chub.ai" size="sm" onClick={() => openOnChub({ kind: 'preset', fullPath: p.fullPath! })} className="max-md:size-9">
                    <ExternalLink className="size-3.5" />
                  </IconButton>
                )}
                <IconButton label={`Remove ${p.name}`} size="sm" className="hover:text-danger max-md:size-9" onClick={() => remove(p)}>
                  <Trash2 className="size-3.5" />
                </IconButton>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-line-strong p-3.5 text-[12px] leading-snug text-fg-2">Presets you use from Chub or a preset file land here. Apply one from a story’s AI model settings (side panel → Gameplay → Model settings).</div>
      )}
      {file.element}
    </div>
  )
}

