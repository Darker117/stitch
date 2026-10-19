// App tools: the 3D studio — a textured 3D model from a description (a picture is painted first) or a picture, with
// TRELLIS.2 or Pixal3D and any of their settings; cleaning a rough one up (quick here, or rebuilt in ComfyUI); the
// user's 3D models; opening one in the studio (rigging and animating happen there, and through ui_act).
import { Box, Boxes, Wand2 } from 'lucide-react'
import { MESH_MODELS, meshFit, meshModel, type MeshModel } from '@shared/three-d'
import { fileUrl, invoke } from '@/lib/api'
import { pickTextImageRecipe } from '@/lib/characters'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { cleanRequest, madeName, meshRequest, pictureRequest } from '@/features/studio/three/requests'
import { navigateApp } from '../app-nav'
import { asset, bool, fail, followJobs, list, num, ok, renderResult, shouldWait, str, WAIT_PARAM } from '../helpers'
import type { AppTool } from '../types'
import { need, notReady, recipesNow } from './media-util'

export function guide(): string {
  return `- 3D models (generate_3d_model): TRELLIS.2 for objects, props and characters in a neutral pose; Pixal3D to match a picture or photo closely. Describe ONE subject — it is painted whole, centred, on a plain background first. Detail 1024 is quick and fits 12–16 GB GPUs; 1536+ needs more memory and time. The result is a GLB in the library; rigging, text-to-animation and export happen in the 3D studio (open_3d_model, then ui_snapshot / ui_act on its Rig and Animate tabs). A rough or bumpy model: clean_3d_model — quick (loose bits off, the surface smoothed, textures kept; instant) or rebuild (a new even surface, holes filled, simplified, colours baked back; a ComfyUI job). Clean before rigging.`
}

const generate3d: AppTool = {
  spec: {
    name: 'generate_3d_model',
    group: 'studio',
    generative: true,
    description: 'Make a textured 3D model (GLB with PBR textures) from a description — a picture of it is painted first — or from a picture in the library, with TRELLIS.2 or Pixal3D. Any of the model’s settings can be passed. When the settings are probably too big for the GPU the call asks first: tell the user and call again with try_anyway: true, or lower detail.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to model (one subject). Not needed with image_asset_id.' },
        image_asset_id: { type: 'string', description: 'A picture in the library to model instead of painting one.' },
        model: { type: 'string', enum: MESH_MODELS.map((m) => m.id), description: 'trellis2 (default) or pixal3d.' },
        detail: { type: 'number', enum: [1024, 1280, 1536, 1792, 2048], description: 'Voxel resolution of the shape: more detail, more GPU memory and time (default 1024).' },
        textures: { type: 'boolean', description: 'Bake PBR textures (default true); false = vertex colours.' },
        faces: { type: 'number', description: 'Most triangles after decimation (default 700000; games want 10k–100k; 0 = keep all).' },
        texture_size: { type: 'number', enum: [1024, 2048, 4096, 8192] },
        settings: { type: 'object', description: 'Any other setting of the model by its key (see recipe_params for trellis2-3d / pixal3d-3d).' },
        try_anyway: { type: 'boolean', description: 'Run even when it probably won’t fit the GPU (only after telling the user).' },
        ...WAIT_PARAM
      }
    }
  },
  ui: { running: 'Making a 3D model', done: 'Made a 3D model', icon: Box, detail: 'prompt' },
  async run(args, ctx) {
    const prompt = str(args.prompt).trim()
    const pic = asset(args.image_asset_id)
    if (args.image_asset_id && !pic) return fail(`No library item ${str(args.image_asset_id)}.`)
    if (pic && pic.kind !== 'image') return fail('image_asset_id must be a picture.')
    if (!prompt && !pic) return fail('Describe what to model, or give image_asset_id.')
    const mesh = (MESH_MODELS.some((m) => m.id === str(args.model)) ? str(args.model) : 'trellis2') as MeshModel
    const recipes = await recipesNow()
    const info = meshModel(mesh)!
    const recipe = recipes.find((r) => r.id === info.recipeId)
    if (!recipe?.available) return fail(recipe ? notReady(recipe) : `${info.name} isn’t available in this version.`, { install: 'Models → install, or open the 3D studio’s Create panel' })
    const params: Record<string, unknown> = { ...(args.settings && typeof args.settings === 'object' ? (args.settings as Record<string, unknown>) : {}) }
    params.detail = String(num(args.detail, 1024, 2048, 1024))
    if (args.textures !== undefined) params.textures = bool(args.textures, true)
    if (args.faces !== undefined) params.faces = num(args.faces, 0, 5_000_000, 700_000)
    if (args.texture_size !== undefined) params.textureSize = String(num(args.texture_size, 1024, 8192, 4096))
    // will it fit?
    const gpus = (await invoke('gpu:list').catch(() => [])).map((g) => ({ name: g.name.replace(/^NVIDIA\s+(GeForce\s+)?/i, ''), totalGb: g.memoryMB / 1024 }))
    const fit = meshFit({ ...Object.fromEntries(recipe.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default])), ...params }, gpus, mesh)
    if (fit.verdict === 'unlikely' && !bool(args.try_anyway, false)) return fail(`Probably too big for this PC: ${fit.note} Ask the user, then call again with try_anyway: true — or lower detail.`, { need_gb: fit.needGb, gpu: fit.gpu?.name })
    const submit = useGen.getState().submit
    let jobs
    if (pic) jobs = await submit(meshRequest(mesh, recipe, params, pic.id, prompt))
    else {
      const picRecipe = pickTextImageRecipe(recipes)
      if (!picRecipe) return fail('No image model is installed to paint the picture — give image_asset_id, or install one in Models.')
      jobs = await submit(pictureRequest(picRecipe, prompt, 1, meshRequest(mesh, recipe, params, undefined, prompt), undefined, undefined))
    }
    const r = await followJobs(jobs, ctx, { wait: shouldWait(args, ctx) })
    return renderResult(r, { model: info.name, fit: fit.verdict, ...(fit.verdict !== 'fits' ? { note: fit.note } : {}), open_with: 'open_3d_model' })
  }
}

