// App tools: images — finding the models people name or describe. find_models searches what's installed (image
// models, checkpoint files, LoRAs — by name, Civitai name, tags, trigger words and base model, or by a look: anime,
// photo-real…); search_civitai looks for checkpoints and LoRAs on Civitai and says which of Stitch's image models
// runs each and whether it's installed; download_model fetches one into the model library — only once the user has
// said yes. `imageSettingsFrom` turns "this model with that LoRA" into the settings a feature saves (the Director's
// production, Settings → Images).
import { Download, Globe, PackageSearch } from 'lucide-react'
import type { CivitaiModel, CivitaiQuery, DownloadState, LocalModel, LoraRef, RecipeInfo } from '@shared/types'
import { ANIME_CHECKPOINT, imageIntent, PHOTO_CHECKPOINT, STYLE_RANK, type ImageStyle } from '@shared/flows'
import { folderForCivitai, folderLabel, isAdultModel, safeTriggers } from '@shared/civitai'
import { invoke } from '@/lib/api'
import { baseOfFile, takesImages } from '@/lib/characters'
import { useGen } from '@/stores/gen'
import { fail, failed, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { recipesNow } from './media-util'

/** Lower-case words of a query (no punctuation, no filler). */
const FILLER = new Set(['a', 'an', 'the', 'with', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'lora', 'loras', 'model', 'models', 'checkpoint', 'style', 'that', 'makes', 'look', 'like', 'use', 'want', 'i', 'me', 'my', 'him', 'her', 'them', 'it', 'please'])
function words(q: string): string[] {
  return [...new Set(q.toLowerCase().replace(/[^a-z0-9.+ ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !FILLER.has(w)))]
}

/** How well a text matches the words (0…1): whole words count fully, parts of a word half. */
function score(ws: string[], text: string): number {
  if (!ws.length) return 0
  const t = text.toLowerCase().replace(/[_\-./\\]+/g, ' ')
  const tokens = t.split(/\s+/)
  let s = 0
  for (const w of ws) {
    if (tokens.includes(w) || t.includes(` ${w} `)) s += 1
    // Part of a word ("simpson" in "simpsons", "anima" in "animagine"); a near-miss only for longer words.
    else if (t.includes(w) || (w.length >= 6 && tokens.some((x) => x.startsWith(w.slice(0, -1))))) s += 0.6
  }
  return s / ws.length
}

/** A LoRA's trigger words, short (some list whole example prompts as "trigger words"). */
/**
 * This PC's model files and, after them, the ones only linked PCs have (`models:linked`: a job that picks one runs on that
 * PC with its own copy — nothing is copied).
 */
async function modelsHere(refresh = false): Promise<LocalModel[]> {
  const [local, linked] = await Promise.all([invoke('models:local', refresh).catch(() => [] as LocalModel[]), invoke('models:linked', false).catch(() => [] as LocalModel[])])
  return [...local, ...linked]
}

const triggerWords = (list: string[]): string[] => list.slice(0, 5).map((t) => (t.length > 60 ? `${t.slice(0, 57).trim()}…` : t))

const fileLabel = (name: string): string => name.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|pt|gguf|bin)$/i, '')

/** The image models a base model (Civitai's "Illustrious", "Flux.2 Klein"…) runs on. */
function recipesFor(base: string | undefined, recipes: RecipeInfo[]): RecipeInfo[] {
  if (!base) return []
  return recipes.filter((r) => {
    if (r.kind !== 'image' || !r.baseModelMatch) return false
    try {
      return new RegExp(r.baseModelMatch, 'i').test(base)
    } catch {
      return false
    }
  })
}

/** The image model's own model-file picker (Checkpoint / Model), when it has one. */
const modelFolder = (r: RecipeInfo): string | undefined => r.params.find((p) => p.key === 'model' && p.type === 'model')?.folder

const LORA_TYPES = ['LORA', 'LoCon', 'DoRA']

