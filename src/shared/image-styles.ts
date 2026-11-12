// Image style presets: one look = the image model it runs on, the exact checkpoint and LoRAs (with where each file
// comes from — Stitch's Hugging Face catalog or a pinned Civitai version), the sampler settings that model wants, the
// words every prompt gets and the image editor's style line. Four are built in (Anime, Manga, Cinematic, Painterly
// fantasy); people and agents can save their own (`imageStyles` collection). Main checks what's installed and
// downloads what's missing (`services/models/styles.ts`); the renderer applies a style to a story's stills, to
// Settings → Images or to Generate (`lib/image-styles.ts`). Also the exact Civitai base models each image recipe runs
// (`RECIPE_BASES`): Civitai's "Flux.1 Krea", "Pony V7", "Qwen" (Qwen-Image 1.x) or "Flux.2 Klein 9B" are other
// architectures whose LoRAs never load on Stitch's Krea 2, SDXL, Qwen 2.1 or Klein 4B.
import type { ImageStyle } from './flows'
import type { LocalModel, LoraRef } from './types'

// ─── Model families ──────────────────────────────────────────────────────────

/**
 * Regex sources (case-insensitive) for the Civitai base models each built-in recipe runs: model and LoRA pickers,
 * search_civitai, the flows planner and story stills all read these through `RecipeInfo.baseModelMatch`.
 */
export const RECIPE_BASES: Record<string, string> = {
  'krea2-t2i': '^krea 2$',
  // Qwen Image 2.0 and 2.1 share an architecture; "Qwen" (Qwen-Image 1.x) and "Qwen 3" don't.
  'qwen21-t2i': '^qwen ?2(\\.[01])?$',
  'qwen21-edit': '^qwen ?2(\\.[01])?$',
  'flux2-klein': '^flux\\.2 klein 4b(-base)?$',
  'flux-kontext': '^flux\\.1 (kontext|d|krea)$',
  'anima-t2i': '^anima$',
  'sdxl-checkpoint': '^(sdxl( |$)|pony$|illustrious$|noobai$)',
  'moss-image': '^moss[ -]?image',
  ideogram4: '^ideogram ?4',
  // MiniMax H3 Image's own LoRAs — never the video model's ("MiniMax H3").
  'minimax-h3-image': '^minimax h3[ -]?image',
  'h3-fast': '^minimax h3$',
  'h3-reference': '^minimax h3$',
  'h3-ref2va': '^minimax h3$',
  'ace-step-music': '^ace audio$',
  'stable-audio-sfx': '^stable audio',
  'yue2-music': '^yue',
  'minimax-music3': '^minimax music'
}

/** Does a Civitai base model run on the recipe whose `baseModelMatch` this is? Unknown bases fit. */
export function baseFits(match: string | undefined, base: string | undefined): boolean {
  if (!match || !base) return true
  try {
    return new RegExp(match, 'i').test(base.trim())
  } catch {
    return true
  }
}

// ─── Presets ─────────────────────────────────────────────────────────────────

/** Where a style's file comes from: Stitch's curated Hugging Face catalog (no key), one exact Civitai file, or nowhere Stitch knows (a file the user had: `local`). */
export type StyleFileSource = { kind: 'catalog'; entryId: string } | { kind: 'civitai'; modelId: number; versionId: number; fileId: number } | { kind: 'local' }

