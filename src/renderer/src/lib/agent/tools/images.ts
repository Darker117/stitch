// App tools: images — make pictures (any image model, with saved characters kept on-model), edit pictures with an
// edit model, and list the image models. Renders run as automations (`lib/flows.ts`): the model goes where it fits
// next to the conversation's own text model.
import { ImageIcon, Images, ScanText, Wand2 } from 'lucide-react'
import type { GenRequest, ID, LoraRef, RecipeInfo } from '@shared/types'
import { normalizeBoxes, proseLayout } from '@shared/layout'
import { autoTextBoxes, BOX_PAINTERS, textSkill } from '@shared/text-layout'
import { invoke } from '@/lib/api'
import { checkLettering, fixLetteringRequest, letteringBoxes } from '@/lib/lettering'
import { characterRefs, pickEditRecipe, pickTextImageRecipe, sceneImageRequest, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import { chosenRecipe, imageChoice, withImageSettings } from '@/lib/image-settings'
import { promptFormat } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { asset, fail, findCharacters, followJobs, list, num, ok, originOf, renderResult, shouldWait, str, toolFlow, WAIT_PARAM } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { ASPECTS, aspectOf, findFile, findRecipe, modelFiles, need, notReady, recipesNow, renderInFlow } from './media-util'

/** The model-file picker of a recipe (Checkpoint / Model), when it has one. */
const modelParam = (r: RecipeInfo | undefined): { folder?: string } | undefined => r?.params.find((p) => p.key === 'model' && p.type === 'model')

const hasParam = (r: RecipeInfo | undefined, key: string): boolean => !!r?.params.some((p) => p.key === key)

/** The `settings` argument: the model's own settings by key (sampler, steps, cfg, hires…), as the panels set them. */
const SETTINGS_PARAM = {
  settings: {
    type: 'object',
    description:
      'More of the model’s settings by key, like the Generate page: sampler, scheduler, steps, cfg, seed, quality, width/height, hires (true), hiresScale, hiresUpscaler, hiresDenoise, hiresSteps, refine… recipe_params lists one model’s keys and ranges. Unset = the settings chosen in Settings → Images.'
  }
}

/** The agent's own settings for the render's model: the keys that model has (never its content), and the ones it doesn't. */
function agentSettings(req: GenRequest, v: unknown, notes: string[]): GenRequest {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return req
  const recipe = useGen.getState().recipes.find((r) => r.id === req.recipeId)
  const given = v as Record<string, unknown>
  const out = withImageSettings(req, req.recipeId, given)
  const unknown = Object.keys(given).filter((k) => !(k in out.params) || (out.params[k] !== given[k] && k !== 'negative'))
  if (unknown.length) notes.push(`${recipe?.name ?? 'This model'} has no setting ${unknown.map((k) => `“${k}”`).join(', ')} here — ignored.`)
  return out
}

/** LoRAs from names or `{ name, strength }`, matched to installed files. */
async function lorasOf(v: unknown): Promise<{ loras: LoraRef[]; unknown: string[] }> {
  const items: { name: string; strength: number }[] = Array.isArray(v)
    ? v.map((x) => (x && typeof x === 'object' ? { name: str((x as Record<string, unknown>).name), strength: num((x as Record<string, unknown>).strength, -4, 4, 1) } : { name: str(x), strength: 1 }))
    : list(v).map((name) => ({ name, strength: 1 }))
  if (!items.length) return { loras: [], unknown: [] }
  const files = await modelFiles('loras')
  const loras: LoraRef[] = []
  const unknown: string[] = []
  for (const it of items.filter((x) => x.name)) {
    const f = findFile(files, it.name)
    if (f) loras.push({ name: f, strength: it.strength })
    else unknown.push(it.name)
  }
  return { loras, unknown }
}

/** How to write prompts for the image model that will actually run them (from the old chat tools). */
function imageGuide(): string {
  const t2i = pickTextImageRecipe()
  const fmt = promptFormat(t2i?.id)
  const lead = `- Image prompts (${t2i?.name ?? 'the image model'} reads ${fmt.label.toLowerCase()}): ${fmt.guide}`
  // With saved characters an edit model renders the picture from their references, and it reads plain English.
  const refs = fmt.format === 'natural' ? '' : '\n  When you pass `characters`, write the prompt in plain English instead — an edit model draws them from their reference images.'
  return `${lead}${refs}\n- Pass saved characters by name in \`characters\` to keep them on-model. edit_image changes an existing picture; refer to its inputs as @image1, @image2… in order (characters you name come after them) — Stitch puts the tags in the editing model's own words. Another model (list_image_models) may read another prompt format.\n- Layout: generate_image boxes [{ x, y, w, h (0–1), kind object | character | text, desc, text, palette }] place things and exact words (posters, signs, infographics) on MOSS-Image / Ideogram 4 (Qwen Image 2.1 / Klein take them in words); edit_image boxes change only those parts of the first picture (Qwen Image Edit), everything else stays. Words a lettering model was asked for are read back after the render and lettered again once where they came out wrong (lettering in the result); read_text reads the words in any picture with where they are.`
}

export function guide(): string {
  return imageGuide()
}

/** Layout boxes as a tool argument (`@shared/layout normalizeBoxes` reads these and a few other shapes). */
const BOXES_PARAM = (what: string): Record<string, unknown> => ({
  boxes: {
    type: 'array',
    description: what,
    items: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Left edge, 0–1 of the picture’s width.' },
        y: { type: 'number', description: 'Top edge, 0–1 of the height.' },
        w: { type: 'number', description: 'Width, 0–1.' },
        h: { type: 'number', description: 'Height, 0–1.' },
        kind: { type: 'string', enum: ['object', 'character', 'text'] },
        desc: { type: 'string', description: 'What goes there (text boxes: how the lettering looks).' },
        text: { type: 'string', description: 'Text boxes: the exact words to render.' },
        palette: { type: 'array', items: { type: 'string' }, description: 'Up to 5 #RRGGBB colours.' }
      }
    }
  }
})

