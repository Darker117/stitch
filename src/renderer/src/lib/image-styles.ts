// Image style presets in the renderer (`@shared/image-styles`): the built-in looks plus the ones people and agents
// saved (`imageStyles`), what each needs (main's `styles:status`, re-read whenever models change or its downloads
// move) and applying one — to a story's stills (`storyStylePatch`, through the side panel's own `set`), to kinds of
// pictures in Settings → Images (`applyStyleToUses`) or to the Generate page's form (`applyStyleToGenerate`).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AdventureSettings, DownloadState, ImageUse, LocalModel, LoraRef } from '@shared/types'
import { BUILTIN_STYLES, builtinStyle, resolveStyle, styleEditLoras, validStyle, type ImageStylePreset, type ResolvedStyle, type StyleStatus } from '@shared/image-styles'
import { invoke, on } from '@/lib/api'
import { saveImageChoice } from '@/lib/image-settings'
import { useGenerateForm } from '@/features/generate/form'
import { db, useCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'

/** Kinds of picture a style can set in Settings → Images (sheets and edits keep the image editor). */
export const STYLE_USES: ImageUse[] = ['portraits', 'covers', 'locations', 'chat', 'director', 'artwork', 'avatar']

/** Every style: the built-in ones first, then the saved ones (newest first). */
export function useStyles(): ImageStylePreset[] {
  const saved = useCollection('imageStyles')
  return useMemo(() => [...BUILTIN_STYLES, ...saved.filter(validStyle).sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))], [saved])
}

/** A style by id (built-in or saved), as it is now. */
export function styleNow(id: string | undefined): ImageStylePreset | undefined {
  if (!id) return undefined
  const s = builtinStyle(id) ?? db.get('imageStyles', id)
  return validStyle(s) ? s : undefined
}

export function allStylesNow(): ImageStylePreset[] {
  return [...BUILTIN_STYLES, ...db.all('imageStyles').filter(validStyle)]
}

/** A style the user or an agent names: its id, its name, or a name containing it. */
export function findStyle(ref: string | undefined): ImageStylePreset | undefined {
  const r = ref?.trim().toLowerCase()
  if (!r) return undefined
  const all = allStylesNow()
  return all.find((s) => s.id.toLowerCase() === r) ?? all.find((s) => s.name.toLowerCase() === r) ?? all.find((s) => s.name.toLowerCase().includes(r) || r.includes(s.name.toLowerCase()))
}

const custom = (s: ImageStylePreset): ImageStylePreset | undefined => (s.builtin ? undefined : s)

export function styleStatus(style: ImageStylePreset, optional: string[] = []): Promise<StyleStatus> {
  return invoke('styles:status', style.id, custom(style), optional)
}

/**
 * What a style needs, kept current: re-read when the model library changes, while its files download (a few times a
 * second at most) and when Stitch's ComfyUIs come and go (the recipe's own files).
 */
export function useStyleStatus(style: ImageStylePreset | undefined, optional: string[] = []): { status?: StyleStatus; refresh: () => void } {
  const [status, setStatus] = useState<StyleStatus>()
  const key = `${style?.id}|${optional.join(',')}|${style?.updatedAt ?? ''}`
  const ref = useRef({ style, optional })
  ref.current = { style, optional }
  const refresh = useCallback(() => {
    const s = ref.current.style
    if (!s) return
    void styleStatus(s, ref.current.optional)
      .then(setStatus)
      .catch(() => undefined)
  }, [])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(refresh, [key])
  const recipes = useGen((s) => s.recipes)
  useEffect(refresh, [recipes, refresh])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const soon = (): void => {
      if (!timer) timer = setTimeout(() => ((timer = undefined), refresh()), 400)
    }
    const offs = [on('models:changed', (c) => void (c?.looks || soon())), on('download:progress', (d) => (d.status !== 'downloading' || status?.downloading ? soon() : undefined))]
    return () => {
      offs.forEach((off) => off())
      if (timer) clearTimeout(timer)
    }
  }, [refresh, status?.downloading])
  return { status, refresh }
}