export interface StyleFile {
  /** 'model', or 'lora:<short name>'. */
  key: string
  role: 'model' | 'lora' | 'edit-lora'
  /** Model folder key (checkpoints / diffusion_models / loras). */
  folder: 'checkpoints' | 'diffusion_models' | 'loras'
  /** File name as published (matched by its base name, case-insensitively). */
  name: string
  title: string
  /** Bytes (a catalog base counts every file of its entry). */
  size: number
  sha256?: string
  /** Exact Civitai base model ('Illustrious', 'Krea 2', 'Qwen 2.1'). */
  baseModel: string
  page?: string
  /** LoRA strength. */
  strength?: number
  /** A LoRA's activation words (also part of the style's `prompt.trigger`). */
  trigger?: string[]
  /** Off unless switched on (an extra LoRA). */
  optional?: boolean
  /** What it adds, for optional files. */
  note?: string
  /** What the licence allows, in a few words. */
  license?: string
  source: StyleFileSource
  /** Files that stand in when this one isn't installed (e.g. a base Stitch's catalog downloads without a key). */
  alternatives?: Omit<StyleFile, 'key' | 'role' | 'alternatives' | 'optional'>[]
}

export interface ImageStylePreset {
  id: string
  name: string
  /** One line: what it looks like. */
  blurb: string
  builtin?: boolean
  /** The look family (the flows planner, find_models). */
  intent: ImageStyle
  /** The image recipe it runs on. */
  recipeId: string
  /** That recipe's settings (sampler, scheduler, steps, cfg, clipSkip…) — the model file and LoRAs come from `files`. */
  params: Record<string, unknown>
  /** On top of `params` for single pictures (Generate, covers, portraits): e.g. the hires fix. Story stills skip it. */
  detail?: Record<string, unknown>
  files: StyleFile[]
  prompt: {
    /** Words every prompt gets (a LoRA's activation words, style tags), comma-separated. */
    trigger?: string
    /** Added to the negative prompt (only counts where the model uses one — not at CFG 1). */
    negative?: string
  }
  /** What the image editor is told when it puts characters into a picture of this style. */
  edit?: { style?: string }
  /** Words for story clips (added to the clips' prompt words when they have none). */
  video?: { trigger?: string }
  /** Peak VRAM in GB, roughly (SDXL fits a 12 GB card; Krea 2 wants ~20). */
  vram?: number
  createdBy?: 'user' | 'agent'
  createdAt?: number
  updatedAt?: number
  /** What it was made for (an agent's request). */
  request?: string
}

const civitai = (modelId: number, versionId: number, fileId: number): StyleFileSource => ({ kind: 'civitai', modelId, versionId, fileId })
const page = (modelId: number, versionId: number): string => `https://civitai.com/models/${modelId}?modelVersionId=${versionId}`

/** The Illustrious checkpoint the anime looks share (one download for both). */
const PLANT_MILK: StyleFile = {
  key: 'model',
  role: 'model',
  folder: 'checkpoints',
  name: 'plantMilkModelSuite_walnut.safetensors',
  title: 'Plant Milk Model Suite · Walnut',
  size: 6_938_040_714,
  sha256: '1704e5072612bd71f930329766f85cefcaf107c6d2344eff41d665f320dc3632',
  baseModel: 'Illustrious',
  page: page(1162518, 1714002),
  license: 'Images may be sold; no reselling the model',
  source: civitai(1162518, 1714002, 1614831),
  alternatives: [
    {
      folder: 'checkpoints',
      name: 'Illustrious-XL-v2.0.safetensors',
      title: 'Illustrious XL 2.0',
      size: 6_938_040_674,
      sha256: 'c2a1a3eaa13d4c107dc7e00c3fe830cab427aa026362740ea094745b3422a331',
      baseModel: 'Illustrious',
      page: 'https://huggingface.co/OnomaAIResearch/Illustrious-XL-v2.0',
      license: 'CreativeML Open RAIL-M',
      source: { kind: 'catalog', entryId: 'illustrious-xl-2' }
    }
  ]
}

/** Krea 2 Turbo from Stitch's catalog (model, encoder and VAE; no key needed). */
const KREA2_TURBO: StyleFile = {
  key: 'model',
  role: 'model',
  folder: 'diffusion_models',
  name: 'krea2_turbo_int8_convrot.safetensors',
  title: 'Krea 2 Turbo',
  size: 13_492_686_496 + 5_242_467_968 + 253_806_246,
  sha256: '8e4eeda70dd5037ab1ba2bef6b417f9f901e26093117cf397f741fc1fdaaf3f1',
  baseModel: 'Krea 2',
  page: 'https://huggingface.co/Comfy-Org/Krea-2',
  license: 'Krea 2 Community License',
  source: { kind: 'catalog', entryId: 'krea-2-turbo' }
}