/** A local file as a result line: what it is, what runs it, and how to use it. */
function fileLine(m: LocalModel, recipes: RecipeInfo[]): Record<string, unknown> {
  const base = baseOfFile(m.name, m.meta)
  const lora = m.folder === 'loras'
  const runs = lora ? recipesFor(base, recipes) : recipes.filter((r) => modelFolder(r) === m.folder && (!base || recipesFor(base, [r]).length > 0))
  return {
    file: m.name,
    ...(m.meta?.name && m.meta.name !== fileLabel(m.name) ? { name: m.meta.name + (m.meta.versionName ? ` · ${m.meta.versionName}` : '') } : {}),
    ...(base ? { base_model: base } : {}),
    runs_on: runs.map((r) => r.id),
    ...(lora && m.meta?.trainedWords?.length ? { trigger_words: triggerWords(m.meta.trainedWords) } : {}),
    ...(m.meta?.nsfw ? { nsfw: true } : {}),
    ...(m.remote ? { on_pc: m.on?.map((o) => (o.online ? o.name : `${o.name} (offline)`)).join(', '), note: 'on a linked PC, not this one — a job that picks it runs there with its copy' } : {}),
    use: lora ? { loras: [{ name: m.name, strength: 1 }] } : { image_model: runs[0]?.id, settings: { model: m.name } }
  }
}

/**
 * "This model with that LoRA" as image settings: the LoRAs found among the installed ones (file or Civitai name),
 * the checkpoint for the model's own picker, and any other setting passed through. `recipeId` = the model they're
 * for: one the user named (`named`) stays, with a note for LoRAs made for another family; one that's merely in use
 * gives way to the model the LoRAs / checkpoint were made for. `triggers` = the LoRAs' trigger words (they belong in
 * the prompt / the look).
 */
export async function imageSettingsFrom(
  v: unknown,
  recipeId?: string,
  named = false
): Promise<{ recipeId?: string; params: Record<string, unknown>; triggers: string[]; unknown: string[]; notes: string[] }> {
  const given = v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {}
  const recipes = (await recipesNow()).filter((r) => r.kind === 'image')
  const local = await modelsHere()
  const unknown: string[] = []
  const triggers: string[] = []
  const notes: string[] = []
  const params: Record<string, unknown> = {}
  const find = (folder: string | undefined, want: string): LocalModel | undefined => {
    const pool = local.filter((m) => (folder ? m.folder === folder : true))
    const w = want.toLowerCase().trim()
    const exact = pool.find((m) => m.name.toLowerCase() === w || fileLabel(m.name).toLowerCase() === fileLabel(w).toLowerCase())
    if (exact) return exact
    const ws = words(want)
    const ranked = pool.map((m) => ({ m, s: score(ws, `${fileLabel(m.name)} ${m.meta?.name ?? ''} ${m.meta?.versionName ?? ''}`) })).sort((a, b) => b.s - a.s)
    return ranked[0] && ranked[0].s >= 0.6 ? ranked[0].m : undefined
  }
  // LoRAs: names or { name, strength }.
  const rawLoras = Array.isArray(given.loras) ? given.loras : given.loras ? [given.loras] : []
  const loras: (LoraRef & { base?: string })[] = []
  for (const x of rawLoras) {
    const name = x && typeof x === 'object' ? str((x as Record<string, unknown>).name) : str(x)
    const strength = x && typeof x === 'object' ? num((x as Record<string, unknown>).strength, -4, 4, 1) : 1
    if (!name) continue
    const m = find('loras', name)
    if (!m) {
      unknown.push(name)
      continue
    }
    loras.push({ name: m.name, strength, base: baseOfFile(m.name, m.meta) })
    // The first trigger (or two) — some LoRAs list whole example prompts; those stay out of the look.
    for (const t of (m.meta?.trainedWords ?? []).slice(0, 2)) if (t && t.length <= 60 && !triggers.includes(t)) triggers.push(t)
  }
  delete given.loras
  let recipe = recipeId ? recipes.find((r) => r.id === recipeId) : undefined
  const misfits = recipe ? loras.filter((l) => l.base && !recipesFor(l.base, [recipe!]).length) : []
  if (recipe && misfits.length) {
    if (named) notes.push(`${misfits.map((l) => fileLabel(l.name)).join(', ')} ${misfits.length > 1 ? 'were' : 'was'} made for ${misfits[0].base} — ${recipe.name} can't use ${misfits.length > 1 ? 'them' : 'it'}.`)
    else {
      notes.push(`Switched from ${recipe.name}: ${fileLabel(misfits[0].name)} was made for ${misfits[0].base}.`)
      recipe = undefined
    }
  }
  // The model the LoRAs were made for, when none is named (installed ones first, by how well it suits nothing in particular).
  if (!recipe && loras[0]?.base) {
    const fits = recipesFor(loras[0].base, recipes).filter((r) => !takesImages(r) || r.mode === 'reference')
    recipe = fits.sort((a, b) => Number(b.available) - Number(a.available) || (STYLE_RANK.none[a.id] ?? 9) - (STYLE_RANK.none[b.id] ?? 9))[0]
  }
  if (loras.length) params.loras = loras.map(({ name, strength }) => ({ name, strength }))
  // The checkpoint / model file for the model's own picker.
  const wantModel = str(given.model)
  if (wantModel) {
    const folder = recipe ? modelFolder(recipe) : undefined
    const m = find(folder, wantModel) ?? (folder ? undefined : find('checkpoints', wantModel) ?? find('diffusion_models', wantModel))
    if (m) {
      params.model = m.name
      if (!recipe) recipe = recipes.find((r) => modelFolder(r) === m.folder && (!m.meta?.baseModel || recipesFor(m.meta.baseModel, [r]).length > 0))
    } else unknown.push(wantModel)
    delete given.model
  }
  for (const [k, val] of Object.entries(given)) if (val !== undefined) params[k] = val
  if (loras.length && !recipe) notes.push(`No image model runs ${fileLabel(loras[0].name)} (made for ${loras[0].base ?? 'an unknown base'}).`)
  return { recipeId: recipe?.id, params, triggers, unknown, notes }
}

