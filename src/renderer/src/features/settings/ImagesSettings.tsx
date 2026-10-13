// Settings → Images: one image style for every kind of picture at once, then the image model and its settings
// (checkpoint, LoRAs, sampling, size, hires fix…) for each kind of picture Stitch makes for you. Each one is also
// changeable where it's made; stories keep their own. Picture checks: the model that looks at every picture and clip
// the Director makes before it's used (`lib/inspect.ts`).
import { Eye, ImageIcon, RotateCcw } from 'lucide-react'
import type { ThinkingEffort } from '@shared/llm-params'
import type { ImageUse } from '@shared/types'
import { ModelPicker } from '@/components/model-picker'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { inspectModelName, useInspectLlm } from '@/lib/inspect'
import { useDirectorLlm } from '@/features/studio/director/llm'
import type { ImageStylePreset } from '@shared/image-styles'
import { ImageUseButton } from '@/components/image-settings'
import { StylePicker } from '@/components/image-styles'
import { IMAGE_USES } from '@/lib/image-settings'
import { applyStyleToUses, STYLE_USES } from '@/lib/image-styles'
import { SectionTitle } from '@/components/ui/misc'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

const ORDER: ImageUse[] = ['chat', 'edits', 'portraits', 'sheets', 'locations', 'director', 'covers', 'artwork', 'avatar']

const EFFORTS: { value: ThinkingEffort; label: string }[] = [
  { value: 'off', label: 'Quick' },
  { value: 'low', label: 'Careful' },
  { value: 'medium', label: 'Thorough' },
  { value: 'high', label: 'Meticulous' }
]

/** The model that checks every picture and clip before it's used, and how hard it looks. */
function PictureChecks(): React.JSX.Element {
  const inspect = useSettings((s) => s.settings?.inspect)
  const update = useSettings((s) => s.update)
  const director = useDirectorLlm()
  const llm = useInspectLlm(director)
  const chosen = inspect?.llm
  const effort = inspect?.effort ?? 'low'
  return (
    <div data-learn-title="Picture checks" className="space-y-3 rounded-2xl border border-line px-4 py-3.5">
      <div className="flex items-start gap-2.5">
        <span className="glow-accent mt-0.5 [&>svg]:size-4">
          <Eye />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-fg">Picture checks</div>
          <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">
            Before the Director builds on a picture, a model that can see checks every detail: each hand’s fingers, faces, every outfit piece against the character’s sheet, who is in it and who shouldn’t be, the place, text, the art style. It also checks every frame of each clip for cuts, morphing and moving lips. Anything that fails is repaired or made again before it reaches a video. Use a model that can see: a vision model in LM Studio or Ollama (it takes turns with the renders on your GPU), or a cloud model.
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
        <ModelPicker value={chosen ?? llm ?? undefined} onChange={(c) => void update({ inspect: { ...inspect, llm: c } })} only={(m) => !!m.vision} empty="Only models that can see pictures are listed. LM Studio shows vision models with an eye; a GGUF needs its mmproj file next to it." className="max-w-[320px]" />
        {chosen && (
          <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={() => void update({ inspect: { ...inspect, llm: null } })}>
            Automatic
          </Button>
        )}
        <span className={llm ? 'text-[11.5px] text-fg-2' : 'text-[11.5px] text-warning'}>
          {llm ? `Checks with ${inspectModelName(llm)}${chosen ? '' : ' (automatic: the Director’s model when it can see, else the first model that can)'}` : 'No model that can see pictures is set up. Pictures are used unchecked until there is one.'}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="label-caps">How hard it looks</span>
        <Segmented size="sm" value={effort} onChange={(v) => void update({ inspect: { ...inspect, effort: v } })} items={EFFORTS} />
        <span className="text-[11px] text-fg-3">For models that think before answering. Thorough takes longer per picture.</span>
      </div>
    </div>
  )
}

export function ImagesSettings(): React.JSX.Element {
  const gen = useSettings((s) => s.settings?.imageGen)
  // The style every kind of picture a style sets is on, when they all agree.
  const ids = new Set(STYLE_USES.map((u) => gen?.[u]?.styleId || ''))
  const current = ids.size === 1 ? [...ids][0] || undefined : undefined
  const apply = async (style: ImageStylePreset, optional: string[]): Promise<void> => {
    const r = await applyStyleToUses(style, STYLE_USES, optional)
    toast.success(`${style.name} for every picture`, r.notes[0] ?? 'Portraits, covers, location sheets, chats, the Director, artwork and your avatar. Character sheets and edits keep the image editor.')
  }
  return (
    <div className="space-y-6">
      <div>
        <SectionTitle icon={<ImageIcon />}>Images</SectionTitle>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
          The model each kind of picture is made with, and every one of its settings — checkpoint, LoRAs, sampling, size, hires fix. You can change each one where it’s made too. A story’s stills have their own, in the story’s side panel → AI models.
        </p>
      </div>
      <div className="space-y-2.5">
        <div>
          <div className="text-[13px] font-semibold text-fg">One style for everything</div>
          <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">
            A look with its exact base model, LoRAs and settings, for every kind of picture below except character sheets and edits (they keep the image editor, so characters stay themselves).
          </div>
        </div>
        <StylePicker value={current} onApply={apply} applyLabel="Use for every picture" wide />
      </div>
      <PictureChecks />
      <div className="space-y-2.5">
        {ORDER.map((use) => (
          <div key={use} className="flex items-center gap-4 rounded-2xl border border-line px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold text-fg">{IMAGE_USES[use].label}</div>
              <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{IMAGE_USES[use].help}</div>
            </div>
            <ImageUseButton use={use} className="w-[300px] shrink-0 max-md:w-full" />
          </div>
        ))}
      </div>
    </div>
  )
}