/** Keeps the image editor's repaints exactly in frame (faces passes, sheets) — any style, off by default. */
const QWEN_CONSISTENCY: StyleFile = {
  key: 'lora:consistency',
  role: 'edit-lora',
  folder: 'loras',
  name: 'qwen-image-2.1-consistency.safetensors',
  title: 'Qwen Image 2.1 Consistency',
  size: 159_436_496,
  sha256: '4f44ada1be2189cc23b3d010f9603543403f48454e2f76842a3d30109b20bd63',
  baseModel: 'Qwen 2.1',
  page: page(2969143, 3364470),
  strength: 1,
  optional: true,
  note: 'Keeps Qwen Image Edit’s repaints from shifting the picture, so faces and bubbles stay put.',
  license: 'No selling images made with it',
  source: civitai(2969143, 3364470, 3252343)
}

const SDXL_NEGATIVE = 'lowres, worst quality, low quality, bad anatomy, bad hands, extra digits, jpeg artifacts, watermark, signature'

export const BUILTIN_STYLES: ImageStylePreset[] = [
  {
    id: 'anime',
    name: 'Anime',
    blurb: 'Clean TV-anime look: cel shading, crisp lines, anime colouring.',
    builtin: true,
    intent: 'anime',
    recipeId: 'sdxl-checkpoint',
    params: { sampler: 'euler_ancestral', scheduler: 'normal', steps: 28, cfg: 4.5, clipSkip: 2 },
    detail: { hires: true, hiresUpscaler: 'latent-bicubic', hiresScale: 1.5, hiresDenoise: 0.5, hiresSteps: 14 },
    files: [
      PLANT_MILK,
      {
        key: 'lora:screencap',
        role: 'lora',
        folder: 'loras',
        name: 'anime_screencap-IL-NOOB_v3.safetensors',
        title: 'Fine Anime Screencap XL · Illustrious v3.0',
        size: 69_792_232,
        sha256: '98f877ac296f6fbea8ee9d8098d7d2b5f5b4066a47ebec768917d8277490ef86',
        baseModel: 'Illustrious',
        page: page(345962, 2553688),
        strength: 0.9,
        trigger: ['anime screencap', 'anime coloring'],
        license: 'Images may be sold',
        source: civitai(345962, 2553688, 2442115)
      },
      QWEN_CONSISTENCY
    ],
    prompt: { trigger: 'anime screencap, anime coloring', negative: `${SDXL_NEGATIVE}, ai-generated, pale color, nsfw` },
    edit: { style: 'Keep it a clean anime picture: cel shading and crisp line art, like the rest of it.' },
    video: { trigger: 'anime style, cel-shaded 2D animation' },
    vram: 9
  },
  {
    id: 'manga',
    name: 'Manga',
    blurb: 'Black-and-white manga: ink lines, screentone shading, no colour.',
    builtin: true,
    intent: 'anime',
    recipeId: 'sdxl-checkpoint',
    params: { sampler: 'euler_ancestral', scheduler: 'karras', steps: 26, cfg: 5, clipSkip: 2 },
    detail: { hires: true, hiresUpscaler: 'latent-bicubic', hiresScale: 1.5, hiresDenoise: 0.5, hiresSteps: 14 },
    files: [
      PLANT_MILK,
      {
        key: 'lora:monochrome',
        role: 'lora',
        folder: 'loras',
        name: 'Monochrome_Il.safetensors',
        title: 'Stylish Monochrome · Illustrious',
        size: 57_438_724,
        sha256: '3d37cc850898a81fce5bed9a894c1358ee14924b93d0fdb57fabde7642d52042',
        baseModel: 'Illustrious',
        page: page(962873, 1247175),
        strength: 0.9,
        trigger: ['monochrome', 'greyscale'],
        license: 'Ask the author before selling images',
        source: civitai(962873, 1247175, 1152582)
      },
      {
        key: 'lora:hatching',
        role: 'lora',
        folder: 'loras',
        name: 'Ashpwright_style_mix-000033.safetensors',
        title: 'Line Art Style · Hatching',
        size: 228_453_460,
        sha256: '3a733d08d7dbdb7f5dcbd38a2e107b945bce28aa01a90b7801e02b4226f6a9dd',
        baseModel: 'Illustrious',
        page: page(1609623, 1832401),
        strength: 0.5,
        trigger: ['hatching'],
        optional: true,
        note: 'Pen hatching in the shadows, like inked manga pages.',
        source: civitai(1609623, 1832401, 1732590)
      },
      QWEN_CONSISTENCY
    ],
    prompt: { trigger: 'monochrome, greyscale, manga, screentone, lineart, ink', negative: `${SDXL_NEGATIVE}, color, colorful, nsfw` },
    edit: { style: 'Keep it a black-and-white manga panel: monochrome ink lines and screentone shading — no colour anywhere, the people included.' },
    video: { trigger: 'black-and-white manga style animation, ink lines, screentone' },
    vram: 9
  },
  {
    id: 'cinematic',
    name: 'Cinematic',
    blurb: 'A still from a film: real people, lens depth, graded colour and light.',
    builtin: true,
    intent: 'photo',
    recipeId: 'krea2-t2i',
    params: { sampler: 'euler', scheduler: 'simple', steps: 8, cfg: 1 },
    detail: { hires: true, hiresUpscaler: 'latent', hiresScale: 1.5, hiresDenoise: 0.45 },
    files: [
      KREA2_TURBO,
      {
        key: 'lora:movie',
        role: 'lora',
        folder: 'loras',
        name: 'cinematic_movie_still_krea2.safetensors',
        title: 'Cinematic Movie Still · Krea 2',
        size: 228_588_904,
        sha256: '94a23a044d718ff050e3ca595bb9840edd93384fb6ed86dae13fdfa1c2ee5b4e',
        baseModel: 'Krea 2',
        page: page(2840790, 3206785),
        strength: 1,
        trigger: ['cinematic movie still'],
        license: 'Images may be sold',
        source: civitai(2840790, 3206785, 3088302)
      },
      {
        key: 'lora:shot',
        role: 'lora',
        folder: 'loras',
        name: 'zy_Cinematic_Shot_K2.safetensors',
        title: 'Cinematic Shot · Krea 2',
        size: 228_588_904,
        sha256: '1fdd66058bb285256a9848929879022583c904c5dc6d4eac95afc1c4946124ec',
        baseModel: 'Krea 2',
        page: page(432586, 3085969),
        strength: 0.6,
        trigger: ['zy_cinematic'],
        optional: true,
        note: 'Stronger film framing and grade.',
        license: 'Images may be sold',
        source: civitai(432586, 3085969, 2965389)
      },
      QWEN_CONSISTENCY
    ],
    prompt: { trigger: 'cinematic movie still' },
    edit: { style: 'Keep it a photographic film still: real people, the same lens, light and colour grade.' },
    video: { trigger: 'cinematic film look, natural motion' },
    vram: 20
  },
  {
    id: 'painterly',
    name: 'Painterly fantasy',
    blurb: 'Fantasy illustration with visible brushwork, rich colour and dramatic light.',
    builtin: true,
    intent: 'art',
    recipeId: 'krea2-t2i',
    params: { sampler: 'euler', scheduler: 'simple', steps: 8, cfg: 1 },
    detail: { hires: true, hiresUpscaler: 'latent', hiresScale: 1.5, hiresDenoise: 0.45 },
    files: [
      KREA2_TURBO,
      {
        key: 'lora:mythic',
        role: 'lora',
        folder: 'loras',
        name: 'Krea2MythP0rtr4itStyle.safetensors',
        title: 'Velvet’s Mythic Fantasy Styles · Krea 2',
        size: 228_588_890,
        sha256: '0cd9ec0f3ee9d111af79bfbf1cecfd1d1a874e9df08c17c168998fa89107b1a5',
        baseModel: 'Krea 2',
        page: page(599757, 3135757),
        strength: 0.85,
        trigger: ['mythp0rt'],
        license: 'Images may be sold',
        source: civitai(599757, 3135757, 3016472)
      },
      {
        key: 'lora:paint',
        role: 'lora',
        folder: 'loras',
        name: 'Modern_Fantasy_Paint_Art_V3_epoch_10.safetensors',
        title: 'Modern Fantasy Paint Art v3 · Krea 2',
        size: 228_588_904,
        sha256: 'c9bc38df37777593ecf9558420a20667a0c3ff87557e2c957f9e15d3f87f7913',
        baseModel: 'Krea 2',
        page: page(2029643, 3207579),
        strength: 0.5,
        license: 'Images may be sold',
        source: civitai(2029643, 3207579, 3089113)
      },
      QWEN_CONSISTENCY
    ],
    prompt: { trigger: 'mythp0rt, a painterly fantasy illustration with visible brushwork, rich colour and dramatic light' },
    edit: { style: 'Keep it a painted fantasy illustration: the same visible brushwork, palette and dramatic light — no photo-real faces.' },
    video: { trigger: 'painterly fantasy animation, brushstroke texture' },
    vram: 20
  }
]