const findModels: AppTool = {
  spec: {
    name: 'find_models',
    group: 'images',
    description:
      'Find the image models, checkpoint files and LoRAs the user means among what’s installed (on this PC, or on a linked PC whose GPUs it uses — those say `on_pc`: picking one runs the job there, nothing is copied) — by name or words ("anima", "that watercolor lora", "homer simpson"), by a look ("anime", "photo-real", "oil painting", "3D render", "lettering"), or the LoRAs / checkpoints that fit one image model. Each result says which of Stitch’s image models runs it (`runs_on`), its base model, a LoRA’s trigger words, and how to use it (`use`). Nothing installed fits → search_civitai.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Names or words to look for.' },
        style: { type: 'string', description: 'A look in words — ranks the image models (and checkpoints) that suit it.' },
        kind: { type: 'string', enum: ['models', 'loras', 'all'], description: 'What to look for (default all).' },
        for_model: { type: 'string', description: 'An image model id or name: only the LoRAs / checkpoints that fit it.' }
      }
    }
  },
  ui: { running: 'Looking for models', done: 'Looked for models', icon: PackageSearch, detail: 'query' },
  run: async (args) => {
    try {
      const recipes = (await recipesNow()).filter((r) => r.kind === 'image')
      const local = await modelsHere()
      const q = str(args.query)
      const ws = words(q)
      const kind = str(args.kind) || 'all'
      const forRef = str(args.for_model).toLowerCase()
      const target = forRef ? recipes.find((r) => r.id.toLowerCase() === forRef || r.name.toLowerCase().includes(forRef)) : undefined
      if (forRef && !target) return fail(`No image model called “${args.for_model}” — list_image_models has them.`)
      const intent = imageIntent(str(args.style) || q)
      const style: ImageStyle | undefined = intent.style
      const out: Record<string, unknown> = {}

      if (kind !== 'loras') {
        // Image models: by name, or ranked for the look.
        const named = ws.length ? recipes.map((r) => ({ r, s: score(ws, `${r.id} ${r.name} ${r.description ?? ''}`) })).filter((x) => x.s >= 0.5) : []
        const ranked = style ? [...recipes].filter((r) => r.mode !== 'image-edit').sort((a, b) => (STYLE_RANK[style][a.id] ?? 15) - (STYLE_RANK[style][b.id] ?? 15) || Number(b.available) - Number(a.available)) : []
        const pick = [...named.sort((a, b) => b.s - a.s).map((x) => x.r), ...ranked].filter((r, i, a) => a.indexOf(r) === i).slice(0, 5)
        if (pick.length)
          out.image_models = pick.map((r) => ({
            id: r.id,
            name: r.name,
            installed: !!r.available,
            makes: r.mode === 'text' ? 'from text' : takesImages(r) ? 'from text or references' : r.mode,
            ...(style && STYLE_RANK[style][r.id] !== undefined ? { suits: STYLE_RANK[style][r.id] <= 1 ? `${style} — a good fit` : STYLE_RANK[style][r.id] <= 6 ? `${style} — fine` : `${style} — not its strength` } : {}),
            ...(r.available ? {} : { missing: 'not installed — install_models can fetch it (asks first)' })
          }))
        // Checkpoint / model files: by name, fitting a model, or suiting the look (SDXL anime / photoreal checkpoints).
        const folders = new Set(recipes.map(modelFolder).filter((f): f is string => !!f))
        const files = local.filter((m) => folders.has(m.folder) && !/vae|clip|text_encoder|t5|umt5|qwen_2\.5|h3|ref2va|ace|audio|yue/i.test(m.name))
        const fits = (m: LocalModel): boolean => !target || (modelFolder(target) === m.folder && (!m.meta?.baseModel || recipesFor(m.meta.baseModel, [target]).length > 0))
        const byName = ws.length ? files.filter(fits).map((m) => ({ m, s: score(ws, `${fileLabel(m.name)} ${m.meta?.name ?? ''} ${(m.meta?.tags ?? []).join(' ')} ${m.meta?.baseModel ?? ''}`) })).filter((x) => x.s >= 0.5) : []
        const byStyle =
          !ws.length && (style === 'anime' || style === 'photo')
            ? files.filter(fits).filter((m) => (style === 'anime' ? ANIME_CHECKPOINT : PHOTO_CHECKPOINT).test(`${m.meta?.baseModel ?? ''} ${m.name}`))
            : !ws.length && target
              ? files.filter(fits)
              : []
        const cks = [...byName.sort((a, b) => b.s - a.s).map((x) => x.m), ...byStyle].filter((m, i, a) => a.indexOf(m) === i).slice(0, 8)
        if (cks.length) out.checkpoints = cks.map((m) => fileLine(m, recipes))
      }

      if (kind !== 'models') {
        const loras = local.filter((m) => m.folder === 'loras')
        const fit = (m: LocalModel): boolean => !target || recipesFor(baseOfFile(m.name, m.meta), [target]).length > 0 || !baseOfFile(m.name, m.meta)
        const hay = (m: LocalModel): string => `${fileLabel(m.name)} ${m.meta?.name ?? ''} ${m.meta?.versionName ?? ''} ${(m.meta?.tags ?? []).join(' ')} ${(m.meta?.trainedWords ?? []).join(' ')}`
        const found = ws.length
          ? loras
              .filter(fit)
              .map((m) => ({ m, s: score(ws, hay(m)) }))
              .filter((x) => x.s >= 0.5)
              .sort((a, b) => b.s - a.s)
              .map((x) => x.m)
          : target
            ? loras.filter(fit)
            : []
        if (found.length) out.loras = found.slice(0, 10).map((m) => fileLine(m, recipes))
      }

      const nothing = !out.image_models && !out.checkpoints && !out.loras
      return ok({
        ...out,
        ...(style ? { look: style } : {}),
        ...(nothing ? { found: 'nothing installed matches', next: `search_civitai { query: "${q || str(args.style)}" } finds it on Civitai (download_model fetches it after the user says yes).` } : {}),
        how: 'Use them: generate_image recipe + settings { model, loras }; the Director: production image_model + image_settings { model, loras }; a default: update_settings imageGen.<kind> = { recipeId, params: { model, loras } }. A LoRA needs its trigger words in the prompt.'
      })
    } catch (err) {
      return failed(err)
    }
  }
}

