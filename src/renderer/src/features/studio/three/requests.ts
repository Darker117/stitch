// The 3D studio's renders as queue requests — shared by the Create panel and the app tools: the picture a model is made
// from (any image model, painted as a whole subject on a plain background) and the model itself (TRELLIS.2 / Pixal3D / Idol).
// Describe → picture → model goes as one chain (paint → unload → model), so it finishes with the studio closed.
import type { Asset, GenRequest, ID, RecipeInfo } from '@shared/types'
import { meshModel, objectPrompt, SPLAT_MESH_RECIPE, VIEW_PARAM, VIEW_SLOTS, type MeshModel, type Views } from '@shared/three-d'
import { withImageSettings, type ImageParams } from '@/lib/image-settings'
import { promptFormat } from '@/lib/prompt-format'
import { resolved } from '@/features/generate/spec'

export const ORIGIN_PICTURE = { type: 'three' as const, id: 'studio', sub: 'picture' }
export const ORIGIN_MODEL = { type: 'three' as const, id: 'studio', sub: 'model' }
export const ORIGIN_CLEAN = { type: 'three' as const, id: 'studio', sub: 'clean' }

/** The name of a model made from another: its own name with the step said once ("Helmet (cleaned)"). */
export const madeName = (name: string, step: string): string => `${name.replace(/ \((cleaned|rebuilt|rigged|animated|mesh)\)$/, '')} (${step})`

/** Is this library model a Gaussian splat, as far as can be told without opening it? (An imported .ply says so when it opens.) */
export const isSplatAsset = (asset: Asset): boolean => !!meshModel(asset.recipeId)?.splat || asset.path.toLowerCase().endsWith('.splat')

/** "Make a mesh" for a splat in the library (the `splat-mesh` recipe); its words and picture ride along. */
export function splatMeshRequest(asset: Asset, params: Record<string, unknown>): GenRequest {
  return {
    recipeId: SPLAT_MESH_RECIPE,
    params: { ...params, splat: asset.path, madeFromSplat: asset.id, image: asset.params?.image, prompt: asset.prompt },
    label: madeName(asset.name, 'mesh'),
    origin: ORIGIN_MODEL
  }
}

/** "Rebuild the mesh" for a model in the library (the `mesh-cleanup` recipe); its words and picture ride along. */
export function cleanRequest(asset: Asset, params: Record<string, unknown>): GenRequest {
  return {
    recipeId: 'mesh-cleanup',
    params: { ...params, model: asset.path, cleanedFrom: asset.id, image: asset.params?.image, prompt: asset.prompt },
    label: madeName(asset.name, 'rebuilt'),
    origin: ORIGIN_CLEAN
  }
}

/**
 * A model render on a picture (unset = the picture comes from the step before it in the chain). A multi-view model also
 * takes the other views (`views`: left / back / right; the front is `picture`); the others use the front alone.
 */
export function meshRequest(mesh: MeshModel, recipe: RecipeInfo | undefined, params: Record<string, unknown>, picture: ID | undefined, prompt = '', views: Views = {}): GenRequest {
  const info = meshModel(mesh)!
  const values = resolved(recipe, params)
  const viewKeys = new Set(Object.values(VIEW_PARAM))
  const sides = info.views ? Object.fromEntries(VIEW_SLOTS.filter((s) => s !== 'front' && views[s]).map((s) => [VIEW_PARAM[s], views[s]])) : {}
  return {
    recipeId: info.recipeId,
    params: { ...Object.fromEntries(Object.entries(values).filter(([k]) => !viewKeys.has(k))), ...(picture ? { image: picture } : {}), ...sides },
    label: `${info.name}${prompt ? ` · ${prompt.slice(0, 40)}` : ''}`,
    origin: ORIGIN_MODEL
  }
}

/** The picture to model: `count` of them, or one that goes straight on to `then` (the model render). */
export function pictureRequest(recipe: RecipeInfo, prompt: string, count: number, then: GenRequest | undefined, imageRecipeId: string | undefined, imageParams: ImageParams | undefined): GenRequest {
  const style = ['danbooru', 'pony', 'anima'].includes(promptFormat(recipe.id).format) ? 'tags' : 'natural'
  const base: GenRequest = {
    recipeId: recipe.id,
    params: { prompt: objectPrompt(prompt, style), aspect: '1:1' },
    label: `3D source · ${prompt.slice(0, 40)}`,
    origin: ORIGIN_PICTURE,
    ...(count > 1 ? { batch: count } : {}),
    ...(then ? { then: { request: then, into: 'image' as const, free: true } } : {})
  }
  return withImageSettings(base, imageRecipeId, imageParams)
}
