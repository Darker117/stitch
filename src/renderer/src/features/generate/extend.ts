// Extend a clip in Generate: the form set up to carry it on — a reference model (FastH3 Omni, else H3 Reference) with
// the clip's last frame to start on, its end as @video1 (main cuts the last 5 s at ≤ 480p: the whole clip at full size
// stalls the reference models) and the clip's characters as the cast; FastH3 alone starts on the last frame. The user
// adds whatever else (pictures, voices, more characters) and writes what happens next. `extendOf` has main join the
// result onto the clip (`comfy/extend-jobs.ts`).
import type { Asset, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { refRecipeId } from '@/lib/characters'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useGenerateForm } from './form'

/** The model's aspect option closest to the clip's frame. */
export function nearestAspect(w: number | undefined, h: number | undefined, options: string[]): string | undefined {
  if (!w || !h || !options.length) return undefined
  const want = w / h
  const ratio = (a: string): number => {
    const [x, y] = a.split(':').map(Number)
    return x > 0 && y > 0 ? x / y : NaN
  }
  return options.filter((o) => Number.isFinite(ratio(o))).sort((a, b) => Math.abs(Math.log(ratio(a) / want)) - Math.abs(Math.log(ratio(b) / want)))[0]
}

export async function extendInGenerate(clip: Asset): Promise<void> {
  const recipes = useGen.getState().recipes
  const r = recipes.find((x) => x.id === refRecipeId() && x.available) ?? recipes.find((x) => x.id === 'h3-fast' && x.available)
  if (!r) throw new Error('Extending a clip needs FastH3, FastH3 Omni or H3 Reference — install one from the Models page.')
  const prep = await invoke('gen:extendPrep', clip.id)
  const has = (key: string): boolean => r.params.some((p) => p.key === key)
  const tags: string[] = []
  const p: Record<string, unknown> = { firstFrame: prep.frame, extendOf: clip.id }
  if (has('refVideo')) {
    p.refVideo = prep.ref
    if (prep.ref) tags.push('@video1 is the end of the previous shot: carry it on from there')
  }
  // The clip's characters as the cast: Generate puts in their pictures, voices and who is who. Nobody: the frame itself
  // is the picture a reference model needs.
  const cast: ID[] = has('images') ? (clip.characterIds ?? []).filter((id) => db.get('characters', id)) : []
  if (has('images')) {
    p.images = cast.length ? [] : [prep.frame]
    if (!cast.length) tags.push('@image1 is its last frame, where this shot opens')
  }
  if (has('audios')) p.audios = []
  const aspect = nearestAspect(clip.width, clip.height, r.params.find((x) => x.key === 'aspect')?.options?.map((o) => String(o.value)) ?? [])
  if (aspect) p.aspect = aspect
  useGenerateForm.getState().set((s) => ({
    recipe: { ...s.recipe, video: r.id },
    params: { ...s.params, [r.id]: { ...(s.params[r.id] ?? {}), ...p } },
    prompt: { ...s.prompt, video: tags.length ? `${tags.join('. ')}. ` : '' },
    cast
  }))
}