export function builtinStyle(id: string | undefined): ImageStylePreset | undefined {
  return id ? BUILTIN_STYLES.find((s) => s.id === id) : undefined
}

// ─── Local files ─────────────────────────────────────────────────────────────

const baseName = (n: string): string => n.split(/[\\/]/).pop()!.toLowerCase()

/** The installed file for a style file: same Civitai version, same SHA-256, or the same file name in that folder. */
export function matchLocal(f: Pick<StyleFile, 'folder' | 'name' | 'sha256' | 'source'>, local: readonly LocalModel[]): LocalModel | undefined {
  const pool = local.filter((m) => m.folder === f.folder)
  const versionId = f.source.kind === 'civitai' ? f.source.versionId : undefined
  return (
    (versionId ? pool.find((m) => m.meta?.versionId === versionId) : undefined) ??
    (f.sha256 ? pool.find((m) => m.meta?.sha256?.toLowerCase() === f.sha256) : undefined) ??
    pool.find((m) => baseName(m.name) === baseName(f.name))
  )
}

/** The installed file a style uses for one of its files: its own, else an alternative. */
export function localFor(f: StyleFile, local: readonly LocalModel[]): { model: LocalModel; alternative?: string } | undefined {
  const own = matchLocal(f, local)
  if (own) return { model: own }
  for (const alt of f.alternatives ?? []) {
    const m = matchLocal(alt, local)
    if (m) return { model: m, alternative: alt.title }
  }
  return undefined
}

