// What a feature saves of an image model's settings and how a render takes them (no UI — the story engine and
// other background code use it too). The panel that edits them is `components/image-settings.tsx`: the model (or
// Automatic), its checkpoint, the LoRA stack and every section the Generate page has — Sampling, Size, Hires. fix,
// Refiner, Advanced. A feature keeps what it fills in itself (the prompt, reference pictures, image to image, often
// the aspect ratio) and stores the rest as one params object (`ImageParams`).
import { useMemo } from 'react'
import type { GenRequest, ImageChoice, ImageUse, LoraRef, ParamSpec, RecipeInfo } from '@shared/types'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'

/** The settings a feature keeps for its image model: the recipe's own param keys (model, loras, sampler, hires…). */
export type ImageParams = Record<string, unknown>

/** What a picture (clip, song, model) is made from — always the feature's to fill in, never a saved setting. */
export const CONTENT_TYPES = new Set(['prompt', 'image', 'images', 'mask', 'audio', 'audios', 'video', 'layout', 'file3d'])
export const CONTENT_KEYS = new Set(['sizeFrom', 'firstFrame', 'lastFrame', 'refVideo', 'voiceGuide', 'soundtrack', 'lyrics', 'sourceAudio'])
export const CONTENT_GROUPS = new Set(['img2img'])

/** On Automatic the model isn't known yet: what carries over to whichever image model runs. */
export const AUTO_KEYS = ['loras', 'hires', 'hiresUpscaler', 'hiresScale', 'hiresSteps']

/** A param the settings panel offers (not the picture's content, not one the feature sets itself). */
export function isSetting(spec: ParamSpec, omit: readonly string[]): boolean {
  if (CONTENT_TYPES.has(spec.type) || CONTENT_KEYS.has(spec.key)) return false
  if (spec.group && CONTENT_GROUPS.has(String(spec.group))) return false
  // Batch size: features that want several pictures have their own count.
  if (spec.key === 'batchSize') return false
  return !omit.includes(spec.key)
}