/** Download what a style is missing (asks main; a missing Civitai key throws NEED_KEY's text). */
export function installStyle(style: ImageStylePreset, optional: string[] = [], only?: string[]): Promise<DownloadState[]> {
  return invoke('styles:install', style.id, { preset: custom(style), optional, only })
}

export async function resolvedStyle(style: ImageStylePreset, use: 'stills' | 'single', optional: string[] = []): Promise<ResolvedStyle> {
  const local = await invoke('models:local', false).catch(() => [] as LocalModel[])
  return resolveStyle(style, local, { use, optional })
}

/** The edit LoRAs a story's style switched on (for the faces pass of that story's stills). */
export async function storyEditLoras(settings: AdventureSettings | undefined): Promise<LoraRef[]> {
  const style = styleNow(settings?.imageGen?.style)
  if (!style) return []
  const local = await invoke('models:local', false).catch(() => [] as LocalModel[])
  return styleEditLoras(style, local, settings?.imageGen?.styleExtras ?? [])
}

/** The image editor's style line for a story's stills, when its style has one. */
export function storyEditStyle(settings: AdventureSettings | undefined): string | undefined {
  return styleNow(settings?.imageGen?.style)?.edit?.style
}

/**
 * A story's settings with a style applied to its stills: the style's image model, its checkpoint and LoRAs (the ones
 * installed — the rest join once they're downloaded and the style is applied again), its sampler settings and words;
 * the clips get its clip words when they have none of their own (or had the previous style's).
 */
export async function storyStylePatch(s: AdventureSettings, style: ImageStylePreset, optional: string[] = []): Promise<{ patch: Partial<AdventureSettings>; resolved: ResolvedStyle }> {
  const r = await resolvedStyle(style, 'stills', optional)
  const prev = styleNow(s.imageGen?.style)
  const keepClip = !!s.videoGen?.trigger && s.videoGen.trigger !== prev?.video?.trigger
  const patch: Partial<AdventureSettings> = {
    imageRecipeId: r.recipeId,
    imageGen: { ...s.imageGen, model: r.model, loras: r.loras.length ? r.loras : undefined, params: r.params, trigger: r.trigger, style: style.id, styleExtras: optional.length ? optional : undefined },
    ...(keepClip || !r.videoTrigger ? {} : { videoGen: { ...s.videoGen, trigger: r.videoTrigger } })
  }
  return { patch, resolved: r }
}

/** Set kinds of picture in Settings → Images to a style (each keeps the style's name until changed by hand). */
export async function applyStyleToUses(style: ImageStylePreset, uses: ImageUse[], optional: string[] = []): Promise<ResolvedStyle> {
  const r = await resolvedStyle(style, 'single', optional)
  const params: Record<string, unknown> = { ...r.params, ...(r.model ? { model: r.model } : {}), ...(r.loras.length ? { loras: r.loras } : {}) }
  for (const use of uses) saveImageChoice(use, { recipeId: r.recipeId, params, styleId: style.id, trigger: r.trigger })
  return r
}

/** Set the Generate page up for a style: its model, settings and words (added to the end of the image prompt). */
export async function applyStyleToGenerate(style: ImageStylePreset, optional: string[] = []): Promise<ResolvedStyle> {
  const r = await resolvedStyle(style, 'single', optional)
  const params: Record<string, unknown> = { ...r.params, ...(r.model ? { model: r.model } : {}), loras: r.loras }
  useGenerateForm.getState().set((f) => {
    const cur = f.prompt.image ?? ''
    const have = cur.toLowerCase()
    const add = (r.trigger ?? '')
      .split(',')
      .map((w) => w.trim())
      .filter((w) => w && !have.includes(w.toLowerCase()))
    const prompt = [cur.trim(), add.join(', ')].filter(Boolean).join(cur.trim() ? ', ' : '')
    return { recipe: { ...f.recipe, image: r.recipeId }, params: { ...f.params, [r.recipeId]: { ...(f.params[r.recipeId] ?? {}), ...params } }, prompt: { ...f.prompt, image: prompt }, style: style.id }
  })
  return r
}

/** Bytes as "6.7 GB" / "218 MB". */
export function styleSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}
