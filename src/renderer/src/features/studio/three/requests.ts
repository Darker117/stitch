// The 3D studio's renders as queue requests — shared by the Create panel and the app tools: the picture a model is made
// from (any image model, painted as a whole subject on a plain background) and the model itself (TRELLIS.2 / Pixal3D).
// Describe → picture → model goes as one chain (paint → unload → model), so it finishes with the studio closed.
import type { Asset, GenRequest, ID, RecipeInfo } from '@shared/types'
import { meshModel, objectPrompt, type MeshModel } from '@shared/three-d'
import { withImageSettings, type ImageParams } from '@/lib/image-settings'
import { promptFormat } from '@/lib/prompt-format'
import { resolved } from '@/features/generate/spec'

export const ORIGIN_PICTURE = { type: 'three' as const, id: 'studio', sub: 'picture' }
export const ORIGIN_MODEL = { type: 'three' as const, id: 'studio', sub: 'model' }
export const ORIGIN_CLEAN = { type: 'three' as const, id: 'studio', sub: 'clean' }

/** The name of a model made from another: its own name with the step said once ("Helmet (cleaned)"). */
export const madeName = (name: string, step: string): string => `${name.replace(/ \((cleaned|rebuilt|rigged|animated)\)$/, '')} (${step})`

/** "Rebuild the mesh" for a model in the library (the `mesh-cleanup` recipe); its words and picture ride along. */
export function cleanRequest(asset: Asset, params: Record<string, unknown>): GenRequest {
  return {
    recipeId: 'mesh-cleanup',
    params: { ...params, model: asset.path, cleanedFrom: asset.id, image: asset.params?.image, prompt: asset.prompt },
    label: madeName(asset.name, 'rebuilt'),
    origin: ORIGIN_CLEAN
  }
}

/** A model render on a picture (unset = the picture comes from the step before it in the chain). */
export function meshRequest(mesh: MeshModel, recipe: RecipeInfo | undefined, params: Record<string, unknown>, picture: ID | undefined, prompt = ''): GenRequest {
  const info = meshModel(mesh)!
  const values = resolved(recipe, params)
  return {
    recipeId: info.recipeId,
    params: { ...Object.fromEntries(Object.entries(values).filter(([k]) => k !== 'image')), ...(picture ? { image: picture } : {}) },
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
