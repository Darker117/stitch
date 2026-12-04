// The clip quality setting (stories, the Director): Auto / Draft / Balanced / Best (`@shared/video-quality`), with what
// Auto comes to on this PC's GPUs, and the lip-sync pass's state for a model that can't take a voice itself.
import { useMemo } from 'react'
import type { RecipeInfo } from '@shared/types'
import { presetForVram, VIDEO_QUALITIES, type VideoQuality } from '@shared/video-quality'
import { Segmented } from '@/components/ui/controls'
import { Field } from '@/components/ui/misc'
import { InstallMissingButton } from '@/features/models/install'
import { needsLipSyncPass } from '@/lib/lip-sync'
import { useGen } from '@/stores/gen'

/** The VRAM of the biggest GPU a ComfyUI that renders here has (GB), when one is up. */
export function useRenderVram(): number | undefined {
  const comfy = useGen((s) => s.comfy)
  return useMemo(() => {
    const gb = comfy.filter((c) => c.online && c.vramTotal).map((c) => c.vramTotal! / 1024 ** 3)
    return gb.length ? Math.max(...gb) : undefined
  }, [comfy])
}

/** That GPU is part of the processor and shares the PC's memory (Auto stops at Balanced there). */
export function useRenderShared(): boolean {
  const comfy = useGen((s) => s.comfy)
  return useMemo(() => {
    const up = comfy.filter((c) => c.online && c.vramTotal)
    return up.length > 0 && !!up.reduce((a, b) => ((b.vramTotal ?? 0) > (a.vramTotal ?? 0) ? b : a)).sharedMem
  }, [comfy])
}

const PRESET_LABEL = { draft: 'Draft', balanced: 'Balanced', best: 'Best' } as const

export function VideoQualityField({ value, onChange, help }: { value: VideoQuality | undefined; onChange: (q: VideoQuality) => void; help?: string }): React.JSX.Element {
  const vram = useRenderVram()
  const shared = useRenderShared()
  const q = value ?? 'auto'
  const auto = presetForVram(vram, shared)
  const hint = VIDEO_QUALITIES.find((x) => x.value === q)?.hint ?? ''
  return (
    <Field
      label="Quality"
      help={
        q === 'auto'
          ? `${vram ? `${PRESET_LABEL[auto]} on your ${Math.round(vram)} GB GPU` : 'Balanced until a ComfyUI is up'} — the best it holds. ${help ?? 'Low quality is what makes clips smear and morph after a second or two.'}`
          : `${hint}.${q === 'best' && vram && vram < 20 ? ` Slow on a ${Math.round(vram)} GB GPU.` : ''} ${help ?? ''}`.trim()
      }
    >
      <Segmented<VideoQuality> size="sm" className="w-full [&>button]:flex-1 [&>button]:justify-center" value={q} onChange={onChange} items={VIDEO_QUALITIES.map((x) => ({ value: x.value, label: x.label }))} />
    </Field>
  )
}

/** For a video model that can't take a voice itself: lips follow the lines through the lip-sync pass — installed, or how to get it. */
export function LipSyncNote({ recipe }: { recipe: RecipeInfo | undefined }): React.JSX.Element | null {
  const pass = useGen((s) => s.recipes.find((r) => r.id === 'lipsync-latentsync'))
  if (!recipe || !needsLipSyncPass(recipe)) return null
  if (pass?.available) return <p className="text-[11.5px] leading-snug text-fg-3">{recipe.name} can’t follow a voice itself: its clips are lip-synced to the lines afterwards (LatentSync).</p>
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-[11.5px] leading-snug text-warning">{recipe.name} can’t follow a voice itself — install the lip-sync pass so mouths match the lines.</p>
      {pass && <InstallMissingButton recipe={pass} className="self-start" size="sm" />}
    </div>
  )
}