/** The files a style uses: everything that isn't optional, plus the optional ones switched on. */
export function styleFiles(p: ImageStylePreset, optional: readonly string[] = []): StyleFile[] {
  return p.files.filter((f) => !f.optional || optional.includes(f.key))
}

// ─── Status ──────────────────────────────────────────────────────────────────

export interface StyleFileStatus {
  key: string
  title: string
  role: StyleFile['role']
  optional: boolean
  size: number
  baseModel: string
  license?: string
  note?: string
  page?: string
  /** installed = its own file; alternative = a stand-in is installed (`using`); gone = Civitai no longer has it. */
  status: 'installed' | 'alternative' | 'missing' | 'queued' | 'downloading' | 'error'
  /** The installed file's name (as ComfyUI references it). */
  file?: string
  /** The stand-in's title, when an alternative is used. */
  using?: string
  downloadId?: string
  progress?: number
  error?: string
  /** Needs the user's Civitai key to download. */
  civitai: boolean
}

export interface StyleStatus {
  id: string
  /** Everything it needs is installed (its own files or stand-ins) and its image model can run. */
  ready: boolean
  files: StyleFileStatus[]
  /** Bytes still to download (files switched on). */
  bytes: number
  /** A Civitai file is missing and no Civitai key is saved. */
  needsKey: boolean
  /** Its image model's own files (encoders, VAE…) that are missing. */
  recipeMissing: string[]
  downloading: boolean
}