const clean3d: AppTool = {
  spec: {
    name: 'clean_3d_model',
    group: 'studio',
    generative: true,
    description:
      'Clean up a rough 3D model into a new one (the original stays). mode quick (default, instant, keeps the textures): removes loose pieces smaller than loose_pieces % of the model and smooths the surface with `smooth` passes. mode rebuild (a ComfyUI job for really rough models): fills holes, re-extracts an even surface at `detail` with `smoothing` passes, simplifies to `faces`, and bakes its colours back onto new UVs. Clean before rigging — a rigged model can’t be cleaned.',
    parameters: {
      type: 'object',
      properties: {
        model_id: { type: 'string', description: 'The 3D model (list_3d_models).' },
        mode: { type: 'string', enum: ['quick', 'rebuild'] },
        loose_pieces: { type: 'number', description: 'quick: pieces smaller than this % of the biggest go (0–25, default 2).' },
        smooth: { type: 'number', description: 'quick: smoothing passes (0–10, default 2).' },
        detail: { type: 'number', enum: [256, 384, 512, 768, 1024], description: 'rebuild: grid the surface is rebuilt on (default 512; coarser smooths more).' },
        smoothing: { type: 'number', description: 'rebuild: smoothing passes over the rebuilt surface (0–20, default 4).' },
        faces: { type: 'number', description: 'rebuild: most triangles after simplifying (default 200000; 0 = keep all).' },
        keep_colours: { type: 'boolean', description: 'rebuild: bake the original’s textures onto it (default true).' },
        settings: { type: 'object', description: 'rebuild: any other setting of the mesh-cleanup recipe by its key (recipe_params).' },
        ...WAIT_PARAM
      },
      required: ['model_id']
    }
  },
  generativeCall: (args) => str(args.mode) === 'rebuild',
  ui: { running: 'Cleaning up a 3D model', done: 'Cleaned up a 3D model', icon: Wand2 },
  async run(args, ctx) {
    await need('assets')
    const a = asset(args.model_id)
    if (!a || a.kind !== '3d') return fail(`No 3D model ${str(args.model_id)} — list_3d_models has them.`)
    if (str(args.mode) === 'rebuild') {
      const recipes = await recipesNow()
      const recipe = recipes.find((r) => r.id === 'mesh-cleanup')
      if (!recipe?.available) return fail('Rebuilding needs a ComfyUI that Stitch runs, version 0.41 or newer (its mesh nodes).')
      const params: Record<string, unknown> = { ...(args.settings && typeof args.settings === 'object' ? (args.settings as Record<string, unknown>) : {}) }
      if (args.detail !== undefined) params.detail = String(num(args.detail, 256, 1024, 512))
      if (args.smoothing !== undefined) params.smoothing = num(args.smoothing, 0, 20, 4)
      if (args.faces !== undefined) params.faces = num(args.faces, 0, 5_000_000, 200_000)
      if (args.keep_colours !== undefined) params.keepColours = bool(args.keep_colours, true)
      const jobs = await useGen.getState().submit(cleanRequest(a, params))
      const r = await followJobs(jobs, ctx, { wait: shouldWait(args, ctx) })
      return renderResult(r, { mode: 'rebuild', from: a.name, open_with: 'open_3d_model' })
    }
    // quick: the model loaded here, cleaned in the worker, saved as a new GLB
    const ext = (a.path.split('.').pop() ?? 'glb').toLowerCase()
    const { loadModel, disposeTree } = await import('@/features/studio/three/engine/viewer')
    const { Cleaner, cleanableMeshes } = await import('@/features/studio/three/engine/cleaner')
    const { exportModel } = await import('@/features/studio/three/engine/export')
    const m = await loadModel(fileUrl(a.path), ext)
    let cleaner
    try {
      if (cleanableMeshes(m.root).skinned) return fail('This model is rigged — clean the model it was rigged from, then rig the cleaned one.')
      cleaner = await Cleaner.open(m.root)
      const share = num(args.loose_pieces, 0, 25, 2) / 100
      const smooth = Math.round(num(args.smooth, 0, 10, 2))
      const r = await cleaner.run({ minFaces: cleaner.minFaces(share), smooth })
      if (!cleaner.applied) return ok({ changed: false, note: 'Nothing to clean with these settings (no pieces that small, smoothing off).' })
      cleaner.compact()
      const bytes = await exportModel(m.root, 'glb', m.clips)
      const saved = await invoke('assets:saveBytes', bytes, '3d', 'glb', {
        name: madeName(a.name, 'cleaned'),
        source: 'edited',
        prompt: a.prompt,
        origin: { type: 'three', id: 'studio', sub: 'model' },
        params: { cleanedFrom: a.id, image: a.params?.image, cleanup: { loosePieces: share, smooth } }
      })
      return ok({ mode: 'quick', model_id: saved.id, name: saved.name, removed_pieces: r?.removedPieces ?? 0, removed_triangles: r?.removedFaces ?? 0, smoothing_passes: smooth, open_with: 'open_3d_model' })
    } finally {
      cleaner?.dispose()
      disposeTree(m.root)
    }
  }
}