/** The recipe's layout param (models that read where things go; `edit` = an editor's boxed changes). */
const layoutOf = (r: RecipeInfo | undefined, edit = false): boolean => !!r?.params.some((p) => p.type === 'layout' && (p.layout === 'edit') === edit)

const generateImage: AppTool = {
  spec: {
    name: 'generate_image',
    group: 'images',
    core: true,
    generative: true,
    description:
      'Make still images on the user’s GPU. Saved characters named in `characters` stay on-model (their reference pictures are used). Optional: a specific image model, checkpoint file and LoRAs (see list_image_models). `boxes` lay out where things and words go — for models that read layouts (MOSS-Image, Ideogram 4; picked automatically when one is installed and no model is named): posters, infographics, signs, scenes with exact placement.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The picture, written in the format the model reads (see the system prompt).' },
        aspect: { type: 'string', enum: ASPECTS },
        count: { type: 'integer', minimum: 1, maximum: 4, description: 'Variations (default 1).' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Names of saved characters in the picture.' },
        model: { type: 'string', description: 'Image model id or name (default: automatic).' },
        checkpoint: { type: 'string', description: 'Model file for models with a checkpoint / model picker (e.g. an SDXL or Illustrious checkpoint).' },
        loras: { type: 'array', items: { type: 'string' }, description: 'LoRA file names (or {name, strength}).' },
        negative: { type: 'string', description: 'What to keep out (models that take a negative prompt).' },
        seed: { type: 'integer', description: 'Fixed seed to repeat a result (default random).' },
        ...BOXES_PARAM('Where things and text go: each box with what it holds. The prompt still describes the whole picture.'),
        fix_lettering: { type: 'boolean', description: 'When the model letters words (boxes or quoted words): read the result back and have the image editor letter again what came out wrong, once (default true; only when waiting).' },
        ...SETTINGS_PARAM,
        ...WAIT_PARAM
      },
      required: ['prompt']
    }
  },
  ui: { running: 'Making an image', done: 'Made an image', icon: ImageIcon, detail: 'prompt' },
  async run(args, ctx) {
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Write a prompt.')
    await need('characters', 'assets')
    const recipes = await recipesNow()
    const chars = findCharacters(args.characters)
    const count = Math.round(num(args.count, 1, 4, 1))
    const notes: string[] = []
    let chosen: RecipeInfo | undefined
    if (str(args.model).trim()) {
      chosen = findRecipe(recipes, 'image', str(args.model))
      if (!chosen) return fail(`No image model “${str(args.model)}”. Call list_image_models for the ones there are.`)
      if (!chosen.available) return fail(notReady(chosen))
    }
    // No model named: the one chosen for chats (Settings → Images). One that paints from words still keeps the
    // characters: it paints in its look, then the image editor puts them in from their sheets (sceneImageRequest).
    const chat = imageChoice('chat')
    const own = !chosen && !str(args.checkpoint).trim() ? chosenRecipe('chat', recipes) : undefined
    if (own && own.available) chosen = own
    const extra: Record<string, unknown> = {}
    if (str(args.checkpoint).trim()) {
      const recipe = chosen ?? pickTextImageRecipe(recipes)
      const picker = modelParam(recipe)
      if (!picker?.folder) notes.push(`${recipe?.name ?? 'That model'} has no checkpoint choice — ignored the checkpoint.`)
      else {
        const file = findFile(await modelFiles(picker.folder), str(args.checkpoint))
        if (!file) return fail(`No ${picker.folder} file matches “${str(args.checkpoint)}”. list_image_models with include_files lists them.`)
        chosen = recipe
        extra.model = file
      }
    }
    if (args.seed !== undefined && Number.isFinite(Number(args.seed))) extra.seed = Math.round(Number(args.seed))
    // Layout boxes: only models that read them. Nothing named: a model that letters inside its boxes (MOSS-Image,
    // Ideogram 4) when one is installed — the user's own chat model stays when it reads boxes too (Qwen Image 2.1 and
    // Klein take them in words) — else any model that reads them.
    let boxes = normalizeBoxes(args.boxes)
    const named = !!str(args.model).trim()
    if (boxes.length) {
      const current = chosen ?? pickTextImageRecipe(recipes)
      const painter = BOX_PAINTERS.map((id) => recipes.find((r) => r.id === id && r.available)).find(Boolean)
      const reader = painter ?? recipes.find((r) => r.kind === 'image' && r.available && layoutOf(r))
      const ownReads = !!own?.available && chosen === own && layoutOf(own)
      if (!named && painter && !ownReads && textSkill(current?.id) !== 'boxes') chosen = painter
      else if (!layoutOf(current)) {
        if (named || !reader) notes.push(`${current?.name ?? 'This model'} doesn’t read layout boxes — they were left out${reader ? '' : ' (MOSS-Image and Ideogram 4 do; neither is installed)'}.`)
        else chosen = reader
      }
    }
    const painting = chosen ?? pickTextImageRecipe(recipes)
    // Quoted words on a model that letters in boxes get a box each (a title across the top, a caption along the bottom…).
    if (textSkill(painting?.id) === 'boxes' && !layoutOf(painting, true)) boxes = autoTextBoxes(prompt, boxes)
    if (boxes.length && layoutOf(painting)) extra.boxes = boxes
    const { loras, unknown } = await lorasOf(args.loras)
    if (unknown.length) notes.push(`No LoRA file matches ${unknown.map((u) => `“${u}”`).join(', ')}.`)
    const aspect = ASPECTS.includes(str(args.aspect)) ? str(args.aspect) : '1:1'
    const req = sceneImageRequest({
      prompt,
      characters: chars,
      aspect,
      origin: originOf(ctx),
      projectId: ctx.projectId,
      recipeId: chosen?.id,
      extraParams: Object.keys(extra).length ? extra : undefined,
      loras: loras.length ? loras : undefined,
      negative: str(args.negative).trim() || undefined
    })
    if (extra.seed !== undefined && req.params.seed === undefined && hasParam(recipes.find((r) => r.id === req.recipeId), 'seed')) req.params.seed = extra.seed
    // The chats' settings for that model, then the agent's own on top.
    let full = str(args.model).trim() || str(args.checkpoint).trim() ? req : await withChoice(req, chat)
    full = agentSettings(full, args.settings, notes)
    Object.assign(req, full)
    const recipe = recipes.find((r) => r.id === req.recipeId)
    if (recipe && !recipe.available) return fail(notReady(recipe))
    if (loras.length && !recipe?.params.some((p) => p.type === 'loras')) notes.push(`${recipe?.name ?? 'This model'} takes no LoRAs — they were left out.`)
    if (req.then) notes.push(`${recipe?.name ?? 'The model'} paints from words: it paints the picture in its look, then ${recipes.find((r) => r.id === req.then!.request.recipeId)?.name ?? 'the image editor'} puts ${chars.length > 1 ? 'the characters' : chars[0]?.name ?? 'the character'} in from their sheets.`)
    else if (chars.length && chosen && !takesImages(chosen)) notes.push(`${chosen.name} can’t take reference pictures and no image editor is installed — the characters were drawn from their descriptions.`)
    const refs = Array.isArray(req.params.images) && req.params.images.length > 0
    const run = await toolFlow(
      ctx,
      refs
        ? { edit: { recipeId: req.recipeId, count } }
        : { image: { recipeId: req.recipeId, model: extra.model as string | undefined, count }, ...(req.then ? { edit: { recipeId: req.then.request.recipeId, count } } : {}) },
      prompt
    )
    const r = await renderInFlow(run, 'images', () => useGen.getState().submit(run.pin({ ...req, batch: count, label: 'Image' })), ctx, shouldWait(args, ctx))
    const lettering = r.waiting ? [] : await letteringPass(r.assets, letteringBoxes({ boxes: extra.boxes, userPrompt: prompt }), recipe, args.fix_lettering !== false, ctx)
    const fixed = lettering.flatMap((l) => (l.fixed ? [l.fixed] : []))
    return renderResult(
      { ...r, assets: [...r.assets, ...fixed] },
      { model: recipe?.name, ...(chars.length ? { characters: chars.map((c) => c.name) } : {}), ...(lettering.length ? { lettering } : {}), ...(notes.length ? { notes } : {}) }
    )
  }
}