// ─── Applying ────────────────────────────────────────────────────────────────

export interface ResolvedStyle {
  recipeId: string
  /** The model file to load (unset = the recipe's own default). */
  model?: string
  loras: LoraRef[]
  /** Recipe settings (sampler, steps, cfg…, + `detail` for single pictures, + the negative). */
  params: Record<string, unknown>
  /** Words for every prompt. */
  trigger?: string
  editStyle?: string
  videoTrigger?: string
  /** Files it needs that aren't installed (titles). */
  missing: string[]
  /** Stand-ins in use ("Illustrious XL 2.0 instead of Plant Milk…"). */
  notes: string[]
}

/**
 * What applying a style sets: the recipe, the installed model file (or a stand-in), the LoRAs that are installed at
 * their strengths, the sampler settings and the prompt words. `use` 'stills' leaves the `detail` settings (hires fix)
 * out; edit LoRAs never go into the painting model's stack. `optional` = optional files switched on.
 */
export function resolveStyle(p: ImageStylePreset, local: readonly LocalModel[], opts: { use?: 'stills' | 'single'; optional?: readonly string[] } = {}): ResolvedStyle {
  const files = styleFiles(p, opts.optional)
  const missing: string[] = []
  const notes: string[] = []
  let model: string | undefined
  const loras: LoraRef[] = []
  for (const f of files) {
    const got = localFor(f, local)
    if (!got) {
      missing.push(f.title)
      continue
    }
    if (got.alternative) notes.push(`${got.alternative} stands in for ${f.title} until it’s downloaded.`)
    if (f.role === 'model') model = got.model.name
    else if (f.role === 'lora') loras.push({ name: got.model.name, strength: f.strength ?? 0.8 })
  }
  const params: Record<string, unknown> = { ...p.params, ...(opts.use === 'single' ? p.detail : undefined) }
  if (p.prompt.negative) params.negative = p.prompt.negative
  // The words of LoRAs that aren't there stay out (they'd only confuse the model).
  const absent = new Set(files.filter((f) => f.role === 'lora' && !localFor(f, local)).flatMap((f) => (f.trigger ?? []).map((t) => t.toLowerCase())))
  const trigger = p.prompt.trigger
    ?.split(',')
    .map((w) => w.trim())
    .filter((w) => w && !absent.has(w.toLowerCase()))
    .join(', ')
  return { recipeId: p.recipeId, model, loras, params, trigger: trigger || undefined, editStyle: p.edit?.style, videoTrigger: p.video?.trigger, missing, notes }
}

/** The edit LoRAs a style switches on that are installed (for the image editor's own renders of that story). */
export function styleEditLoras(p: ImageStylePreset, local: readonly LocalModel[], optional: readonly string[] = []): LoraRef[] {
  return styleFiles(p, optional)
    .filter((f) => f.role === 'edit-lora')
    .flatMap((f) => {
      const got = localFor(f, local)
      return got ? [{ name: got.model.name, strength: f.strength ?? 1 }] : []
    })
}

/** Is a saved style's shape usable (an agent or an older version may have written it)? */
export function validStyle(v: unknown): v is ImageStylePreset {
  const s = v as ImageStylePreset
  return !!s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.recipeId === 'string' && Array.isArray(s.files) && !!s.prompt && typeof s.params === 'object'
}