/** Civitai's base models that one of Stitch's image models runs (all of them when none is named). */
async function basesFor(target: RecipeInfo | undefined, recipes: RecipeInfo[]): Promise<string[]> {
  const all = await invoke('civitai:baseModels').catch(() => [] as string[])
  const fits = (b: string): boolean => (target ? recipesFor(b, [target]).length > 0 : recipesFor(b, recipes).length > 0)
  return all.filter(fits)
}

const SORTS: Record<string, string> = { popular: 'Most Downloaded', rated: 'Highest Rated', newest: 'Newest' }

const searchCivitai: AppTool = {
  spec: {
    name: 'search_civitai',
    group: 'images',
    description:
      'Look for checkpoints and LoRAs on Civitai (a character, a style, a concept: "homer simpson", "watercolor", "realistic skin"). Only results that one of Stitch’s image models can run, unless base_model says otherwise. Each says which image model runs it (`runs_on`), its base model, trigger words, file size and whether it’s installed already. Tell the user what you found and ask before download_model.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        type: { type: 'string', enum: ['lora', 'checkpoint', 'any'], description: 'Default any.' },
        for_model: { type: 'string', description: 'An image model id or name: only what runs on it (e.g. "anima-t2i", "sdxl-checkpoint", "krea2-t2i").' },
        base_model: { type: 'string', description: 'A Civitai base model instead (exact names: "Illustrious", "Krea 2", "Flux.2 Klein 4B", "Qwen 2.1", "Anima"…).' },
        tag: { type: 'string', description: 'A Civitai tag ("manga", "painting", "cinematic", "monochrome", "watercolor") — finds style LoRAs a word search misses; query may then be empty.' },
        sort: { type: 'string', enum: ['popular', 'rated', 'newest'], description: 'Default popular.' },
        include_nsfw: { type: 'boolean', description: 'Only when the user asks for adult content.' },
        limit: { type: 'number', description: '1–10 (default 6).' }
      },
      required: []
    }
  },
  ui: { running: 'Searching Civitai', done: 'Searched Civitai', icon: Globe, detail: 'query' },
  run: async (args) => {
    try {
      const recipes = (await recipesNow()).filter((r) => r.kind === 'image')
      const forRef = str(args.for_model).toLowerCase()
      const target = forRef ? recipes.find((r) => r.id.toLowerCase() === forRef || r.name.toLowerCase().includes(forRef)) : undefined
      if (forRef && !target) return fail(`No image model called “${args.for_model}” — list_image_models has them.`)
      const type = str(args.type) || 'any'
      const baseArg = str(args.base_model)
      const bases = baseArg ? [baseArg] : await basesFor(target, recipes)
      if (!str(args.query) && !str(args.tag)) return fail('What to look for: query and / or tag.')
      const q: CivitaiQuery = {
        query: str(args.query) || undefined,
        ...(str(args.tag) ? { tag: str(args.tag).toLowerCase() } : {}),
        types: type === 'lora' ? LORA_TYPES : type === 'checkpoint' ? ['Checkpoint'] : [...LORA_TYPES, 'Checkpoint'],
        ...(bases.length ? { baseModels: bases } : {}),
        sort: SORTS[str(args.sort)] ?? SORTS.popular,
        period: 'AllTime',
        nsfw: args.include_nsfw === true,
        limit: 20
      }
      const res = await invoke('civitai:search', q)
      const local = await modelsHere()
      const limit = num(args.limit, 1, 10, 6)
      const adult = args.include_nsfw === true
      // Civitai's own nsfw=false still returns adult-capable models ("… SFW+NSFW" with explicit triggers).
      const items = res.items
        .filter((m) => adult || !isAdultModel(m))
        .map((m) => civitaiLine(m, target ? [target] : recipes, local, adult))
        .filter((x) => baseArg || (x.runs_on as string[]).length > 0)
        .slice(0, limit)
      const status = await invoke('civitai:status').catch(() => ({ hasKey: false }))
      return ok({
        results: items,
        ...(items.length ? {} : { found: 'nothing on Civitai that Stitch’s image models run — try other words, or a base_model' }),
        ...(status.hasKey ? {} : { note: 'No Civitai API key is set: some downloads need one (Models → Civitai).' }),
        next: 'Ask the user which one (name, base model, size) before download_model { model_id, version_id, confirm: true }.'
      })
    } catch (err) {
      return failed(err)
    }
  }
}

