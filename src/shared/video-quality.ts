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
 * `shared` = graphics built into the processor (Ryzen AI: a Radeon 8060S with most of the PC's memory set aside): the
 * memory is there but the chip is several times slower than the cards Best was measured on, and Best costs 2× a
 * Balanced clip — so Auto stops at Balanced there (Best stays a choice).
 */
export function presetForVram(gb: number | undefined, shared = false): VideoPreset {
  if (!gb || !Number.isFinite(gb)) return 'balanced'
  const byMemory = gb >= 15 ? 'best' : gb >= 11 ? 'balanced' : 'draft'
  return shared && byMemory === 'best' ? 'balanced' : byMemory
}

export function resolveQuality(q: unknown, vramGb?: number, shared = false): VideoPreset | undefined {
  if (q === 'draft' || q === 'balanced' || q === 'best') return q
  if (q === 'auto') return presetForVram(vramGb, shared)
  return undefined
}

/**
 * FastH3 Omni — FastVideo's 8-step reference-to-video H3 (pictures, clips and voices as references): the model the
 * reference recipe (`h3-reference`) runs, and the reference model automatic clips use first.
 */
export const H3_OMNI_FILE = /fasth3[_ -]?omni|omniref/i

/**
 * H3 Reference — MiniMax's own ref2va reference-to-video model (`h3-ref2va`): real CFG, 20 steps, or 4 with its turbo
 * LoRA. Slower than FastH3 Omni (measured on the 4080 at Best: 279 s a step × 20 ≈ 1.5 h a 15 s clip); automatic clips
 * use it when FastH3 Omni isn't installed.
 */
export const H3_REF2VA_FILE = /ref2va/i
export const H3_REF2VA_RECIPE = 'h3-ref2va'

/** H3 Reference per preset: its 4-step turbo LoRA (Draft / Balanced) or not (Best), and the steps without it — also when the LoRA isn't installed (4 steps without it leave a clip half-made). */
export const REF2VA_STEPS: Record<VideoPreset, { turbo: boolean; steps: number }> = {
  draft: { turbo: true, steps: 20 },
  balanced: { turbo: true, steps: 20 },
  best: { turbo: false, steps: 20 }
}

/** MiniMax H3 settings per preset (FastH3 and FastH3 Omni, both 8 steps): total megapixels, block-sparse attention and how much it keeps, and how closely references are matched. */
export interface H3Preset {
  quality: number
  sparse: boolean
  keep: number
  refSize: 'match' | 'max'
}

export const H3_PRESETS: Record<VideoPreset, H3Preset> = {
  draft: { quality: 0.4, sparse: true, keep: 10, refSize: 'match' },
  balanced: { quality: 0.6, sparse: true, keep: 25, refSize: 'match' },
  best: { quality: 0.98, sparse: false, keep: 100, refSize: 'max' }
}

/**
 * About how many times slower than Draft a preset renders (pixels × attention, measured on FastH3 as rough factors; FastH3
 * Omni takes FastH3's 8 steps too): for time estimates until this PC has finished jobs of its own to go by.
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