const list3d: AppTool = {
  spec: {
    name: 'list_3d_models',
    group: 'studio',
    description: 'The user’s 3D models (newest first): id, name, what made them, rigged / animated.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } }
  },
  ui: { running: 'Looking at 3D models', done: 'Looked at 3D models', icon: Boxes },
  async run(args) {
    await need('assets')
    const q = str(args.query).toLowerCase()
    const all = db
      .all('assets')
      .filter((a) => a.kind === '3d' && !a.hidden && (!q || a.name.toLowerCase().includes(q) || (a.prompt ?? '').toLowerCase().includes(q)))
      .sort((a, b) => b.createdAt - a.createdAt)
    const n = num(args.limit, 1, 100, 20)
    return ok({
      count: all.length,
      models: all.slice(0, n).map((a) => ({ id: a.id, name: a.name, made_with: meshModel(a.recipeId)?.name ?? a.params?.format ?? 'imported', rigged: !!a.params?.rig, animations: Number(a.params?.animations) || 0, takes: list(a.params?.takes), created: new Date(a.createdAt).toISOString() }))
    })
  }
}

const open3d: AppTool = {
  spec: {
    name: 'open_3d_model',
    group: 'studio',
    description: 'Open the 3D studio, with a model when given (to look at, clean up, rig, animate or export it there). tab: model, clean, rig, animate or export.',
    parameters: { type: 'object', properties: { model_id: { type: 'string' }, tab: { type: 'string', enum: ['model', 'clean', 'rig', 'animate', 'export'] } } }
  },
  ui: { running: 'Opening the 3D studio', done: 'Opened the 3D studio', icon: Box },
  async run(args) {
    const id = str(args.model_id)
    const a = id ? asset(id) : undefined
    if (id && (!a || a.kind !== '3d')) return fail(`No 3D model ${id} — list_3d_models has them.`)
    const tab = str(args.tab)
    if (['model', 'clean', 'rig', 'animate', 'export'].includes(tab)) {
      const { useThree } = await import('@/features/studio/three/store')
      useThree.getState().setTab(tab as 'model' | 'clean' | 'rig' | 'animate' | 'export')
    }
    navigateApp(a ? `/studio/3d?model=${a.id}` : '/studio/3d')
    return ok({ opened: a ? a.name : '3D studio', tab: tab || undefined })
  }
}

export const tools: AppTool[] = [generate3d, clean3d, list3d, open3d]