/** Saved settings with a change applied (cleared settings leave no key behind). */
export function mergeImageParams(cur: ImageParams | undefined, patch: ImageParams): ImageParams | undefined {
  const out: ImageParams = { ...cur }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete out[k]
    else out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** Another model was picked: its own settings start fresh, the LoRAs and hires fix carry over. */
export function keptOnModelChange(cur: ImageParams | undefined): ImageParams | undefined {
  return mergeImageParams(undefined, Object.fromEntries(Object.entries(cur ?? {}).filter(([k]) => AUTO_KEYS.includes(k))))
}

/** The image recipes a picker lists. */
export function imageRecipes(recipes: RecipeInfo[], modes?: readonly string[]): RecipeInfo[] {
  return kindRecipes(recipes, 'image', modes)
}

/** The recipes of one kind of media (image, video, audio, 3D) a picker lists. */
export function kindRecipes(recipes: RecipeInfo[], kind: RecipeInfo['kind'], modes?: readonly string[]): RecipeInfo[] {
  return recipes.filter((r) => r.kind === kind && (!modes || modes.includes(r.mode)))
}

/** Automatic's settings drawn like a recipe's: the LoRA stack and the hires fix every image model has. */
export function autoRecipe(recipes: RecipeInfo[]): RecipeInfo | undefined {
  const base = recipes.find((r) => r.kind === 'image' && r.params.some((p) => p.key === 'hires'))
  if (!base) return undefined
  const loras: ParamSpec = { key: 'loras', label: 'LoRAs', type: 'loras', folder: 'loras', default: [], help: 'Applied to whichever model runs, when they were made for it.' }
  return { ...base, id: '__auto', name: 'Automatic', baseModelMatch: undefined, params: [loras, ...base.params.filter((p) => AUTO_KEYS.includes(p.key) && p.key !== 'loras')] }
}

/**
 * What a render on `recipe` takes from a feature's saved settings: every setting of the chosen recipe when it's the
 * one that runs, on Automatic (`chosenId` unset) the LoRAs and hires fix — only keys that recipe has, never content.
 * LoRAs made for another family are the caller's to filter (`lorasFor`).
 */
export function imageSettingsFor(recipe: RecipeInfo | undefined, chosenId: string | undefined, params: ImageParams | undefined): ImageParams {
  if (!recipe || !params) return {}
  if (chosenId && recipe.id !== chosenId) return {}
  const out: ImageParams = {}
  for (const spec of recipe.params) {
    if (!isSetting(spec, [])) continue
    if (!chosenId && !AUTO_KEYS.includes(spec.key)) continue
    const v = params[spec.key]
    if (v === undefined || v === null || (Array.isArray(v) && !v.length && spec.type === 'loras') || (v === '' && spec.type === 'text')) continue
    out[spec.key] = v
  }
  return out
}

/**
 * A request with the settings the user chose for it merged in: the feature's content stays, a negative prompt of
 * theirs is added to the feature's own. LoRAs: those picked for the chosen model go in; on Automatic they may be made
 * for another family, so only `loras` given here (filtered by the caller, `lorasFor`) do.
 */
export function withImageSettings(req: GenRequest, chosenId: string | undefined, params: ImageParams | undefined, loras?: LoraRef[]): GenRequest {
  const recipe = useGen.getState().recipes.find((r) => r.id === req.recipeId)
  const mine = imageSettingsFor(recipe, chosenId, params)
  if (!chosenId) delete mine.loras
  if (!Object.keys(mine).length && !loras) return req
  const next = { ...req.params, ...mine }
  const theirs = typeof req.params.negative === 'string' ? req.params.negative.trim() : ''
  if (typeof mine.negative === 'string' && theirs && !mine.negative.includes(theirs)) {
    // Theirs, then the words of mine it doesn't have already (a style's negative repeats the usual quality words).
    const have = new Set(theirs.split(',').map((w) => w.trim().toLowerCase()))
    const extra = mine.negative.split(',').map((w) => w.trim()).filter((w) => w && !have.has(w.toLowerCase()))
    next.negative = [theirs, ...extra].join(', ')
  }
  if (loras && recipe?.params.some((p) => p.type === 'loras')) next.loras = loras
  return { ...req, params: next }
}

// ─── Per kind of picture (Settings → Images) ─────────────────────────────────

const EDIT_MODES = ['reference', 'image-edit']
const PAINT_MODES = ['text', 'reference']
const ALL_MODES = ['text', 'reference', 'image-edit']

/**
 * Each kind of picture with its own model: what it is, which models fit it and what Automatic does. `painted` = the
 * line under the picker when the chosen model can't take reference pictures (it paints, the image editor matches).
 */
export const IMAGE_USES: Record<ImageUse, { label: string; help: string; modes: string[]; automatic: string; omit: string[]; painted?: (model: string, editor: string) => string }> = {
  sheets: {
    label: 'Character sheets',
    help: 'Every angle, expression and light of a character from their reference. Any image model: an edit model paints each panel straight from the reference; any other paints it in its own look and the image editor makes it the character.',
    modes: ALL_MODES,
    automatic: 'Qwen Image Edit paints each panel from the reference (Flux 2 Klein when it isn’t installed).',
    omit: ['aspect'],
    painted: (model, editor) => `${model} paints each panel in its own look — its checkpoint, LoRAs and settings below — then ${editor} makes the person exactly the character from their reference.`
  },
  portraits: {
    label: 'Character portraits',
    help: 'A new character’s first picture from words — new characters, story characters and the agents’ portrait tool.',
    modes: PAINT_MODES,
    automatic: 'The best installed model for the look asked for.',
    omit: ['aspect']
  },
  locations: {
    label: 'Location sheets',
    help: 'Views of a story’s places from their location cards, used as references for stills and clips.',
    modes: PAINT_MODES,
    automatic: 'The story’s own stills model when it has one, else the best installed model; the other views are made with the edit model.',
    omit: ['aspect']
  },
  covers: {
    label: 'Story covers',
    help: 'Paint from story and the covers of new scenarios. The cover studio starts from it.',
    modes: PAINT_MODES,
    automatic: 'The best installed model — an edit model when characters are on it.',
    omit: ['aspect']
  },
  artwork: {
    label: 'Song artwork',
    help: 'The square picture of a song, painted with it or later from its menu.',
    modes: PAINT_MODES,
    automatic: 'The best installed model that paints from words.',
    omit: ['aspect']
  },
  avatar: {
    label: 'Profile avatar',
    help: 'Your picture, painted from how you describe yourself.',
    modes: PAINT_MODES,
    automatic: 'The best installed model that paints from words.',
    omit: ['aspect']
  },
  chat: {
    label: 'Chats & agents',
    help: 'Pictures a chat or agent makes when it doesn’t pick a model itself.',
    modes: PAINT_MODES,
    automatic: 'The best installed model — an edit model when characters are in it.',
    omit: ['aspect']
  },
  director: {
    label: 'Director',
    help: 'The video Studio Director’s keyframes (the first frame of each shot) and its reference sheets for places, props and the look. Any image model: one that takes reference pictures paints each keyframe straight from the character sheets and the location; any other paints it in its own look and the image editor puts the characters in. A production can still pick its own.',
    modes: ALL_MODES,
    automatic: 'The image editor paints each keyframe from the character sheets and the location; places, props and the look are painted by the best installed model for the production’s look.',
    omit: ['aspect'],
    painted: (model, editor) => `${model} paints each keyframe and reference sheet in its own look — its checkpoint, LoRAs and settings below — then ${editor} puts the characters in from their sheets.`
  },
  edits: {
    label: 'Image edits',
    help: 'The default image editor: changing a picture, repaints that keep characters on-model and the agents’ edit tool.',
    modes: EDIT_MODES,
    automatic: 'Qwen Image Edit (Flux 2 Klein when it isn’t installed).',
    omit: ['aspect']
  }
}

/** Settings without the nulls that mark cleared ones. */
function clean(choice: ImageChoice | undefined): ImageChoice {
  const params = Object.fromEntries(Object.entries(choice?.params ?? {}).filter(([, v]) => v !== null && v !== undefined))
  return {
    recipeId: choice?.recipeId || undefined,
    params: Object.keys(params).length ? params : undefined,
    ...(choice?.styleId ? { styleId: choice.styleId } : {}),
    ...(choice?.trigger ? { trigger: choice.trigger } : {})
  }
}

/** The model + settings chosen for a kind of picture (Automatic when nothing is). */
export function imageChoice(use: ImageUse): ImageChoice {
  return clean(useSettings.getState().settings?.imageGen?.[use])
}

export function useImageChoice(use: ImageUse): ImageChoice {
  const raw = useSettings((s) => s.settings?.imageGen?.[use])
  return useMemo(() => clean(raw), [raw])
}

/** Save a kind of picture's model + settings (settings merge deeply, so a setting that was cleared is written as null). */
export function saveImageChoice(use: ImageUse, next: ImageChoice): void {
  const cur = imageChoice(use)
  const params: Record<string, unknown> = { ...next.params }
  for (const k of Object.keys(cur.params ?? {})) if (!(k in params)) params[k] = null
  // A style's name and words go with the settings it set: tuning them keeps both, another model drops them ('').
  const keep = (k: 'styleId' | 'trigger'): string => (k in next ? (next[k] ?? '') : (next.recipeId ?? '') === (cur.recipeId ?? '') ? (cur[k] ?? '') : '')
  void useSettings.getState().update({ imageGen: { [use]: { recipeId: next.recipeId ?? '', params, styleId: keep('styleId'), trigger: keep('trigger') } } } as never)
}

/** The recipe a kind of picture runs on when it's chosen and can run (else undefined = the caller's Automatic). */
export function chosenRecipe(use: ImageUse, recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo | undefined {
  const id = imageChoice(use).recipeId
  const r = id ? recipes.find((x) => x.id === id) : undefined
  return r
}