/** The model's newest version one of these image models runs (a model can have an Illustrious and a Krea 2 version). */
function fittingVersion(m: CivitaiModel, recipes: RecipeInfo[]): CivitaiModel['versions'][number] | undefined {
  return m.versions.find((v) => (v.availability ?? 'Public') === 'Public' && recipesFor(v.baseModel, recipes).length > 0) ?? m.versions.find((v) => recipesFor(v.baseModel, recipes).length > 0)
}

function civitaiLine(m: CivitaiModel, recipes: RecipeInfo[], local: LocalModel[], adult = false): Record<string, unknown> {
  const v = fittingVersion(m, recipes) ?? m.versions[0]
  const file = v?.files.find((f) => f.primary) ?? v?.files.find((f) => f.type === 'Model') ?? v?.files[0]
  const runs = recipesFor(v?.baseModel, recipes).filter((r) => (m.type === 'Checkpoint' ? !!modelFolder(r) : true))
  const mine = local.filter((l) => l.meta?.modelId === m.id)
  const words = v?.trainedWords ? (adult ? v.trainedWords : safeTriggers(v.trainedWords)) : []
  const others = m.versions.filter((x) => x !== v && recipesFor(x.baseModel, recipes).length > 0).slice(0, 3)
  return {
    model_id: m.id,
    name: m.name,
    type: m.type,
    ...(m.creator ? { by: m.creator } : {}),
    version_id: v?.id,
    version: v?.name,
    base_model: v?.baseModel,
    runs_on: runs.map((r) => r.id),
    ...(words.length ? { trigger_words: triggerWords(words) } : {}),
    ...(file ? { size_mb: Math.round(file.sizeKB / 1024) } : {}),
    ...(others.length ? { other_versions: others.map((x) => ({ version_id: x.id, version: x.name, base_model: x.baseModel })) } : {}),
    ...(m.allowCommercialUse && !m.allowCommercialUse.includes('Image') ? { license: 'images made with it may not be sold' } : {}),
    downloads: m.stats?.downloadCount,
    likes: m.stats?.thumbsUpCount,
    ...(m.nsfw ? { nsfw: true } : {}),
    installed: mine.some((l) => l.meta?.versionId === v?.id) ? 'yes' : mine.length ? 'another version' : 'no',
    ...(mine.length ? { file: mine[0].name } : {}),
    ...(mine.length && mine.every((l) => l.remote) ? { on_pc: mine[0].on?.map((o) => o.name).join(', '), note: 'it’s on a linked PC — use it from there (a job that picks it runs there), no download needed' } : {}),
    page: `https://civitai.com/models/${m.id}`
  }
}