type Lettered = { asset: ID; lettering: string; fixed?: ID; fix_error?: string }

/**
 * Words a lettering model was asked for, read back (the text reader in main) and — once — lettered again by the image
 * editor where they came out wrong. One entry per picture: what was read, and the fixed copy's id when there is one.
 */
async function letteringPass(assets: ID[], boxes: ReturnType<typeof letteringBoxes>, recipe: RecipeInfo | undefined, fix: boolean, ctx: AppToolContext): Promise<Lettered[]> {
  if (!assets.length || textSkill(recipe?.id) === 'none' || !boxes.some((b) => b.kind === 'text' && b.text?.trim())) return []
  const out: Lettered[] = []
  for (const id of assets) {
    try {
      const c = await checkLettering(id, boxes)
      const entry: Lettered = { asset: id, lettering: c.summary }
      const req = fix && c.fix.length ? fixLetteringRequest(id, c.fix, { origin: originOf(ctx) }) : undefined
      if (req) {
        const jobs = await useGen.getState().submit({ ...req, projectId: ctx.projectId })
        const done = await followJobs(jobs, ctx, { wait: true })
        if (done.assets[0]) entry.fixed = done.assets[0]
        else entry.fix_error = done.errors[0] ?? 'the fix made nothing'
      }
      out.push(entry)
    } catch (err) {
      out.push({ asset: id, lettering: `Couldn’t read it back: ${err instanceof Error ? err.message : String(err)}` })
    }
  }
  return out
}

