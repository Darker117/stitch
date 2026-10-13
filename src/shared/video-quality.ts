// Video quality presets: one setting (stories, the Director, Generate) instead of a resolution, attention and step count
// per model. Low resolution with aggressive sparse attention is what makes clips smear, glitch and morph a couple of
// seconds in, so stories and productions default to Auto: the best the GPU that renders the clip holds (its VRAM, read
// at dispatch). The H3 recipes read a preset in `comfy/recipes.ts`; the lip-sync pass sizes its chunks the same way.

export type VideoQuality = 'auto' | 'draft' | 'balanced' | 'best'
export type VideoPreset = Exclude<VideoQuality, 'auto'>

export const VIDEO_QUALITIES: { value: VideoQuality; label: string; hint: string }[] = [
  { value: 'auto', label: 'Auto', hint: 'The best your GPU holds' },
  { value: 'draft', label: 'Draft', hint: '480p, fastest — previews' },
  { value: 'balanced', label: 'Balanced', hint: '608p, fuller attention' },
  { value: 'best', label: 'Best', hint: '768p native, full attention, full steps' }
]

/**
 * Auto: Best from 15 GB (a 16 GB RTX 4080 / 5060 Ti renders FastH3 at native 768p with full attention fine — measured;
 * sparse attention is what smears and morphs), Balanced from 11 GB, else Draft. Unknown VRAM: Balanced.
 */
export function presetForVram(gb: number | undefined): VideoPreset {
  if (!gb || !Number.isFinite(gb)) return 'balanced'
  return gb >= 15 ? 'best' : gb >= 11 ? 'balanced' : 'draft'
}

export function resolveQuality(q: unknown, vramGb?: number): VideoPreset | undefined {
  if (q === 'draft' || q === 'balanced' || q === 'best') return q
  if (q === 'auto') return presetForVram(vramGb)
  return undefined
}

/** MiniMax H3 settings per preset: total megapixels, block-sparse attention (FastH3) and how much it keeps, the 4-step turbo LoRA and steps (H3 Reference), and how closely references are matched. */
export interface H3Preset {
  quality: number
  sparse: boolean
  keep: number
  turbo: boolean
  refSteps: number
  refSize: 'match' | 'max'
}

export const H3_PRESETS: Record<VideoPreset, H3Preset> = {
  draft: { quality: 0.4, sparse: true, keep: 10, turbo: true, refSteps: 4, refSize: 'match' },
  balanced: { quality: 0.6, sparse: true, keep: 25, turbo: true, refSteps: 4, refSize: 'match' },
  best: { quality: 0.98, sparse: false, keep: 100, turbo: false, refSteps: 20, refSize: 'max' }
}

/**
 * About how many times slower than Draft a preset renders (pixels × attention × steps, measured on FastH3 / H3 Reference
 * as rough factors): for time estimates until this PC has finished jobs of its own to go by.
 */
export const PRESET_COST: Record<VideoPreset, number> = { draft: 1, balanced: 2.1, best: 4.5 }

/** Frames the lip-sync pass works on at once, by VRAM (LatentSync's own guide): 80 on 24 GB … 16 on 8 GB. */
export function lipSyncChunk(gb: number | undefined): number {
  if (!gb) return 48
  return gb >= 22 ? 80 : gb >= 15 ? 48 : gb >= 11 ? 32 : 16
}

/** Can a video recipe take a voice line itself (lip sync built in), or does it need the lip-sync pass after it? */
export function nativeLipSync(recipe: { id: string; params: { key: string; type?: string }[] }): boolean {
  return recipe.params.some((p) => p.key === 'voiceGuide' || p.key === 'audios' || (p.type === 'audio' && /voice|speech|lip|audio/i.test(p.key)))
}

/** The lip-sync pass's recipe id. */
export const LIP_SYNC_RECIPE = 'lipsync-latentsync'