const progressOf = (d: DownloadState): number => (d.total ? Math.round((d.received / d.total) * 100) : 0)

const downloadModel: AppTool = {
  spec: {
    name: 'download_model',
    group: 'images',
    description:
      'Download a checkpoint or LoRA from Civitai into the model library (search_civitai gives model_id / version_id). It always asks first: the first call says what will be downloaded (name, size, where) — ask the user, and only after they say yes call again with confirm: true. A small file is waited for; then find_models finds it. action status = downloads in progress, cancel = stop one.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'cancel'], description: 'Default start.' },
        model_id: { type: 'number' },
        version_id: { type: 'number', description: 'The version search_civitai gave. Without it: the newest version for_model runs.' },
        for_model: { type: 'string', description: 'The image model it’s for (e.g. "krea2-t2i") — picks the version made for it when version_id isn’t given.' },
        download_id: { type: 'string', description: 'cancel / status: one download.' },
        confirm: { type: 'boolean', description: 'Only after the user said yes to this download.' }
      }
    }
  },
  ui: { running: 'Downloading a model', done: 'Download', icon: Download },
  run: async (args, ctx) => {
    try {
      const action = str(args.action) || 'start'
      if (action === 'status') {
        const all = await invoke('civitai:downloads')
        const id = str(args.download_id)
        const rows = (id ? all.filter((d) => d.id === id) : all.filter((d) => d.status === 'queued' || d.status === 'downloading' || Date.now() - d.startedAt < 30 * 60_000)).slice(0, 10)
        return ok({ downloads: rows.map((d) => ({ id: d.id, name: d.name, status: d.status, progress: `${progressOf(d)}%`, folder: folderLabel(d.folder), ...(d.error ? { error: d.error } : {}) })) })
      }
      if (action === 'cancel') {
        const id = str(args.download_id)
        if (!id) return fail('Which download? download_id from status.')
        await invoke('civitai:cancelDownload', id)
        return ok({ canceled: id })
      }
      const modelId = typeof args.model_id === 'number' ? args.model_id : Number(args.model_id)
      if (!Number.isFinite(modelId)) return fail('model_id from search_civitai.')
      const m = await invoke('civitai:model', modelId)
      let v = args.version_id ? m.versions.find((x) => x.id === Number(args.version_id)) : undefined
      if (args.version_id && !v) return fail(`${m.name} has no version ${args.version_id}.`)
      if (!v) {
        // Versions are newest first and can be for different model families: never just take the first.
        const images = (await recipesNow()).filter((r) => r.kind === 'image')
        const forRef = str(args.for_model).toLowerCase()
        const target = forRef ? images.find((r) => r.id.toLowerCase() === forRef || r.name.toLowerCase().includes(forRef)) : undefined
        if (forRef && !target) return fail(`No image model called “${args.for_model}” — list_image_models has them.`)
        const bases = [...new Set(m.versions.map((x) => x.baseModel))]
        v = fittingVersion(m, target ? [target] : images)
        if (!target && bases.length > 1)
          return ok({
            needs_version: true,
            versions: m.versions.slice(0, 8).map((x) => ({ version_id: x.id, version: x.name, base_model: x.baseModel, runs_on: recipesFor(x.baseModel, images).map((r) => r.id) })),
            ask: `${m.name} has versions for ${bases.join(', ')} — call again with the version_id (or for_model) for the model it’s meant for.`
          })
        if (!v) return fail(`${m.name} has no version ${target ? `${target.name} runs` : 'one of Stitch’s image models runs'} (it’s for ${bases.join(', ')}).`)
      }
      const file = v.files.find((f) => f.primary) ?? v.files.find((f) => f.type === 'Model') ?? v.files[0]
      if (!file) return fail(`${m.name} · ${v.name} has no file to download.`)
      const folder = folderForCivitai(m.type, v.baseModel, file.type)
      const sizeMb = Math.round(file.sizeKB / 1024)
      const what = `${m.name} · ${v.name} (${m.type}, ${v.baseModel}) — ${sizeMb >= 1024 ? `${(sizeMb / 1024).toFixed(1)} GB` : `${sizeMb} MB`}${folder ? ` into ${folderLabel(folder)}` : ''}`
      // Always the user's yes first — whatever the chat's approval mode.
      if (args.confirm !== true)
        return ok({
          needs_confirmation: true,
          download: what,
          ask: `Ask the user whether to download ${what}${ctx.voice ? ' (out loud)' : ' (ask_user)'}; call again with confirm: true only after they say yes.`
        })
      const st = await invoke('civitai:download', { modelId: m.id, versionId: v.id, fileId: file.id })
      // A LoRA-sized file: wait for it, so it can be used right away.
      let d: DownloadState | undefined = st
      if (sizeMb <= 900 && !ctx.voice) {
        const until = Date.now() + 40_000
        while (Date.now() < until && d && (d.status === 'queued' || d.status === 'downloading')) {
          await new Promise((r) => setTimeout(r, 1500))
          d = (await invoke('civitai:downloads')).find((x) => x.id === st.id) ?? d
        }
      }
      if (d?.status === 'error') return fail(`The download failed: ${d.error ?? 'unknown error'}`)
      if (d?.status === 'done') {
        const local = await invoke('models:local', true).catch(() => [] as LocalModel[])
        const got = local.find((l) => l.path === d!.path) ?? local.find((l) => l.meta?.versionId === v.id)
        // The model lists re-read the folder it landed in.
        const folder = d.folder
        useGen.setState((s) => {
          const models = { ...s.models }
          delete models[folder]
          return { models }
        })
        return ok({ downloaded: what, ...(got ? fileLine(got, (await recipesNow()).filter((r) => r.kind === 'image')) : { folder: folderLabel(d.folder) }) })
      }
      return ok({ downloading: what, download_id: st.id, progress: d ? `${progressOf(d)}%` : '0%', next: 'download_model { action: "status" } shows how far it is; once done, find_models finds it.' })
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [findModels, searchCivitai, downloadModel]

export function guide(): string {
  return '- Models the user names or describes ("Anima with the … LoRA", "an anime style", "realistic, and a LoRA that makes him look like Homer Simpson"): find_models first (installed models, checkpoints, LoRAs; a look → the models that suit it). Not installed → search_civitai; say what you found (name, base model, size) and ask before download_model (then confirm: true). A LoRA only works on the model family it was made for (`runs_on`): pair them — a realistic look with a character LoRA made for SDXL = the SDXL model with a photoreal checkpoint (find_models style photo) plus that LoRA. Use what you found in the feature at hand — a LoRA needs its trigger words in the prompt.'
}