const editImage: AppTool = {
  spec: {
    name: 'edit_image',
    group: 'images',
    core: true,
    generative: true,
    description:
      'Edit pictures from the library with an instruction (change clothes, background, pose, light, style; combine several pictures) while keeping who’s in them. Saved characters in `characters` are added as extra references.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'The picture to edit.' },
        asset_ids: { type: 'array', items: { type: 'string' }, description: 'Several input pictures (@image1, @image2… in this order).' },
        instruction: { type: 'string', description: 'What to change, in plain English. Refer to inputs as @image1, @image2….' },
        aspect: { type: 'string', enum: ASPECTS, description: 'Output shape (default: like the first picture).' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Saved characters to bring in.' },
        model: { type: 'string', description: 'Edit model id or name (default: the app’s image editor — Qwen Image Edit unless Settings → Images says otherwise).' },
        count: { type: 'integer', minimum: 1, maximum: 4 },
        ...BOXES_PARAM('Parts of the first picture to change, each with what it becomes — only those parts change, everything else stays exactly as it is (Qwen Image Edit).'),
        ...SETTINGS_PARAM,
        ...WAIT_PARAM
      },
      required: ['instruction']
    }
  },
  ui: { running: 'Editing an image', done: 'Edited an image', icon: Wand2, detail: 'instruction' },
  async run(args, ctx) {
    const instruction = str(args.instruction).trim()
    if (!instruction) return fail('Say what to change.')
    await need('characters', 'assets')
    const recipes = await recipesNow()
    const ids = [...new Set([...list(args.asset_ids), ...list(args.asset_id)])]
    const inputs = ids.map((id) => asset(id))
    const missing = ids.filter((_, i) => !inputs[i])
    if (missing.length) return fail(`No library item ${missing.join(', ')}. search_library finds pictures.`)
    const notImage = inputs.filter((a) => a && a.kind !== 'image')
    if (notImage.length) return fail(`${notImage.map((a) => a!.id).join(', ')} ${notImage.length === 1 ? 'is' : 'are'} not a picture. For a clip, animate or view frames instead.`)
    const chars = findCharacters(args.characters)
    if (!ids.length && !chars.length) return fail('Give the picture to edit (asset_id).')
    let recipe: RecipeInfo | undefined
    if (str(args.model).trim()) {
      recipe = findRecipe(recipes, 'image', str(args.model))
      if (!recipe) return fail(`No image model “${str(args.model)}”. Call list_image_models.`)
      if (!takesImages(recipe)) return fail(`${recipe.name} doesn’t take pictures to edit. Pick an edit model (list_image_models).`)
      if (!recipe.available) return fail(notReady(recipe))
    } else {
      recipe = pickEditRecipe(recipes) ?? recipes.find((r) => r.id === 'flux-kontext' && r.available)
      if (!recipe) return fail('No image editing model is installed (Qwen Image Edit, Flux 2 Klein or Flux Kontext).')
    }
    const cap = recipe.params.find((p) => p.key === 'images')?.maxItems ?? 4
    const images: ID[] = ids.slice(0, cap)
    const who: string[] = []
    for (const c of chars) {
      const refs = characterRefs(c, 1).filter((id) => !images.includes(id))
      if (!refs.length || images.length >= cap) continue
      images.push(refs[0])
      // A tag: main writes it the editing model's way (Qwen <image3>, Klein "image 3", Kontext left / right).
      who.push(`${c.name} is the person in @image${images.length}`)
    }
    const notes: string[] = []
    if (ids.length > cap) notes.push(`${recipe.name} takes ${cap} pictures — used the first ${cap}.`)
    const first = inputs[0] ?? db.get('assets', images[0])
    const aspect = ASPECTS.includes(str(args.aspect)) ? str(args.aspect) : undefined
    const params: Record<string, unknown> = {
      prompt: who.length ? `${instruction} ${who.join('; ')}. Keep their faces, hair and outfits as in their references.` : instruction,
      images,
      aspect: aspect ?? aspectOf(first?.width, first?.height) ?? '1:1'
    }
    if (hasParam(recipe, 'sizeFrom')) params.sizeFrom = aspect ? 'aspect' : 'reference'
    const boxes = normalizeBoxes(args.boxes)
    if (boxes.length) {
      if (layoutOf(recipe, true)) params.boxes = boxes
      else {
        // An editor that reads no boxes is told where in words.
        params.prompt = proseLayout(String(params.prompt), boxes)
        notes.push(`${recipe.name} reads no boxes — they went to it in words, so the rest may shift a little (Qwen Image Edit changes only the boxed parts).`)
      }
    }
    const count = Math.round(num(args.count, 1, 4, 1))
    // The image edits' settings (Settings → Images), then the agent's own on top.
    const req: GenRequest = agentSettings(withEditSettings({ recipeId: recipe.id, params, label: 'Edit', origin: originOf(ctx), projectId: ctx.projectId, characterIds: chars.length ? chars.map((c) => c.id) : undefined }), args.settings, notes)
    const run = await toolFlow(ctx, { edit: { recipeId: recipe.id, count } }, instruction)
    const r = await renderInFlow(run, 'images', () => useGen.getState().submit(run.pin({ ...req, batch: count })), ctx, shouldWait(args, ctx))
    return renderResult(r, { model: recipe.name, ...(notes.length ? { notes } : {}) })
  }
}

const readText: AppTool = {
  spec: {
    name: 'read_text',
    group: 'images',
    description:
      'Read the words in a picture (the text reader on this PC; its small models download once, ~21 MB, the first time): every line with where it is (x, y, w, h as 0–1 of the picture). With `boxes` (text boxes with their `text`), says which came out right, misspelled, somewhere else or missing — edit_image with those boxes letters them again.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'The picture to read.' },
        ...BOXES_PARAM('Text boxes to check the picture against (their `text` = the words that should be there).')
      },
      required: ['asset_id']
    }
  },
  ui: { running: 'Reading the text in a picture', done: 'Read the text in a picture', icon: ScanText, detail: 'asset_id' },
  async run(args) {
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}. search_library finds pictures.`)
    if (a.kind !== 'image') return fail(`${a.id} is not a picture.`)
    const boxes = normalizeBoxes(args.boxes).filter((b) => b.kind === 'text' && b.text?.trim())
    const round = (v: number): number => Math.round(v * 1000) / 1000
    const lines = (r: { lines: { text: string; x: number; y: number; w: number; h: number }[] }): unknown[] => r.lines.map((l) => ({ text: l.text, x: round(l.x), y: round(l.y), w: round(l.w), h: round(l.h) }))
    if (boxes.length) {
      const r = await invoke('ocr:check', { assetId: a.id }, boxes)
      return ok({ lines: lines(r), checks: r.checks, summary: r.summary })
    }
    const r = await invoke('ocr:read', { assetId: a.id })
    return ok({ lines: lines(r), ...(r.lines.length ? {} : { note: 'No words found.' }) })
  }
}

const listImageModels: AppTool = {
  spec: {
    name: 'list_image_models',
    group: 'images',
    description: 'The image models (text-to-image and edit models): installed or not, which is the default, how each reads prompts. With include_files, also the checkpoint and LoRA files.',
    parameters: {
      type: 'object',
      properties: { include_files: { type: 'boolean', description: 'Also list checkpoint / model files and LoRAs.' } }
    }
  },
  ui: { running: 'Checking image models', done: 'Checked image models', icon: Images },
  async run(args, ctx) {
    const recipes = (await recipesNow()).filter((r) => r.kind === 'image')
    const t2i = pickTextImageRecipe(recipes)
    const edit = pickEditRecipe(recipes)
    const models = recipes
      .filter((r) => !ctx.voice || r.available)
      .map((r) => ({
        id: r.id,
        name: r.name,
        makes: r.mode === 'text' ? 'from text' : takesImages(r) ? (r.mode === 'reference' && !r.params.find((p) => p.key === 'images')?.required ? 'from text or references' : 'edits / references') : r.mode,
        installed: !!r.available,
        ...(r.available ? {} : { missing: r.missing?.slice(0, 3) }),
        prompts: promptFormat(r.id).label,
        ...(modelParam(r)?.folder ? { checkpointFolder: modelParam(r)!.folder } : {}),
        loras: r.params.some((p) => p.type === 'loras') || undefined,
        ...(r.id === t2i?.id ? { default: 'text-to-image' } : r.id === edit?.id ? { default: 'edits and characters' } : {})
      }))
    const out: Record<string, unknown> = { models }
    if (args.include_files === true) {
      const folders = [...new Set(recipes.map((r) => modelParam(r)?.folder).filter((f): f is string => !!f))]
      const files: Record<string, string[]> = {}
      for (const f of folders) files[f] = (await modelFiles(f)).filter((m) => !/stable_audio|yue|ace_?step|audio|h3|ref2va/i.test(m)).slice(0, 60)
      files.loras = (await modelFiles('loras')).slice(0, 80)
      out.files = files
    }
    return ok(out)
  }
}

export const tools: AppTool[] = [generateImage, editImage, readText, listImageModels]
