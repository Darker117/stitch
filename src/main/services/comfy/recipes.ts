// Built-in generation recipes. Each recipe turns a flat parameter object into a
// ComfyUI API graph. Media params arrive already uploaded (ComfyUI input names).
import type { GenKind, ParamSpec } from '@shared/types'
import { dims, Graph, h3Frames, out, randomSeed } from './graph'
import { anyModelRecipes } from './any-models'
import { videoModelRecipes } from './video-models'
import { baseSize, hiresSize } from '@shared/gen-size'
import { estimateSongSeconds } from '@shared/music'
import { RECIPE_BASES } from '@shared/image-styles'
import type { RefSyntax } from '@shared/ref-tags'
import { colorInt, boxColor, editInstruction, ideogramCaption, MAX_EDIT_BOXES, mossLayoutPrompt, normalizeBoxes, proseLayout, usableBoxes, type LayoutBox, type LayoutMode } from '@shared/layout'
import { H3_OMNI_FILE, H3_PRESETS, H3_REF2VA_FILE, H3_REF2VA_RECIPE, LIP_SYNC_RECIPE, lipSyncChunk, REF2VA_STEPS, resolveQuality, VIDEO_QUALITIES, type H3Preset, type VideoPreset } from '@shared/video-quality'

export interface Requirement {
  folder: string
  label: string
  /** Exact file name… */
  name?: string
  /** …or any file matching this pattern. */
  match?: RegExp
  /** Catch-all (e.g. "any SDXL checkpoint"): only counts as a use when no more specific recipe claims the file. */
  anyFile?: boolean
  optional?: boolean
  /** Also met by a file matching this elsewhere (e.g. an all-in-one checkpoint that bundles it). */
  or?: { folder: string; match: RegExp }
  /** …or a whole model of one of these families (read from its weights — `@shared/model-arch`), in `folder` or `folders`. */
  arch?: string[]
  folders?: string[]
  /** Not needed when a checkpoint of the recipe's family (its `arch` requirement) carries this part itself. */
  unlessBundled?: 'clip' | 'vae'
}

/** A model file's family and what it bundles, as the library read it (`jobs.ts` hands the lookup over). */
export type ArchLookup = (folder: string, name: string) => { arch: string; bundles?: string[] } | undefined
let archLookup: ArchLookup = () => undefined
export function setArchLookup(fn: ArchLookup): void {
  archLookup = fn
}
export function fileArch(folder: string, name: string): { arch: string; bundles?: string[] } | undefined {
  return archLookup(folder, name)
}

export type Models = Record<string, string[]>
export type Params = Record<string, unknown>

export interface RecipeDef {
  id: string
  name: string
  kind: GenKind
  mode: string
  family: string
  /** Regex (source) for compatible Civitai base models, used to filter model & LoRA pickers. */
  baseModelMatch?: string
  /** How the model names its inputs: prompts' `@image1` / `@audio1` / `@video1` tags are put in its words at dispatch ('none' = it never sees pictures: tags are dropped). Unset = prompts pass as written (audio recipes: lyrics). */
  refs?: { syntax: RefSyntax }
  description: string
  estSeconds: number
  params: ParamSpec[]
  requires: Requirement[]
  /** Runs any installed model of its family (`any-models.ts`): listed only while a file of it is installed. */
  anyModel?: boolean
  build(p: Params, models: Models): Graph
}

// ─── helpers ─────────────────────────────────────────────────────────────────

export const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)
export const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : d)
export const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : typeof v === 'string' && v ? [v] : [])
export const seedOf = (v: unknown): number => {
  const n = num(v, -1)
  return n < 0 ? randomSeed() : Math.floor(n)
}

/** Choose a model file: the explicit param, else the first file matching preferences. */
/** Model files Civitai flags as NSFW. Automatic picks avoid them when anything else fits. */
let flagged = new Set<string>()
const baseName = (m: string): string => m.split(/[\\/]/).pop()!.toLowerCase()

export function setFlaggedModels(names: Iterable<string>): void {
  flagged = new Set([...names].map(baseName))
}

export function isFlaggedModel(name: string): boolean {
  return flagged.has(baseName(name))
}

/**
 * The file a recipe loads: the user's explicit choice, else the official
 * default when it's installed, else the first pattern match — preferring
 * files that aren't flagged NSFW.
 */
export function pick(models: Models, folder: string, explicit: unknown, prefer: RegExp[], fallback: string): string {
  const available = (models[folder] ?? []).filter((m) => !HELPER_FILES.test(m))
  const e = str(explicit)
  if (e && (available.includes(e) || !available.length)) return e
  if (fallback && available.includes(fallback)) return fallback
  for (const safeOnly of [true, false]) {
    for (const re of prefer) {
      const hit = available.find((m) => re.test(m) && (!safeOnly || !isFlaggedModel(m)))
      if (hit) return hit
    }
  }
  return fallback
}

/** Would this recipe's automatic model pick land on an NSFW-flagged file? */
export function autoPickFlagged(r: RecipeDef, models: Models): boolean {
  if (!flagged.size) return false
  try {
    const defaults: Params = Object.fromEntries(r.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default]))
    const g = r.build({ ...defaults, prompt: 'test' }, models)
    return Object.values(g.nodes).some((n) => ['unet_name', 'ckpt_name'].some((k) => typeof n.inputs[k] === 'string' && isFlaggedModel(n.inputs[k] as string)))
  } catch {
    return false
  }
}

/** Checkpoints that aren't audio models (Stable Audio, YuE, ACE-Step all ship as "checkpoints" too). */
export const NOT_AUDIO_CKPT = /^(?!.*(stable_audio|yue|ace_?step|audio)).+$/i
/** Krea 2 model files (not Flux.1 Krea finetunes, a different architecture): krea2_…, krea-2…, …_k2 / KREA2 finetunes. */
const KREA2_FILE = /krea[-_ ]?2|(^|[^a-z0-9])k2([^a-z0-9]|$)/i
/** Flux 2 Klein 4B files (the encoder Stitch loads is the 4B's; a 9B never loads with it). */
const KLEIN4B_FILE = /^(?!.*9b).*klein/i
/**
 * Qwen Image 2.1 diffusion models by name, wherever they came from: Comfy-Org's qwen_image_2.1_…, Qwen-Image-2.1-…
 * repackages, qwenImage21… on Civitai — not Qwen-Image 2512 / Edit 2511 (1.x).
 */
const QWEN21_FILE = /qwen[-_ ]?image[-_ ]?2[._]?1(?![0-9])/i
/** …the base model's builds, which the recipes prefer when both are there. */
const QWEN21_BASE_FILE = /^(?!.*turbo).*qwen[-_ ]?image[-_ ]?2[._]?1(?![0-9])/i
/** Qwen Image 2.1 Turbo (distilled to 8 steps at CFG 1) — any of its builds (int8, bf16, fp8…). */
export function isQwenTurbo(file: string): boolean {
  return QWEN21_FILE.test(file) && /turbo/i.test(file)
}
const QWEN_TURBO_STEPS = 8

export const ASPECT_OPTIONS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'].map((v) => ({ value: v, label: v }))

export const P = {
  prompt: (help?: string): ParamSpec => ({ key: 'prompt', label: 'Prompt', type: 'prompt', required: true, help }),
  negative: (d = ''): ParamSpec => ({ key: 'negative', label: 'Negative prompt', type: 'text', default: d, advanced: true }),
  aspect: (d = '1:1'): ParamSpec => ({ key: 'aspect', label: 'Aspect ratio', type: 'aspect', default: d, options: ASPECT_OPTIONS }),
  quality: (d: number, opts: { value: string; label: string }[]): ParamSpec => ({ key: 'quality', label: 'Quality', type: 'select', default: String(d), options: opts }),
  seed: (): ParamSpec => ({ key: 'seed', label: 'Seed', type: 'seed', default: -1, advanced: true, help: '-1 picks a random seed' }),
  steps: (d: number, max = 80): ParamSpec => ({ key: 'steps', label: 'Steps', type: 'int', default: d, min: 1, max, advanced: true }),
  cfg: (d: number): ParamSpec => ({ key: 'cfg', label: 'Guidance (CFG)', type: 'number', default: d, min: 0, max: 20, step: 0.1, advanced: true }),
  model: (folder: string, label = 'Model', help?: string): ParamSpec => ({ key: 'model', label, type: 'model', folder, help }),
  loras: (): ParamSpec => ({ key: 'loras', label: 'LoRAs', type: 'loras', folder: 'loras', default: [], help: 'Stack as many as you like; activation words can be added to the prompt.' })
}

export const IMAGE_QUALITY = [
  { value: '0.6', label: 'Draft · 0.6 MP' },
  { value: '1', label: 'Standard · 1 MP' },
  { value: '1.5', label: 'High · 1.5 MP' },
  { value: '2.2', label: 'Ultra · 2.2 MP' }
]

export function saveImage(g: Graph, image: [string, number], prefix: string): void {
  g.add('SaveImage', { images: image, filename_prefix: `stitch/${prefix}` })
}

/** The LoRA stack from params (`loras: LoraRef[]`, or the older single `lora`). */
export function loraStack(p: Params): { name: string; strength: number }[] {
  const out: { name: string; strength: number }[] = []
  if (Array.isArray(p.loras)) {
    for (const l of p.loras as { name?: unknown; strength?: unknown; enabled?: unknown }[]) {
      if (l && typeof l.name === 'string' && l.name && l.enabled !== false) out.push({ name: l.name, strength: num(l.strength, 0.8) })
    }
  }
  if (str(p.lora)) out.push({ name: str(p.lora), strength: num(p.loraStrength, 0.8) })
  return out
}

/** Chain every LoRA in the stack onto a MODEL link. */
export function withLora(g: Graph, model: [string, number], p: Params): [string, number] {
  let m = model
  for (const l of loraStack(p)) {
    if (l.strength === 0) continue
    m = out(g.add('LoraLoaderModelOnly', { model: m, lora_name: l.name, strength_model: l.strength }))
  }
  return m
}

// ─── Image recipes ───────────────────────────────────────────────────────────
//
// Every image recipe exposes the parameters of Automatic1111's txt2img/img2img tabs that its model
// family honours, in the Generate page's sections: Sampling (sampler, schedule, steps, CFG, seed and
// variation seed), Size & batch (exact width × height, batch size), Hires. fix (A1111's options),
// Refiner (SDXL), Image to image (init image, denoise, inpaint mask) and Advanced (CLIP skip, VAE).
// Grouped params are also `advanced`, so screens that only know that flag (Studio) stay as they were.

type Link = [string, number]

/** ComfyUI's KSampler samplers, with A1111's names where it has one. */
const SAMPLERS: [string, string][] = [
  ['euler', 'Euler'],
  ['euler_ancestral', 'Euler a'],
  ['heun', 'Heun'],
  ['heunpp2', 'Heun++ 2'],
  ['dpm_2', 'DPM2'],
  ['dpm_2_ancestral', 'DPM2 a'],
  ['lms', 'LMS'],
  ['dpm_fast', 'DPM fast'],
  ['dpm_adaptive', 'DPM adaptive'],
  ['dpmpp_2s_ancestral', 'DPM++ 2S a'],
  ['dpmpp_sde', 'DPM++ SDE'],
  ['dpmpp_sde_gpu', 'DPM++ SDE (GPU noise)'],
  ['dpmpp_2m', 'DPM++ 2M'],
  ['dpmpp_2m_sde', 'DPM++ 2M SDE'],
  ['dpmpp_2m_sde_gpu', 'DPM++ 2M SDE (GPU noise)'],
  ['dpmpp_2m_sde_heun', 'DPM++ 2M SDE Heun'],
  ['dpmpp_2m_sde_heun_gpu', 'DPM++ 2M SDE Heun (GPU noise)'],
  ['dpmpp_3m_sde', 'DPM++ 3M SDE'],
  ['dpmpp_3m_sde_gpu', 'DPM++ 3M SDE (GPU noise)'],
  ['ddpm', 'DDPM'],
  ['ddim', 'DDIM'],
  ['uni_pc', 'UniPC'],
  ['uni_pc_bh2', 'UniPC BH2'],
  ['lcm', 'LCM'],
  ['ipndm', 'iPNDM'],
  ['ipndm_v', 'iPNDM v'],
  ['deis', 'DEIS'],
  ['res_multistep', 'Res multistep'],
  ['res_multistep_ancestral', 'Res multistep a'],
  ['gradient_estimation', 'Gradient estimation'],
  ['er_sde', 'ER-SDE'],
  ['seeds_2', 'SEEDS-2'],
  ['seeds_3', 'SEEDS-3'],
  ['sa_solver', 'SA-Solver'],
  ['sa_solver_pece', 'SA-Solver PECE'],
  ['exp_heun_2_x0', 'Exp Heun 2 x0'],
  ['exp_heun_2_x0_sde', 'Exp Heun 2 x0 SDE'],
  ['euler_cfg_pp', 'Euler CFG++'],
  ['euler_ancestral_cfg_pp', 'Euler a CFG++'],
  ['dpmpp_2s_ancestral_cfg_pp', 'DPM++ 2S a CFG++'],
  ['dpmpp_2m_cfg_pp', 'DPM++ 2M CFG++'],
  ['res_multistep_cfg_pp', 'Res multistep CFG++'],
  ['res_multistep_ancestral_cfg_pp', 'Res multistep a CFG++'],
  ['gradient_estimation_cfg_pp', 'Gradient estimation CFG++'],
  ['cfgpp_ud10_ab', 'CFG++ UD10 AB']
]

const SCHEDULERS: [string, string][] = [
  ['simple', 'Simple'],
  ['normal', 'Normal'],
  ['karras', 'Karras'],
  ['exponential', 'Exponential'],
  ['sgm_uniform', 'SGM Uniform'],
  ['ddim_uniform', 'DDIM Uniform'],
  ['beta', 'Beta'],
  ['linear_quadratic', 'Linear quadratic'],
  ['kl_optimal', 'KL Optimal']
]

const opt = ([value, label]: [string, string]): { value: string; label: string; hint: string } => ({ value, label, hint: value })
export const SAMPLER_OPTIONS = SAMPLERS.map(opt)
export const SCHEDULER_OPTIONS = SCHEDULERS.map(opt)
/** Flux 2's own resolution-aware schedule. */
const FLUX2_SCHEDULE = { value: 'flux2', label: 'Flux 2 (resolution-aware)', hint: 'Flux2Scheduler' }
const SAME = { value: 'same', label: 'Same as first pass' }

/** Hires. fix upscalers: A1111's latent modes (antialiasing only changes shrinking, so those match their plain mode) and pixel resizers. */
const UPSCALERS: Record<string, { label: string; hint: string; latent?: string; pixel?: string }> = {
  latent: { label: 'Latent', hint: 'bilinear, in latent space', latent: 'bilinear' },
  'latent-antialiased': { label: 'Latent (antialiased)', hint: 'bilinear — antialiasing only affects shrinking', latent: 'bilinear' },
  'latent-bicubic': { label: 'Latent (bicubic)', hint: 'bicubic, in latent space', latent: 'bicubic' },
  'latent-bicubic-antialiased': { label: 'Latent (bicubic antialiased)', hint: 'bicubic — antialiasing only affects shrinking', latent: 'bicubic' },
  'latent-nearest': { label: 'Latent (nearest)', hint: 'nearest-exact in ComfyUI', latent: 'nearest-exact' },
  'latent-nearest-exact': { label: 'Latent (nearest-exact)', hint: 'nearest-exact, in latent space', latent: 'nearest-exact' },
  'latent-bislerp': { label: 'Latent (bislerp)', hint: 'spherical blend, in latent space', latent: 'bislerp' },
  lanczos: { label: 'Lanczos', hint: 'resizes the decoded image', pixel: 'lanczos' },
  nearest: { label: 'Nearest', hint: 'resizes the decoded image', pixel: 'nearest-exact' }
}
const UPSCALER_OPTIONS = Object.entries(UPSCALERS).map(([value, u]) => ({ value, label: u.label, hint: u.hint }))

/** An upscale model's factor from its file name (4x-UltraSharp, RealESRGAN_x4plus, 2x_…); 4 when it doesn't say. */
function modelFactor(name: string): number {
  const m = /(?:^|[^0-9a-z])([1-8])x(?![0-9])|x([1-8])(?![0-9])/i.exec(baseName(name))
  return m ? Number(m[1] ?? m[2]) : 4
}

export const adv = (s: ParamSpec): ParamSpec => ({ advanced: true, ...s })

/** What differs between model families. */
export interface Family {
  /** Flow-matching model (CONST noise scaling): the variation seed takes the flow path. */
  flow: boolean
  /** Latent grid in pixels. */
  multiple: number
  steps: number
  maxSteps?: number
  cfg: number
  /** Guidance-distilled: CFG isn't a knob (always this). */
  fixedCfg?: number
  cfgHelp?: string
  sampler: string
  scheduler: string
  /** Flux 2 offers its own schedule. */
  flux2?: boolean
  hiresDenoise: number
  /** The negative prompt always matters (else only once CFG leaves 1). */
  negative?: string | false
  /** Help for the negative prompt when it only works above CFG 1. */
  negativeOnlyWithCfg?: boolean
}

/** Sampling section: sampler, schedule, steps, CFG, seed, variation seed + strength. */
export function samplingParams(f: Family, extra: ParamSpec[] = []): ParamSpec[] {
  return [
    adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: f.sampler, options: SAMPLER_OPTIONS, group: 'sampling' }),
    adv({ key: 'scheduler', label: 'Schedule type', type: 'select', default: f.scheduler, options: f.flux2 ? [FLUX2_SCHEDULE, ...SCHEDULER_OPTIONS] : SCHEDULER_OPTIONS, group: 'sampling' }),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: f.steps, min: 1, max: f.maxSteps ?? 150, group: 'sampling' }),
    ...(f.fixedCfg === undefined ? [adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: f.cfg, min: 1, max: 30, step: 0.1, group: 'sampling', help: f.cfgHelp })] : []),
    ...extra,
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'variationSeed', label: 'Variation seed', type: 'seed', default: -1, group: 'sampling', help: 'Blended into the seed’s noise for close variations (text to image).' }),
    adv({ key: 'variationStrength', label: 'Variation strength', type: 'number', default: 0, min: 0, max: 1, step: 0.01, group: 'sampling', zeroLabel: 'Off' })
  ]
}

/** Size & batch section. `auto` = what "Auto" means when no exact size is set. */
export function sizeParams(f: Family, auto = 'Leave on Auto to follow the aspect ratio and quality.', show?: ParamSpec['showIf']): ParamSpec[] {
  return [
    adv({ key: 'size', label: 'Width × height', type: 'size', keys: ['width', 'height'], multiple: f.multiple, group: 'size', help: auto, showIf: show }),
    adv({ key: 'batchSize', label: 'Batch size', type: 'int', default: 1, min: 1, max: 8, group: 'size', help: 'Images per run — uses more VRAM. Batch count is the stepper next to Generate.' })
  ]
}

/** Hires. fix section — A1111's options. */
export function hiresParams(f: Family): ParamSpec[] {
  const negative = f.negative !== undefined
  return [
    adv({ key: 'hires', label: 'Hires. fix', type: 'bool', default: false, group: 'hires', groupToggle: true, showIf: { key: 'mask', truthy: false }, help: 'Render at the base size, upscale, then redraw the details in a second pass.' }),
    adv({ key: 'hiresUpscaler', label: 'Upscaler', type: 'upscaler', default: 'latent', options: UPSCALER_OPTIONS, folder: 'upscale_models', group: 'hires', help: 'Latent modes need a denoise around 0.5 or more; upscale models (ESRGAN…) keep detail at lower values.' }),
    adv({ key: 'hiresScale', label: 'Upscale by', type: 'number', default: 2, min: 1, max: 4, step: 0.05, group: 'hires' }),
    adv({ key: 'hiresSize', label: 'Resize to', type: 'size', keys: ['hiresWidth', 'hiresHeight'], multiple: f.multiple, scaleKey: 'hiresScale', group: 'hires', help: 'Auto uses “Upscale by”. One side alone keeps the aspect ratio.' }),
    adv({ key: 'hiresSteps', label: 'Hires steps', type: 'int', default: 0, min: 0, max: 150, zeroLabel: 'Same as sampling', group: 'hires' }),
    adv({ key: 'hiresDenoise', label: 'Denoising strength', type: 'number', default: f.hiresDenoise, min: 0, max: 1, step: 0.01, group: 'hires' }),
    adv({ key: 'hiresSampler', label: 'Hires sampling method', type: 'select', default: 'same', options: [SAME, ...SAMPLER_OPTIONS], group: 'hires' }),
    adv({ key: 'hiresScheduler', label: 'Hires schedule type', type: 'select', default: 'same', options: [SAME, ...(f.flux2 ? [FLUX2_SCHEDULE] : []), ...SCHEDULER_OPTIONS], group: 'hires' }),
    ...(f.fixedCfg === undefined ? [adv({ key: 'hiresCfg', label: 'Hires CFG scale', type: 'number', default: 0, min: 0, max: 30, step: 0.1, zeroLabel: 'Same as first pass', group: 'hires' })] : []),
    adv({ key: 'hiresPrompt', label: 'Hires prompt', type: 'text', default: '', group: 'hires', help: 'Empty uses the main prompt.' }),
    ...(negative ? [adv({ key: 'hiresNegative', label: 'Hires negative prompt', type: 'text', default: '', group: 'hires', help: 'Empty uses the main negative prompt.' })] : [])
  ]
}

/** Image to image section: init image, denoise, resize mode, inpaint mask. */
export function img2imgParams(): ParamSpec[] {
  const withInit = { key: 'initImage', truthy: true }
  return [
    adv({ key: 'initImage', label: 'Init image', type: 'image', group: 'img2img', help: 'Start from this picture instead of noise.' }),
    adv({ key: 'denoise', label: 'Denoising strength', type: 'number', default: 0.75, min: 0, max: 1, step: 0.01, group: 'img2img', showIf: withInit, help: 'How much of the picture is redrawn: low keeps it, 1 replaces it.' }),
    adv({
      key: 'resizeMode',
      label: 'Resize mode',
      type: 'select',
      default: 'image',
      group: 'img2img',
      showIf: withInit,
      options: [
        { value: 'image', label: 'Keep its shape', hint: 'scaled to the chosen quality' },
        { value: 'crop', label: 'Crop and resize', hint: 'fills the chosen size' },
        { value: 'stretch', label: 'Just resize', hint: 'stretches to the chosen size' }
      ]
    }),
    adv({ key: 'mask', label: 'Inpaint mask', type: 'mask', source: 'initImage', group: 'img2img', showIf: withInit, help: 'Paint what to redraw; the rest stays exactly as it is.' }),
    adv({ key: 'maskBlur', label: 'Mask blur', type: 'int', default: 4, min: 0, max: 31, group: 'img2img', showIf: { key: 'mask', truthy: true } })
  ]
}

export function negativeParam(f: Family): ParamSpec[] {
  if (f.negative === undefined || f.negative === false) return []
  return [
    adv({
      key: 'negative',
      label: 'Negative prompt',
      type: 'text',
      default: f.negative,
      group: 'main',
      ...(f.negativeOnlyWithCfg ? { showIf: { key: 'cfg', not: [1] }, help: 'Only used while CFG scale is above 1.' } : {})
    })
  ]
}

/**
 * Recipe defaults under the caller's params (undefined values don't hide a default), with every random
 * seed (-1) picked once — the first pass, the hires pass and the variation noise must agree on it.
 */
export function withDefaults(specs: ParamSpec[], p: Params): Params {
  const out: Params = {}
  for (const s of specs) if (s.default !== undefined) out[s.key] = s.default
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = v
  for (const s of specs) if (s.type === 'seed') out[s.key] = seedOf(out[s.key])
  return out
}

// ─── Image pipeline ──────────────────────────────────────────────────────────

export interface Cond {
  positive: Link
  negative: Link
  /** Qwen Image 2.1's encoder also gives an empty latent the size of the first reference. */
  latent?: Link
}

export interface Pipe {
  g: Graph
  p: Params
  f: Family
  model: Link
  vae: Link
  cond: Cond
  /** Conditioning for other text (Hires prompt); undefined = not supported. */
  encode?: (prompt: string, negative: string) => Cond
  prefix: string
}

export interface Start {
  latent: Link
  /** Pixel size when known here; undefined when only ComfyUI knows it (a reference's or init image's own shape). */
  size?: { width: number; height: number }
  /** Pixel area (exact or about) — Flux 2's schedule depends on it. */
  area: number
  /** The latent already has the model's own shape (not an empty SD latent). */
  shaped: boolean
  /** From an init image: denoise below 1, and what an inpaint composites back onto. */
  init?: { image: Link; mask?: Link }
}

const batchOf = (p: Params): number => Math.max(1, Math.min(8, Math.round(num(p.batchSize, 1))))
// 0 (or less) = the family's default: a CFG of 0 ignores the prompt entirely, and older settings panels saved it.
const cfgOf = (pipe: { p: Params; f: Family }): number => pipe.f.fixedCfg ?? (num(pipe.p.cfg, pipe.f.cfg) > 0 ? num(pipe.p.cfg, pipe.f.cfg) : pipe.f.cfg)

/** A numeric size with the same area, for a size only ComfyUI knows exactly. */
function approx(start: Pick<Start, 'size' | 'area'>, zoom = 1): { width: number; height: number } {
  if (start.size) return { width: Math.round(start.size.width * zoom), height: Math.round(start.size.height * zoom) }
  const side = Math.round((Math.sqrt(start.area) * zoom) / 16) * 16
  return { width: side, height: side }
}

/** Sigmas for a pass: ComfyUI's schedulers, or Flux 2's own (denoise via the tail of a longer schedule). */
function sigmasFor(g: Graph, model: Link, scheduler: string, steps: number, denoise: number, size: { width: number; height: number }): Link {
  if (scheduler === 'flux2') {
    const total = denoise < 1 ? Math.max(steps, Math.round(steps / Math.max(0.01, denoise))) : steps
    const full = g.add('Flux2Scheduler', { steps: total, width: size.width, height: size.height })
    return total > steps ? out(g.add('SplitSigmas', { sigmas: out(full), step: total - steps }), 1) : out(full)
  }
  return out(g.add('BasicScheduler', { model, scheduler, steps, denoise: Math.min(1, Math.max(0.01, denoise)) }))
}

/**
 * Variation seed, A1111-style: the starting noise is a spherical blend of the seed's and the variation
 * seed's noise (weights cos/sin keep its scale). Built from core nodes: AddNoise on a zero latent of the
 * model's own shape gives each noise in latent space, the difference to a noiseless pass removes the
 * latent format's offset, and the blend starts a pass with noise disabled. Flow models ignore the start
 * latent at sigma 1, so their noise is scaled ×1000 and the pass starts at sigma 0.999 (x = 0.001 · 1000 · noise).
 */
function variationStart(pipe: Pipe, start: Start, sigmas: Link, strength: number, varSeed: number): { latent: Link; sigmas: Link } {
  const { g, f, model, vae } = pipe
  const batch = batchOf(pipe.p)
  const size = approx(start)
  // A zero latent of the model's own shape: the start itself, or a blank picture through the VAE.
  const zero = start.shaped
    ? out(g.add('LatentMultiply', { samples: start.latent, multiplier: 0 }))
    : out(g.add('LatentMultiply', { samples: out(g.add('VAEEncode', { pixels: out(g.add('EmptyImage', { width: size.width, height: size.height, batch_size: batch, color: 0 })), vae })), multiplier: 0 }))
  const scale = f.flow ? out(g.add('ManualSigmas', { sigmas: '1000' })) : sigmas
  const noised = (noise: Link): Link => out(g.add('AddNoise', { model, noise, sigmas: scale, latent_image: zero }))
  const base = noised(out(g.add('DisableNoise', {})))
  const diff = (seed: number): Link => out(g.add('LatentSubtract', { samples1: noised(out(g.add('RandomNoise', { noise_seed: seed }))), samples2: base }))
  const t = (Math.min(1, Math.max(0, strength)) * Math.PI) / 2
  const a = out(g.add('LatentMultiply', { samples: diff(seedOf(pipe.p.seed)), multiplier: Math.round(Math.cos(t) * 1e4) / 1e4 }))
  const b = out(g.add('LatentMultiply', { samples: diff(varSeed), multiplier: Math.round(Math.sin(t) * 1e4) / 1e4 }))
  const mix = out(g.add('LatentAdd', { samples1: out(g.add('LatentAdd', { samples1: a, samples2: b })), samples2: base }))
  return { latent: mix, sigmas: f.flow ? out(g.add('SetFirstSigma', { sigmas, sigma: 0.999 })) : sigmas }
}

interface PassOpts {
  model: Link
  cond: Cond
  latent: Link
  steps: number
  cfg: number
  sampler: string
  scheduler: string
  denoise: number
  size: { width: number; height: number }
  title?: string
  /** Blend the variation seed into the starting noise (first pass of text to image only). */
  variation?: { seed: number; strength: number; start: Start }
}

/** One sampling pass: a plain KSampler when it can be, SamplerCustomAdvanced for Flux 2's schedule and variation seeds. */
function samplePass(pipe: Pipe, o: PassOpts): Link {
  const { g } = pipe
  const seed = seedOf(pipe.p.seed)
  if (o.scheduler !== 'flux2' && !o.variation) {
    return out(g.add('KSampler', { model: o.model, positive: o.cond.positive, negative: o.cond.negative, latent_image: o.latent, seed, steps: o.steps, cfg: o.cfg, sampler_name: o.sampler, scheduler: o.scheduler, denoise: o.denoise }, o.title))
  }
  let sigmas = sigmasFor(g, o.model, o.scheduler, o.steps, o.denoise, o.size)
  let latent = o.latent
  let noise: Link
  if (o.variation) {
    const v = variationStart(pipe, o.variation.start, sigmas, o.variation.strength, o.variation.seed)
    latent = v.latent
    sigmas = v.sigmas
    noise = out(g.add('DisableNoise', {}))
  } else noise = out(g.add('RandomNoise', { noise_seed: seed }))
  const guider = g.add('CFGGuider', { model: o.model, positive: o.cond.positive, negative: o.cond.negative, cfg: o.cfg })
  const sampler = g.add('KSamplerSelect', { sampler_name: o.sampler })
  return out(g.add('SamplerCustomAdvanced', { noise, guider: out(guider), sampler: out(sampler), sigmas, latent_image: latent }, o.title))
}

/** The first pass's settings from the params. */
function firstPass(pipe: Pipe, start: Start, overrides: Partial<PassOpts> = {}): PassOpts {
  const p = pipe.p
  const denoise = start.init ? Math.min(1, Math.max(0.01, num(p.denoise, 0.75))) : 1
  const strength = num(p.variationStrength, 0)
  const varSeed = num(p.variationSeed, -1)
  return {
    model: pipe.model,
    cond: pipe.cond,
    latent: start.latent,
    steps: Math.max(1, Math.round(num(p.steps, pipe.f.steps))),
    cfg: cfgOf(pipe),
    sampler: str(p.sampler, pipe.f.sampler),
    scheduler: str(p.scheduler, pipe.f.scheduler),
    denoise,
    size: approx(start),
    variation: !start.init && strength > 0 ? { seed: varSeed < 0 ? randomSeed() : Math.floor(varSeed), strength, start } : undefined,
    ...overrides
  }
}

/** Empty latent at the params' size, or `shaped` (e.g. Flux 2's own empty latent). */
export function emptyStart(pipe: Pipe, shaped?: (width: number, height: number, batch: number) => Link): Start {
  const { width, height } = baseSize(pipe.p, pipe.f.multiple)
  const batch = batchOf(pipe.p)
  const latent = shaped ? shaped(width, height, batch) : out(pipe.g.add('EmptyLatentImage', { width, height, batch_size: batch }))
  return { latent, size: { width, height }, area: width * height, shaped: !!shaped }
}

/**
 * Image to image: the init image at the params' size (keep its shape at the chosen quality, crop to fill,
 * or stretch), VAE-encoded, repeated for the batch; an inpaint mask (white = redraw, blurred) limits
 * the redraw. Undefined when there's no init image.
 */
export function initStart(pipe: Pipe): Start | undefined {
  const { g, p, f, vae } = pipe
  const name = str(p.initImage)
  if (!name) return undefined
  const batch = batchOf(p)
  const size = baseSize(p, f.multiple)
  const src = out(g.add('LoadImage', { image: name }))
  let image: Link
  // The mask follows the picture's final size: numbers here, or ComfyUI's own for "keep its shape".
  let width: number | Link
  let height: number | Link
  let known: Start['size']
  const mode = str(p.resizeMode, 'image')
  if (mode === 'crop' || mode === 'stretch') {
    image = out(g.add('ImageScale', { image: src, upscale_method: 'lanczos', width: size.width, height: size.height, crop: mode === 'crop' ? 'center' : 'disabled' }))
    width = size.width
    height = size.height
    known = { width: size.width, height: size.height }
  } else {
    const mp = size.custom ? (size.width * size.height) / (1024 * 1024) : num(p.quality, 1)
    image = out(g.add('ImageScaleToTotalPixels', { image: src, upscale_method: 'lanczos', megapixels: Math.round(mp * 100) / 100, resolution_steps: f.multiple }))
    const got = g.add('GetImageSize', { image })
    width = out(got, 0)
    height = out(got, 1)
  }
  let latent: Link = out(g.add('VAEEncode', { pixels: image, vae }))
  if (batch > 1) latent = out(g.add('RepeatLatentBatch', { samples: latent, amount: batch }))
  let mask: Link | undefined
  const maskName = str(p.mask)
  if (maskName) {
    let m: Link = out(g.add('ImageScale', { image: out(g.add('LoadImage', { image: maskName })), upscale_method: 'bilinear', width, height, crop: mode === 'crop' ? 'center' : 'disabled' }))
    const blur = Math.round(num(p.maskBlur, 4))
    if (blur > 0) m = out(g.add('ImageBlur', { image: m, blur_radius: Math.min(31, blur), sigma: Math.min(10, Math.max(0.1, blur / 2)) }))
    mask = out(g.add('ImageToMask', { image: m, channel: 'red' }))
    latent = out(g.add('SetLatentNoiseMask', { samples: latent, mask }))
  }
  return { latent, size: known, area: size.width * size.height, shaped: true, init: { image, mask } }
}

/**
 * Hires. fix: upscale the first pass (in latent space, by resizing the decoded image, or with an upscale
 * model), then redraw it at the hires denoise. Sizes ComfyUI works out itself scale by factor.
 */
function hiresPass(pipe: Pipe, first: Link, start: Start, pass: PassOpts): Link {
  const { g, p, f, vae } = pipe
  if (p.hires !== true || start.init?.mask) return first
  const scale = Math.min(8, Math.max(1, num(p.hiresScale, 2)))
  const tw = Math.max(0, Math.round(num(p.hiresWidth, 0)))
  const th = Math.max(0, Math.round(num(p.hiresHeight, 0)))
  const base = start.size
  // Exact target when the base size is known here (or both sides are given); else scale by factor.
  const target = base ? hiresSize(base, scale, tw, th, f.multiple) : tw > 0 && th > 0 ? hiresSize({ width: tw, height: th }, 1, tw, th, f.multiple) : undefined
  const name = str(p.hiresUpscaler, 'latent')
  const mode = UPSCALERS[name]
  // Latent upscales keep the shape; another shape (or an exact size of an unknown base) goes through pixels with a crop, like A1111.
  const latentOk = !target || (!!base && Math.abs(target.width / target.height - base.width / base.height) < 0.01)
  let latent: Link
  if (mode?.latent && latentOk) {
    const by = target && base ? target.width / base.width : scale
    latent = out(g.add('LatentUpscaleBy', { samples: first, upscale_method: mode.latent, scale_by: Math.round(by * 1000) / 1000 }))
  } else {
    const decoded = out(g.add('VAEDecode', { samples: first, vae }))
    let big: Link
    if (mode) {
      const method = mode.pixel ?? (mode.latent === 'bislerp' ? 'bicubic' : mode.latent!)
      big = target
        ? out(g.add('ImageScale', { image: decoded, upscale_method: method, width: target.width, height: target.height, crop: 'center' }))
        : out(g.add('ImageScaleBy', { image: decoded, upscale_method: method, scale_by: scale }))
    } else {
      // An upscale model (ESRGAN, SwinIR…), then down to the exact size.
      const loader = g.add('UpscaleModelLoader', { model_name: name })
      const up = out(g.add('ImageUpscaleWithModel', { upscale_model: out(loader), image: decoded }))
      big = target
        ? out(g.add('ImageScale', { image: up, upscale_method: 'lanczos', width: target.width, height: target.height, crop: 'center' }))
        : out(g.add('ImageScaleBy', { image: up, upscale_method: 'lanczos', scale_by: Math.round((scale / modelFactor(name)) * 1000) / 1000 }))
    }
    latent = out(g.add('VAEEncode', { pixels: big, vae }))
  }
  const hp = str(p.hiresPrompt).trim()
  const hn = str(p.hiresNegative).trim()
  const cond = (hp || hn) && pipe.encode ? pipe.encode(hp || str(p.prompt), hn || str(p.negative)) : pass.cond
  const size = target ?? approx(start, scale)
  const hs = Math.round(num(p.hiresSteps, 0))
  const hSampler = str(p.hiresSampler, 'same')
  const hScheduler = str(p.hiresScheduler, 'same')
  const hCfg = num(p.hiresCfg, 0)
  return samplePass(pipe, {
    ...pass,
    cond,
    latent,
    steps: hs > 0 ? hs : pass.steps,
    denoise: Math.min(1, Math.max(0.01, num(p.hiresDenoise, f.hiresDenoise))),
    sampler: hSampler && hSampler !== 'same' ? hSampler : pass.sampler,
    scheduler: hScheduler && hScheduler !== 'same' ? hScheduler : pass.scheduler,
    cfg: f.fixedCfg ?? (hCfg > 0 ? hCfg : pass.cfg),
    size,
    title: 'Hires. fix',
    variation: undefined
  })
}

/** Decode, put an inpaint back onto the untouched picture, save. */
function finish(pipe: Pipe, samples: Link, start: Start): void {
  const { g, p, vae } = pipe
  let image: Link = out(g.add('VAEDecode', { samples, vae }))
  const init = start.init
  if (init?.mask && p.hires !== true) {
    const batch = batchOf(p)
    const dest = batch > 1 ? out(g.add('RepeatImageBatch', { image: init.image, amount: batch })) : init.image
    image = out(g.add('ImageCompositeMasked', { destination: dest, source: image, x: 0, y: 0, resize_source: false, mask: init.mask }))
  }
  saveImage(g, image, pipe.prefix)
  prune(g)
}

/** Drop nodes nothing saved depends on (e.g. the empty latent a variation start replaced), so the graph reads cleanly. */
export function prune(g: Graph): void {
  const keep = new Set<string>()
  const visit = (id: string): void => {
    if (keep.has(id) || !g.nodes[id]) return
    keep.add(id)
    for (const v of Object.values(g.nodes[id].inputs)) if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'number') visit(v[0])
  }
  for (const [id, n] of Object.entries(g.nodes)) if (n.class_type.startsWith('Save')) visit(id)
  for (const id of Object.keys(g.nodes)) if (!keep.has(id)) delete g.nodes[id]
}

/** The whole image pipeline after the model and prompts are set up. */
export function render(pipe: Pipe, start: Start, pass?: Partial<PassOpts>): Graph {
  const first = firstPass(pipe, start, pass)
  const sampled = samplePass(pipe, first)
  finish(pipe, hiresPass(pipe, sampled, start, first), start)
  return pipe.g
}

// ─── Families ────────────────────────────────────────────────────────────────

const KREA2: Family = {
  flow: true, multiple: 16, steps: 8, cfg: 1, sampler: 'euler', scheduler: 'simple', hiresDenoise: 0.45, negative: '', negativeOnlyWithCfg: true,
  cfgHelp: 'Turbo is distilled: keep 1. Non-turbo Krea 2 finetunes want about 3–4 with 28+ steps.'
}
const QWEN: Family = {
  flow: true, multiple: 32, steps: 25, cfg: 1, sampler: 'euler', scheduler: 'simple', hiresDenoise: 0.45, negative: '', negativeOnlyWithCfg: true,
  cfgHelp: '1 is fastest; 2.5–4 makes the negative prompt count (slower).'
}
const KLEIN: Family = {
  flow: true, multiple: 16, steps: 4, maxSteps: 60, cfg: 1, sampler: 'euler', scheduler: 'flux2', flux2: true, hiresDenoise: 0.45, negative: '', negativeOnlyWithCfg: true,
  cfgHelp: 'Klein is distilled: keep 1. Klein Base models want about 4–5 with 30+ steps.'
}
const KONTEXT: Family = { flow: true, multiple: 16, steps: 20, cfg: 1, fixedCfg: 1, sampler: 'euler', scheduler: 'simple', hiresDenoise: 0.4 }
const ANIMA: Family = {
  flow: true, multiple: 16, steps: 30, cfg: 4, sampler: 'euler', scheduler: 'simple', hiresDenoise: 0.5,
  negative: 'worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia'
}
const SDXL: Family = {
  flow: false, multiple: 8, steps: 28, cfg: 5.5, sampler: 'euler_ancestral', scheduler: 'normal', hiresDenoise: 0.55,
  negative: 'lowres, bad anatomy, bad hands, worst quality, low quality, jpeg artifacts, watermark'
}

/** Real negative conditioning above CFG 1 (else zeroed, which is free). */
export function negativeFor(g: Graph, pipe: { p: Params; f: Family }, encode: (text: string) => Link, positive: Link, text?: string): Link {
  const t = (text ?? str(pipe.p.negative)).trim()
  return cfgOf(pipe) !== 1 && t ? encode(t) : out(g.add('ConditioningZeroOut', { conditioning: positive }))
}

const krea2: RecipeDef = {
  id: 'krea2-t2i',
  name: 'Krea 2 Turbo',
  kind: 'image',
  mode: 'text',
  family: 'Krea 2',
  baseModelMatch: RECIPE_BASES['krea2-t2i'],
  refs: { syntax: 'none' },
  description: 'Fast, aesthetic text-to-image in 8 steps. Great default for scenes and portraits.',
  estSeconds: 12,
  params: [
    P.prompt(),
    ...negativeParam(KREA2),
    P.aspect('3:4'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(KREA2),
    ...sizeParams(KREA2),
    ...hiresParams(KREA2),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Krea 2 model', match: KREA2_FILE },
    { folder: 'text_encoders', label: 'Qwen3-VL 4B encoder', name: 'qwen3vl_4b_fp8_scaled.safetensors' },
    { folder: 'vae', label: 'Qwen Image VAE', name: 'qwen_image_vae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(krea2.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/krea2.*turbo/i, KREA2_FILE], 'krea2_turbo_int8_convrot.safetensors'), weight_dtype: 'default' })
    const model = withLora(g, out(unet), p)
    const clip = g.add('CLIPLoader', { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'krea2', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_vae.safetensors' }))
    const text = (t: string): Link => out(g.add('CLIPTextEncode', { clip: out(clip), text: t }))
    const encode = (pos: string, neg: string): Cond => {
      const positive = text(pos)
      return { positive, negative: negativeFor(g, { p, f: KREA2 }, text, positive, neg) }
    }
    const pipe: Pipe = { g, p, f: KREA2, model, vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: 'krea2' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe))
  }
}

/**
 * The Qwen Image 2.1 file a job runs: the one chosen, else the base model, else any other Qwen Image 2.1 build (a Turbo
 * one when that's all there is). A Turbo file runs at its 8 steps while Sampling steps is left at the default.
 */
function qwenModel(m: Models, p: Params, raw: Params): string {
  const name = pick(m, 'diffusion_models', p.model, [QWEN21_BASE_FILE, QWEN21_FILE], 'qwen_image_2.1_int8_convrot.safetensors')
  if (isQwenTurbo(name) && (raw.steps === undefined || num(raw.steps, QWEN.steps) === QWEN.steps)) p.steps = QWEN_TURBO_STEPS
  return name
}

const QWEN_MODEL_HELP = 'Qwen Image 2.1, or Qwen Image 2.1 Turbo (runs in 8 steps while Sampling steps stays at its default).'

/** Qwen Image 2.1's encoder takes the prompt, the negative and any references in one node (file names, or pictures already in the graph). */
function qwenEncoder(g: Graph, clip: string, vae: Link, images: (string | Link)[]): (pos: string, neg: string) => Cond {
  const loaded = images.slice(0, 10).map((x) => (typeof x === 'string' ? out(g.add('LoadImage', { image: x })) : x))
  return (pos, neg) => {
    const inputs: Record<string, unknown> = { clip: out(clip), vae, prompt: pos, negative_prompt: neg, resolution: 1024 }
    loaded.forEach((img, i) => {
      inputs[`images.image_${i + 1}`] = img
    })
    const enc = g.add('TextEncodeQwenImage21', inputs)
    return { positive: out(enc, 0), negative: out(enc, 1), latent: out(enc, 2) }
  }
}

const qwenT2i: RecipeDef = {
  id: 'qwen21-t2i',
  name: 'Qwen Image 2.1',
  kind: 'image',
  mode: 'text',
  family: 'Qwen Image',
  baseModelMatch: RECIPE_BASES['qwen21-t2i'],
  refs: { syntax: 'none' },
  description: 'Precise prompt following and crisp text rendering, native up to 2K.',
  estSeconds: 45,
  params: [
    P.prompt(),
    // It reads no layout, but letters well: boxes go into its prompt as sentences (where, what, the exact words).
    layoutParam('prose', 'Where things and words go — put in words in the prompt (this model reads no boxes, but letters well).'),
    ...negativeParam(QWEN),
    P.aspect('1:1'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models', 'Model', QWEN_MODEL_HELP),
    P.loras(),
    ...samplingParams(QWEN),
    ...sizeParams(QWEN),
    ...hiresParams(QWEN),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Qwen Image 2.1 (or 2.1 Turbo)', match: QWEN21_FILE },
    { folder: 'text_encoders', label: 'Qwen3-VL 8B encoder', name: 'qwen3vl_8b_int8_convrot.safetensors' },
    { folder: 'vae', label: 'Qwen Image 2.1 VAE', name: 'qwen_image_2.1_vae_bf16.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(qwenT2i.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: qwenModel(m, p, raw), weight_dtype: 'default' })
    const clip = g.add('CLIPLoader', { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' }))
    const encode = qwenEncoder(g, clip, vae, [])
    const pipe: Pipe = { g, p, f: QWEN, model: withLora(g, out(unet), p), vae, cond: encode(proseLayout(str(p.prompt), normalizeBoxes(p.boxes)), str(p.negative)), encode, prefix: 'qwen21' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe))
  }
}

const qwenEdit: RecipeDef = {
  id: 'qwen21-edit',
  name: 'Qwen Image 2.1 Edit',
  kind: 'image',
  mode: 'reference',
  family: 'Qwen Image',
  baseModelMatch: RECIPE_BASES['qwen21-edit'],
  refs: { syntax: 'qwen' },
  description: 'Edit or re-stage images with up to 10 references. Refer to them as @image1, @image2… Best for character-consistent shots.',
  estSeconds: 55,
  params: [
    P.prompt('Refer to references as @image1, @image2, … (type @ to pick one)'),
    { key: 'images', label: 'Reference images', type: 'images', maxItems: 10, required: true },
    layoutParam('edit', 'Boxes on the first picture: say what changes in each — only those parts change.'),
    ...negativeParam(QWEN),
    { key: 'sizeFrom', label: 'Output size', type: 'select', default: 'aspect', options: [{ value: 'aspect', label: 'Use aspect ratio' }, { value: 'reference', label: 'Match first reference' }] },
    { ...P.aspect('3:4'), showIf: { key: 'sizeFrom', is: ['aspect'] } },
    { ...P.quality(1, IMAGE_QUALITY), showIf: { key: 'sizeFrom', is: ['aspect'] } },
    P.model('diffusion_models', 'Model', QWEN_MODEL_HELP),
    P.loras(),
    ...samplingParams(QWEN),
    ...sizeParams(QWEN, 'Leave on Auto to follow the aspect ratio and quality.', { key: 'sizeFrom', is: ['aspect'] }),
    ...hiresParams(QWEN)
  ],
  requires: qwenT2i.requires,
  build(raw, m) {
    const p = withDefaults(qwenEdit.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: qwenModel(m, p, raw), weight_dtype: 'default' })
    const cached = g.add('QwenImage21Cache', { model: withLora(g, out(unet), p), device: 'auto', dtype: 'default' })
    const clip = g.add('CLIPLoader', { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' }))
    const images = list(p.images)
    // Boxes: outlined on the first picture in their colours, the instruction naming each; only their insides are put back.
    const boxes = usableBoxes(normalizeBoxes(p.boxes)).slice(0, MAX_EDIT_BOXES)
    const firstSize = Array.isArray(p.imagesSizes) ? (p.imagesSizes[0] as [number, number] | null | undefined) : undefined
    const marks = boxes.length && images[0] && firstSize ? markBoxes(g, out(g.add('LoadImage', { image: images[0] })), boxes, { width: firstSize[0], height: firstSize[1] }) : undefined
    const encode = qwenEncoder(g, clip, vae, marks ? [marks.marked, ...images.slice(1)] : images)
    const prompt = boxes.length ? editInstruction(str(p.prompt), boxes, 'The first picture (<image1>)') : str(p.prompt)
    const cond = encode(prompt, str(p.negative))
    const pipe: Pipe = { g, p, f: QWEN, model: out(cached), vae, cond, encode, prefix: 'qwen21-edit' }
    let start: Start
    if ((str(p.sizeFrom) === 'reference' || marks) && cond.latent) {
      const batch = batchOf(p)
      const latent = batch > 1 ? out(g.add('RepeatLatentBatch', { samples: cond.latent, amount: batch })) : cond.latent
      // The first reference at about 1 MP (the encoder's resolution 1024); ComfyUI knows the exact size.
      start = { latent, area: 1024 * 1024, shaped: true }
    } else start = emptyStart(pipe)
    if (!marks) return render(pipe, start)
    const first = firstPass(pipe, start)
    finishOnto(pipe, hiresPass(pipe, samplePass(pipe, first), start, first), marks.original, marks.inside)
    return g
  }
}

/**
 * Boxes outlined on a picture for an editor, each in its colour — the outline sits just outside the box, so what's in it
 * stays as it was — and a soft mask of the boxes' insides (what the result puts back onto the untouched picture).
 * Core nodes only: rectangles are SolidMasks composited into place, the colour an EmptyImage through the ring's mask.
 */
function markBoxes(g: Graph, image: Link, boxes: LayoutBox[], size: { width: number; height: number }): { marked: Link; inside: Link; original: Link } {
  const W = Math.max(1, Math.round(size.width))
  const H = Math.max(1, Math.round(size.height))
  const t = Math.max(3, Math.round(Math.min(W, H) / 170))
  const rect = (x: number, y: number, w: number, h: number, onto: Link, op: 'add' | 'subtract'): Link =>
    out(g.add('MaskComposite', { destination: onto, source: out(g.add('SolidMask', { value: 1, width: Math.max(1, w), height: Math.max(1, h) })), x: Math.max(0, x), y: Math.max(0, y), operation: op }))
  const blank = (): Link => out(g.add('SolidMask', { value: 0, width: W, height: H }))
  let marked = image
  let inside = blank()
  boxes.forEach((b, i) => {
    const x = Math.floor(b.x * W)
    const y = Math.floor(b.y * H)
    const w = Math.ceil(b.w * W)
    const h = Math.ceil(b.h * H)
    const ring = rect(x, y, w, h, rect(x - t, y - t, w + 2 * t, h + 2 * t, blank(), 'add'), 'subtract')
    const colour = out(g.add('EmptyImage', { width: W, height: H, batch_size: 1, color: colorInt(boxColor(i)) }))
    marked = out(g.add('ImageCompositeMasked', { destination: marked, source: colour, x: 0, y: 0, resize_source: false, mask: ring }, `Outlining box ${i + 1}`))
    inside = rect(x, y, w, h, inside, 'add')
  })
  // a soft edge just inside the boxes, so the edit blends into the picture around it
  const soft = Math.min(31, Math.max(1, t * 2))
  const shrunk = out(g.add('GrowMask', { mask: inside, expand: -Math.max(1, Math.round(t / 2)), tapered_corners: true }))
  const blurred = out(g.add('ImageBlur', { image: out(g.add('MaskToImage', { mask: shrunk })), blur_radius: soft, sigma: Math.min(10, Math.max(0.1, soft / 2)) }))
  return { marked, inside: out(g.add('ImageToMask', { image: blurred, channel: 'red' })), original: image }
}

/** Decode and put the result back onto the untouched picture inside `mask` only (boxed edits), then save. */
function finishOnto(pipe: Pipe, samples: Link, original: Link, mask: Link): void {
  const { g, p, vae } = pipe
  const decoded = out(g.add('VAEDecode', { samples, vae }))
  const batch = batchOf(p)
  const dest = batch > 1 ? out(g.add('RepeatImageBatch', { image: original, amount: batch })) : original
  saveImage(g, out(g.add('ImageCompositeMasked', { destination: dest, source: decoded, x: 0, y: 0, resize_source: true, mask }, 'Putting the boxes back')), pipe.prefix)
  prune(g)
}

const klein: RecipeDef = {
  id: 'flux2-klein',
  name: 'Flux 2 Klein',
  kind: 'image',
  mode: 'reference',
  family: 'Flux 2',
  baseModelMatch: RECIPE_BASES['flux2-klein'],
  refs: { syntax: 'flux2' },
  description: 'Sub-10-second generation and editing in 4 steps. Add references to edit or keep a character on-model.',
  estSeconds: 8,
  params: [
    P.prompt('With references: “put the character from @image1 in a rainy alley at night”'),
    layoutParam('prose', 'Where things and words go — put in words in the prompt (this model reads no boxes, but letters well).'),
    { key: 'images', label: 'References (optional)', type: 'images', maxItems: 4 },
    ...negativeParam(KLEIN),
    P.aspect('3:4'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(KLEIN),
    ...sizeParams(KLEIN),
    ...hiresParams(KLEIN),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Flux 2 Klein', match: KLEIN4B_FILE },
    { folder: 'text_encoders', label: 'Qwen3 4B encoder', name: 'qwen_3_4b.safetensors' },
    { folder: 'vae', label: 'Flux 2 VAE', name: 'flux2-vae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(klein.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [KLEIN4B_FILE], 'flux-2-klein-4b.safetensors'), weight_dtype: 'default' })
    const model = withLora(g, out(unet), p)
    const clip = g.add('CLIPLoader', { clip_name: 'qwen_3_4b.safetensors', type: 'flux2', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'flux2-vae.safetensors' }))
    const refs = list(p.images)
      .slice(0, 4)
      .map((name) => {
        const img = g.add('LoadImage', { image: name })
        const scaled = g.add('ImageScaleToTotalPixels', { image: out(img), upscale_method: 'nearest-exact', megapixels: 1, resolution_steps: 1 })
        return out(g.add('VAEEncode', { pixels: out(scaled), vae }))
      })
    const withRefs = (c: Link): Link => refs.reduce<Link>((acc, lat) => out(g.add('ReferenceLatent', { conditioning: acc, latent: lat })), c)
    const text = (t: string): Link => out(g.add('CLIPTextEncode', { clip: out(clip), text: t }))
    const encode = (pos: string, neg: string): Cond => {
      const positive = text(pos)
      return { positive: withRefs(positive), negative: withRefs(negativeFor(g, { p, f: KLEIN }, text, positive, neg)) }
    }
    const pipe: Pipe = { g, p, f: KLEIN, model, vae, cond: encode(proseLayout(str(p.prompt), normalizeBoxes(p.boxes)), str(p.negative)), encode, prefix: 'flux2-klein' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe, (width, height, batch) => out(g.add('EmptyFlux2LatentImage', { width, height, batch_size: batch }))))
  }
}

const kontext: RecipeDef = {
  id: 'flux-kontext',
  name: 'Flux Kontext',
  kind: 'image',
  mode: 'image-edit',
  family: 'Flux 1',
  baseModelMatch: RECIPE_BASES['flux-kontext'],
  refs: { syntax: 'kontext' },
  description: 'Instruction-based editing that keeps characters and style intact. One or two input images.',
  estSeconds: 40,
  params: [
    P.prompt('“Change the jacket to red leather, keep everything else”'),
    { key: 'images', label: 'Input images', type: 'images', maxItems: 2, required: true },
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(KONTEXT, [adv({ key: 'guidance', label: 'Guidance', type: 'number', default: 2.5, min: 1, max: 6, step: 0.1, group: 'sampling', help: 'Kontext is guidance-distilled: this replaces CFG.' })]),
    ...sizeParams(KONTEXT, 'Auto matches the input image.'),
    ...hiresParams(KONTEXT)
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Flux Kontext dev', match: /kontext/i },
    { folder: 'text_encoders', label: 'CLIP-L', name: 'clip_l.safetensors' },
    { folder: 'text_encoders', label: 'T5-XXL', match: /t5xxl/i },
    { folder: 'vae', label: 'Flux VAE (ae)', name: 'ae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(kontext.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/kontext/i], 'flux1-dev-kontext_fp8_scaled.safetensors'), weight_dtype: 'default' })
    const clip = g.add('DualCLIPLoader', { clip_name1: 'clip_l.safetensors', clip_name2: pick(m, 'text_encoders', undefined, [/t5xxl/i], 't5xxl_fp8_e4m3fn_scaled.safetensors'), type: 'flux', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'ae.safetensors' }))
    const imgs = list(p.images)
    const a = g.add('LoadImage', { image: imgs[0] })
    let src: Link = out(a)
    if (imgs[1]) {
      const b = g.add('LoadImage', { image: imgs[1] })
      src = out(g.add('ImageStitch', { image1: out(a), image2: out(b), direction: 'right', match_image_size: true, spacing_width: 0, spacing_color: 'white' }))
    }
    const scaled = g.add('FluxKontextImageScale', { image: src })
    const lat = out(g.add('VAEEncode', { pixels: out(scaled), vae }))
    const encode = (pos: string): Cond => {
      const text = g.add('CLIPTextEncode', { clip: out(clip), text: pos })
      const ref = g.add('ReferenceLatent', { conditioning: out(text), latent: lat })
      return { positive: out(g.add('FluxGuidance', { conditioning: out(ref), guidance: num(p.guidance, 2.5) })), negative: out(g.add('ConditioningZeroOut', { conditioning: out(text) })) }
    }
    const pipe: Pipe = { g, p, f: KONTEXT, model: withLora(g, out(unet), p), vae, cond: encode(str(p.prompt)), encode, prefix: 'kontext' }
    const custom = num(p.width, 0) > 0 && num(p.height, 0) > 0
    let start: Start
    if (custom) start = emptyStart(pipe)
    else {
      const batch = batchOf(p)
      // The input at one of Kontext's preferred resolutions (about 1 MP); ComfyUI knows which.
      start = { latent: batch > 1 ? out(g.add('RepeatLatentBatch', { samples: lat, amount: batch })) : lat, area: 1024 * 1024, shaped: true }
    }
    return render(pipe, start)
  }
}

const anima: RecipeDef = {
  id: 'anima-t2i',
  name: 'Anima',
  kind: 'image',
  mode: 'text',
  family: 'Anima',
  baseModelMatch: RECIPE_BASES['anima-t2i'],
  refs: { syntax: 'none' },
  description: 'Anime and illustration specialist. Tag-style or natural prompts both work.',
  estSeconds: 25,
  params: [
    P.prompt(),
    ...negativeParam(ANIMA),
    P.aspect('3:4'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(ANIMA, [adv({ key: 'turbo', label: 'Turbo LoRA (8 steps)', type: 'bool', default: false, group: 'sampling', help: 'Uses anima-turbo: 8 steps at CFG 1, whatever is set above.' })]),
    ...sizeParams(ANIMA),
    ...hiresParams(ANIMA),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Anima model', match: /anima/i },
    { folder: 'text_encoders', label: 'Qwen3 0.6B encoder', name: 'qwen_3_06b_base.safetensors' },
    { folder: 'vae', label: 'Qwen Image VAE', name: 'qwen_image_vae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(anima.params, raw)
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', p.model, [/^anima-base/i, /anima/i], 'anima-base-v1.0.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    let model: Link = out(unet)
    const turbo = p.turbo === true && (m.loras ?? []).some((l) => /anima-turbo/i.test(l))
    if (turbo) {
      const tl = (m.loras ?? []).find((l) => /anima-turbo/i.test(l))!
      model = out(g.add('LoraLoaderModelOnly', { model, lora_name: tl, strength_model: 1 }))
    }
    model = withLora(g, model, p)
    // Fine-tunes that ship their own text encoder (e.g. waiANIMA) pair with it.
    const pairedTe = (m.text_encoders ?? []).find((t) => t.replace(/_txt\.safetensors$/, '') === unetName.replace(/\.safetensors$/, ''))
    const clip = g.add('CLIPLoader', { clip_name: pairedTe ?? 'qwen_3_06b_base.safetensors', type: 'stable_diffusion', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_vae.safetensors' }))
    const text = (t: string): Link => out(g.add('CLIPTextEncode', { clip: out(clip), text: t }))
    const encode = (pos: string, neg: string): Cond => ({ positive: text(pos), negative: text(neg) })
    const f: Family = turbo ? { ...ANIMA, fixedCfg: 1 } : ANIMA
    const pipe: Pipe = { g, p, f, model, vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: 'anima' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe), turbo ? { steps: 8 } : {})
  }
}

const sdxl: RecipeDef = {
  id: 'sdxl-checkpoint',
  name: 'SDXL / Illustrious',
  kind: 'image',
  mode: 'text',
  family: 'SDXL',
  baseModelMatch: RECIPE_BASES['sdxl-checkpoint'],
  refs: { syntax: 'none' },
  description: 'Classic checkpoint pipeline for SDXL, Pony and Illustrious models with LoRA support.',
  estSeconds: 15,
  params: [
    P.prompt(),
    ...negativeParam(SDXL),
    P.aspect('3:4'),
    P.quality(1, IMAGE_QUALITY.slice(0, 3)),
    { key: 'model', label: 'Checkpoint', type: 'model', folder: 'checkpoints' },
    P.loras(),
    ...samplingParams(SDXL),
    ...sizeParams(SDXL),
    ...hiresParams(SDXL),
    adv({ key: 'refine', label: 'Refiner', type: 'bool', default: false, group: 'refiner', groupToggle: true, help: 'Hand the last steps to a second checkpoint (e.g. the SDXL refiner).' }),
    adv({ key: 'refinerModel', label: 'Refiner checkpoint', type: 'model', folder: 'checkpoints', group: 'refiner', placeholder: 'Choose a checkpoint' }),
    adv({ key: 'refinerSwitch', label: 'Switch at', type: 'number', default: 0.8, min: 0.1, max: 0.95, step: 0.01, group: 'refiner', help: 'Share of the steps the base model runs.' }),
    ...img2imgParams(),
    adv({ key: 'clipSkip', label: 'CLIP skip', type: 'int', default: 2, min: 1, max: 12, group: 'advanced', help: 'SDXL always reads the penultimate layer, so 1 and 2 are the same (as in A1111) — what Pony and Illustrious expect. Higher skips more.' }),
    adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'From the checkpoint', help: 'Override the checkpoint’s baked-in VAE (e.g. an fp16-fixed SDXL VAE).' })
  ],
  requires: [{ folder: 'checkpoints', label: 'SDXL checkpoint', match: NOT_AUDIO_CKPT, anyFile: true }],
  build(raw, m) {
    const p = withDefaults(sdxl.params, raw)
    const g = new Graph()
    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: pick(m, 'checkpoints', p.model, [/illustrious/i, NOT_AUDIO_CKPT], '') })
    let model: Link = out(ck, 0)
    let clip: Link = out(ck, 1)
    // SDXL LoRAs patch the text encoder too.
    for (const lr of loraStack(p)) {
      if (lr.strength === 0) continue
      const l = g.add('LoraLoader', { model, clip, lora_name: lr.name, strength_model: lr.strength, strength_clip: lr.strength })
      model = out(l, 0)
      clip = out(l, 1)
    }
    // SDXL's encoders already stop at the penultimate layer; ComfyUI's last CLIP-G layer (skip 1) has no final
    // norm and renders black, so 1 means the standard 2 here, like A1111 ignoring CLIP skip for SDXL.
    const skip = Math.round(num(p.clipSkip, 2))
    const clipFor = (c: Link): Link => (skip > 2 ? out(g.add('CLIPSetLastLayer', { clip: c, stop_at_clip_layer: -Math.min(24, skip) })) : c)
    clip = clipFor(clip)
    const vaeName = str(p.vae)
    const vae: Link = vaeName ? out(g.add('VAELoader', { vae_name: vaeName })) : out(ck, 2)
    const encode = (pos: string, neg: string): Cond => ({ positive: out(g.add('CLIPTextEncode', { clip, text: pos })), negative: out(g.add('CLIPTextEncode', { clip, text: neg })) })
    const pipe: Pipe = { g, p, f: SDXL, model, vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: 'sdxl' }
    const start = initStart(pipe) ?? emptyStart(pipe)
    const refinerName = p.refine === true ? str(p.refinerModel) : ''
    if (!refinerName) return render(pipe, start)
    // Refiner: the base model runs the first share of the schedule, the refiner finishes it (noise off).
    const first = firstPass(pipe, start)
    const sigmas = sigmasFor(g, model, first.scheduler, first.steps, first.denoise, first.size)
    const at = Math.min(first.steps - 1, Math.max(1, Math.round(first.steps * num(p.refinerSwitch, 0.8))))
    const split = g.add('SplitSigmas', { sigmas, step: at })
    let latent = first.latent
    let noise: Link
    let high: Link = out(split, 0)
    if (first.variation) {
      const v = variationStart(pipe, start, sigmas, first.variation.strength, first.variation.seed)
      latent = v.latent
      high = out(split, 0)
      noise = out(g.add('DisableNoise', {}))
    } else noise = out(g.add('RandomNoise', { noise_seed: seedOf(p.seed) }))
    const sampler = out(g.add('KSamplerSelect', { sampler_name: first.sampler }))
    const baseGuider = g.add('CFGGuider', { model, positive: pipe.cond.positive, negative: pipe.cond.negative, cfg: first.cfg })
    const based = g.add('SamplerCustomAdvanced', { noise, guider: out(baseGuider), sampler, sigmas: high, latent_image: latent })
    const rk = g.add('CheckpointLoaderSimple', { ckpt_name: refinerName })
    const rclip = clipFor(out(rk, 1))
    const rpos = g.add('CLIPTextEncode', { clip: rclip, text: str(p.prompt) })
    const rneg = g.add('CLIPTextEncode', { clip: rclip, text: str(p.negative) })
    const refGuider = g.add('CFGGuider', { model: out(rk, 0), positive: out(rpos), negative: out(rneg), cfg: first.cfg })
    const refined = g.add('SamplerCustomAdvanced', { noise: out(g.add('DisableNoise', {})), guider: out(refGuider), sampler, sigmas: out(split, 1), latent_image: out(based, 0) }, 'Refiner')
    finish(pipe, hiresPass(pipe, out(refined, 0), start, first), start)
    return g
  }
}

// ─── Layout models (MOSS-Image, Ideogram 4) ──────────────────────────────────
// Text-to-image models that read where things go: boxes drawn in Stitch (`@shared/layout`) become their own JSON
// prompt — MOSS-Image's layout (pixels, centred), Ideogram 4's caption (0–1000) — at build time.

/** Boxes drawn on the picture, each with what goes there (`@shared/layout LayoutBox[]`). */
function layoutParam(mode: LayoutMode, help: string): ParamSpec {
  return { key: 'boxes', label: 'Layout boxes', type: 'layout', layout: mode, default: [], ...(mode === 'edit' ? { source: 'images' } : {}), help }
}

const MOSS: Family = {
  flow: true, multiple: 16, steps: 25, cfg: 2.5, sampler: 'er_sde', scheduler: 'simple', hiresDenoise: 0.45,
  negative: 'worst quality, bad anatomy, watermark, jpeg artifact',
  cfgHelp: 'The templates run 2.5 for speed; the official setting is 3 with 50 steps.'
}
const MOSS_FILE = /moss[_-]?image/i

const mossImage: RecipeDef = {
  id: 'moss-image',
  name: 'MOSS-Image',
  kind: 'image',
  mode: 'text',
  family: 'MOSS-Image',
  baseModelMatch: RECIPE_BASES['moss-image'],
  refs: { syntax: 'none' },
  description: 'OpenMOSS’s 5B model: long prompts, Chinese and English text, and layout boxes — draw where things and words go.',
  estSeconds: 40,
  params: [
    P.prompt('The whole picture; boxes say what goes where.'),
    layoutParam('moss', 'Draw where things and text go, each with what it is.'),
    ...negativeParam(MOSS),
    P.aspect('1:1'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models', 'Model', 'MOSS-Image SFT (the one to use) or Base (for fine-tuning).'),
    P.loras(),
    adv({ key: 'slg', label: 'Skip layer guidance', type: 'bool', default: true, group: 'sampling', help: 'MOSS-Image’s own guidance trick (layer 22 on the negative side): cleaner structure.' }),
    ...samplingParams(MOSS),
    ...sizeParams(MOSS),
    ...hiresParams(MOSS),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'MOSS-Image model', match: MOSS_FILE },
    { folder: 'text_encoders', label: 'Qwen3.5 9B encoder', match: /qwen3\.5_9b/i },
    { folder: 'vae', label: 'Flux 2 VAE', match: /flux2-vae/i },
    { folder: '__nodes', label: 'MOSS-Image support (ComfyUI 0.42 or newer)', match: /^MOSSImageLayoutPrompt$/ }
  ],
  build(raw, m) {
    const p = withDefaults(mossImage.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/moss[_-]?image.*sft.*int8/i, /moss[_-]?image.*sft/i, MOSS_FILE], 'moss_image_sft_int8_convrot.safetensors'), weight_dtype: 'default' })
    let model = withLora(g, out(unet), p)
    if (p.slg !== false) model = out(g.add('SkipLayerGuidanceDiTSimple', { model, double_layers: '', single_layers: '22', start_percent: 0, end_percent: 0.5 }))
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/qwen3\.5_9b.*w4a8/i, /qwen3\.5_9b.*int8/i, /qwen3\.5_9b/i], 'qwen3.5_9b_w4a8_gptq.safetensors'), type: 'moss_image', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/flux2-vae_small/i, /flux2-vae/i], 'flux2-vae_small.safetensors') }))
    const text = (t: string): Link => out(g.add('CLIPTextEncode', { clip: out(clip), text: t }))
    const encode = (pos: string, neg: string): Cond => {
      const positive = text(pos)
      return { positive, negative: negativeFor(g, { p, f: MOSS }, text, positive, neg) }
    }
    const { width, height } = baseSize(p, MOSS.multiple)
    const prompt = mossLayoutPrompt(str(p.prompt), normalizeBoxes(p.boxes), width, height)
    const pipe: Pipe = { g, p, f: MOSS, model, vae, cond: encode(prompt, str(p.negative)), encode, prefix: 'moss-image' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe, (w, h, batch) => out(g.add('EmptyFlux2LatentImage', { width: w, height: h, batch_size: batch }))))
  }
}

/** Ideogram 4's sampler presets (its own: steps, mu, std). */
const IDEOGRAM_PRESETS: Record<string, { steps: number; mu: number; std: number }> = {
  turbo: { steps: 12, mu: 0.5, std: 1.75 },
  default: { steps: 20, mu: 0, std: 1.75 },
  quality: { steps: 48, mu: 0, std: 1.5 }
}
const IDEOGRAM_FILE = /ideogram[_-]?4(?!.*uncond)/i
const IDEOGRAM_UNCOND = /ideogram[_-]?4.*uncond/i
const IDEOGRAM_MEDIUMS = ['photograph', 'illustration', 'painting', '3d_render', 'graphic_design', 'anime', 'comic', 'pixel_art', 'watercolor', 'sketch']

const ideogram4: RecipeDef = {
  id: 'ideogram4',
  name: 'Ideogram 4',
  kind: 'image',
  mode: 'text',
  family: 'Ideogram 4',
  baseModelMatch: RECIPE_BASES['ideogram4'],
  refs: { syntax: 'none' },
  description: 'Ideogram’s open 9.3B model (non-commercial licence): the best text and design of the open models, with layout boxes and colour palettes, up to 2K.',
  estSeconds: 60,
  params: [
    P.prompt('What the picture is — or a full Ideogram 4 JSON caption.'),
    layoutParam('ideogram', 'Draw where things and text go, each with what it is (and its colours).'),
    P.aspect('1:1'),
    P.quality(1, IMAGE_QUALITY),
    { key: 'preset', label: 'Speed', type: 'select', default: 'default', options: [{ value: 'turbo', label: 'Turbo · 12 steps' }, { value: 'default', label: 'Default · 20 steps' }, { value: 'quality', label: 'Quality · 48 steps' }] },
    { key: 'medium', label: 'Medium', type: 'select', default: '', options: [{ value: '', label: 'Let the prompt say' }, ...IDEOGRAM_MEDIUMS.map((v) => ({ value: v, label: v.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) }))], group: 'style', help: 'With a medium, the style block below is sent too.' },
    { key: 'look', label: 'Camera / art style', type: 'text', default: '', group: 'style', showIf: { key: 'medium', truthy: true }, help: 'Photographs: lens and camera (“85mm, f/1.8, shallow depth of field”); else the art style.' },
    { key: 'aesthetics', label: 'Aesthetics', type: 'text', default: '', group: 'style', showIf: { key: 'medium', truthy: true } },
    { key: 'lighting', label: 'Lighting', type: 'text', default: '', group: 'style', showIf: { key: 'medium', truthy: true } },
    { key: 'palette', label: 'Colour palette', type: 'text', default: '', group: 'style', help: 'Up to 16 hex colours (#1B1B2F, #E43F5A…) that steer the picture’s colours.' },
    { key: 'background', label: 'Background', type: 'text', default: '', group: 'style', help: 'What’s behind everything (empty = the prompt).' },
    P.model('diffusion_models', 'Model', 'int8 (any NVIDIA card), fp8, or nvfp4 for RTX 50-series cards.'),
    adv({ key: 'cfg', label: 'Guidance', type: 'number', default: 7, min: 1, max: 20, step: 0.1, group: 'sampling', help: 'Ideogram 4 guides between its own two models; 7 is its default.' }),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 0, min: 0, max: 200, group: 'sampling', zeroLabel: 'From Speed' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'batchSize', label: 'Batch size', type: 'int', default: 1, min: 1, max: 4, group: 'size' }),
    adv({ key: 'size', label: 'Width × height', type: 'size', keys: ['width', 'height'], multiple: 16, group: 'size', help: '256 to 2048 on each side.' })
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Ideogram 4 model', match: IDEOGRAM_FILE },
    { folder: 'diffusion_models', label: 'Ideogram 4 unconditional model', match: IDEOGRAM_UNCOND },
    { folder: 'text_encoders', label: 'Qwen3-VL 8B encoder', match: /qwen3vl_8b/i },
    { folder: 'vae', label: 'Flux 2 VAE', match: /^flux2-vae\.safetensors$|[\\/]flux2-vae\.safetensors$/i },
    { folder: '__nodes', label: 'Ideogram 4 support (ComfyUI)', match: /^Ideogram4Scheduler$/ }
  ],
  build(raw, m) {
    const p = withDefaults(ideogram4.params, raw)
    const g = new Graph()
    const size = baseSize(p, 16)
    const width = Math.min(2048, Math.max(256, size.width))
    const height = Math.min(2048, Math.max(256, size.height))
    const preset = IDEOGRAM_PRESETS[str(p.preset, 'default')] ?? IDEOGRAM_PRESETS.default
    const steps = Math.round(num(p.steps, 0)) > 0 ? Math.round(num(p.steps, 0)) : preset.steps
    const nv = (name: string): boolean => /nvfp4/i.test(name)
    const cond = pick(m, 'diffusion_models', p.model, [/ideogram[_-]?4.*int8/i, /ideogram[_-]?4.*fp8/i, IDEOGRAM_FILE], 'ideogram4_int8_convrot.safetensors')
    // the unconditional model in the same format as the one chosen
    const fmt = /int8/i.test(cond) ? /ideogram[_-]?4.*uncond.*int8/i : nv(cond) ? /ideogram[_-]?4.*uncond.*nvfp4/i : /ideogram[_-]?4.*uncond.*fp8/i
    const uncond = pick(m, 'diffusion_models', undefined, [fmt, IDEOGRAM_UNCOND], cond.replace(/ideogram4_/i, 'ideogram4_unconditional_'))
    const positiveModel = out(g.add('CFGOverride', { model: out(g.add('UNETLoader', { unet_name: cond, weight_dtype: 'default' })), cfg: 3, start_percent: 0.7, end_percent: 1 }))
    const negativeModel = out(g.add('UNETLoader', { unet_name: uncond, weight_dtype: 'default' }))
    // its encoder in the same format (nvfp4 with nvfp4), else whichever Qwen3-VL 8B build is there
    // (measured: Qwen Image 2.1's int8 Qwen3-VL 8B reads Ideogram 4's captions as well — one file for both)
    const encoder = nv(cond) && (m.text_encoders ?? []).some((f) => /qwen3vl_8b.*nvfp4/i.test(f)) ? 'qwen3vl_8b_nvfp4.safetensors' : (m.text_encoders ?? []).some((f) => /qwen3vl_8b.*fp8/i.test(f)) ? 'qwen3vl_8b_fp8_scaled.safetensors' : 'qwen3vl_8b_int8_convrot.safetensors'
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [nv(cond) ? /qwen3vl_8b.*nvfp4/i : /qwen3vl_8b.*fp8/i, /qwen3vl_8b.*int8/i, /qwen3vl_8b/i], encoder), type: 'ideogram4', device: 'default' })
    const caption = ideogramCaption(str(p.prompt), normalizeBoxes(p.boxes), { medium: str(p.medium) || undefined, look: str(p.look), aesthetics: str(p.aesthetics), lighting: str(p.lighting), palette: str(p.palette).split(/[\s,]+/) }, str(p.background) || undefined)
    const positive = out(g.add('CLIPTextEncode', { clip: out(clip), text: caption }))
    const guider = g.add('DualModelGuider', { model: positiveModel, model_negative: negativeModel, positive, negative: out(g.add('ConditioningZeroOut', { conditioning: positive })), cfg: num(p.cfg, 7) })
    const sigmas = g.add('Ideogram4Scheduler', { steps, width, height, mu: preset.mu, std: preset.std })
    const latent = g.add('EmptyFlux2LatentImage', { width, height, batch_size: Math.max(1, Math.min(4, Math.round(num(p.batchSize, 1)))) })
    const sampled = g.add('SamplerCustomAdvanced', { noise: out(g.add('RandomNoise', { noise_seed: seedOf(p.seed) })), guider: out(guider), sampler: out(g.add('KSamplerSelect', { sampler_name: 'euler' })), sigmas: out(sigmas), latent_image: out(latent) }, 'Painting')
    const vae = out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/^flux2-vae\.safetensors$/i, /flux2-vae(?!_small)/i], 'flux2-vae.safetensors') }))
    saveImage(g, out(g.add('VAEDecode', { samples: out(sampled), vae })), 'ideogram4')
    return g
  }
}

// ─── MiniMax H3 Image ────────────────────────────────────────────────────────
// One checkpoint paints from words and edits with reference pictures (ComfyUI 0.45+'s MiniMaxH3ImageConditioning, as
// its "MiniMax-H3-Image: Text to Image" / "Image Edit" templates): H3's own Qwen3-VL 32B encoder, an image VAE,
// distilled to 6 euler steps at guidance 1 — no negative prompt. It's tuned for about 4–16 MP; under 2 MP it falls apart.

export const H3_IMAGE_FILE = /h3[_ -]?image/i
const H3_IMAGE_QUALITY = [
  { value: '2', label: 'Draft · 2 MP' },
  { value: '4', label: 'Standard · 4 MP' },
  { value: '9', label: 'High · 9 MP' },
  { value: '16', label: 'Native · 16 MP' }
]
const H3_IMAGE_REFS = 16

const h3Image: RecipeDef = {
  id: 'minimax-h3-image',
  name: 'MiniMax H3 Image',
  kind: 'image',
  mode: 'reference',
  family: 'MiniMax H3',
  baseModelMatch: RECIPE_BASES['minimax-h3-image'],
  refs: { syntax: 'h3' },
  description: 'MiniMax’s open 33B image model: pictures up to 16 MP in 6 steps, and edits with up to 16 reference pictures — refer to them as @image1, @image2… It reads long, detailed descriptions best.',
  estSeconds: 90,
  params: [
    P.prompt('Describe the whole picture in detail. With pictures: “replace the taxi in @image1 with the truck from @image2”'),
    layoutParam('prose', 'Where things and words go — put in words in the prompt (this model reads no boxes, but follows them closely).'),
    { key: 'images', label: 'Pictures to edit or use (optional)', type: 'images', maxItems: H3_IMAGE_REFS, help: 'The first is the one being edited; the rest give people, things, materials or composition.' },
    { key: 'sizeFrom', label: 'Output size', type: 'select', default: 'aspect', options: [{ value: 'aspect', label: 'Use aspect ratio' }, { value: 'reference', label: 'Match first picture' }], showIf: { key: 'images', truthy: true } },
    { ...P.aspect('1:1'), showIf: { key: 'sizeFrom', is: ['aspect'] } },
    { ...P.quality(4, H3_IMAGE_QUALITY), showIf: { key: 'sizeFrom', is: ['aspect'] }, help: 'It’s made for big pictures: 16 MP is its native size, 4 MP is much lighter on the GPU.' },
    P.model('diffusion_models', 'Model', 'int8 (any NVIDIA card), the smaller w4a8 build, or bf16.'),
    P.loras(),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 6, min: 1, max: 50, group: 'sampling', help: 'Distilled to 6 — more rarely helps.' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'size', label: 'Width × height', type: 'size', keys: ['width', 'height'], multiple: 32, group: 'size', help: 'Leave on Auto to follow the aspect ratio and quality.', showIf: { key: 'sizeFrom', is: ['aspect'] } }),
    adv({ key: 'batchSize', label: 'Batch size', type: 'int', default: 1, min: 1, max: 4, group: 'size', help: 'Images per run — uses more VRAM.' })
  ],
  requires: [
    { folder: 'diffusion_models', label: 'MiniMax H3 Image model', match: H3_IMAGE_FILE },
    { folder: 'text_encoders', label: 'Qwen3-VL 32B H3 encoder', match: /qwen3vl_32b.*h3/i },
    { folder: 'vae', label: 'H3 Image VAE', match: /h3[_ -]?image.*vae/i },
    { folder: '__nodes', label: 'MiniMax H3 Image support (ComfyUI 0.45 or newer)', match: /^MiniMaxH3ImageConditioning$/ }
  ],
  build(raw, m) {
    const p = withDefaults(h3Image.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', H3_IMAGE_FILE.test(str(p.model)) ? p.model : undefined, [/minimax[_ -]?h3[_ -]?image.*int8/i, /minimax[_ -]?h3[_ -]?image/i, H3_IMAGE_FILE], 'minimax_h3_image_pruned_int8_convrot.safetensors'), weight_dtype: 'default' })
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/qwen3vl_32b.*h3/i], 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), type: 'minimax', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/minimax[_ -]?h3[_ -]?image.*vae/i, /h3[_ -]?image.*vae/i], 'minimax_h3_image_vae_fp16.safetensors') }))
    const images = list(p.images).slice(0, H3_IMAGE_REFS)
    // Its own size: aspect × megapixels on the 32 px grid (never under 2 MP), an exact size, or the first picture's.
    let width = 0
    let height = 0
    if (!(images.length && str(p.sizeFrom) === 'reference')) {
      const exact = baseSize(p, 32)
      const size = exact.custom ? exact : dims(str(p.aspect, '1:1'), Math.min(20, Math.max(2, num(p.quality, 4))), 32)
      width = size.width
      height = size.height
    }
    // Callers that still write Qwen's <image1> mean the same pictures.
    const prompt = proseLayout(str(p.prompt), normalizeBoxes(p.boxes)).replace(/<image\s?(\d{1,2})>/gi, '<Picture $1>')
    const inputs: Record<string, unknown> = { clip: out(clip), vae, prompt, width, height }
    images.forEach((name, i) => {
      inputs[`images.image_${i + 1}`] = out(g.add('LoadImage', { image: name }))
    })
    const cond = g.add('MiniMaxH3ImageConditioning', inputs)
    const batch = Math.max(1, Math.min(4, Math.round(num(p.batchSize, 1))))
    const latent: Link = batch > 1 ? out(g.add('RepeatLatentBatch', { samples: out(cond, 1), amount: batch })) : out(cond, 1)
    const sampled = g.add(
      'KSampler',
      { model: withLora(g, out(unet), p), positive: out(cond, 0), negative: out(g.add('ConditioningZeroOut', { conditioning: out(cond, 0) })), latent_image: latent, seed: seedOf(p.seed), steps: Math.max(1, Math.round(num(p.steps, 6))), cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 },
      images.length ? 'Editing' : 'Painting'
    )
    saveImage(g, out(g.add('VAEDecode', { samples: out(sampled), vae })), 'h3-image')
    return g
  }
}

// ─── Video recipes (MiniMax H3) ──────────────────────────────────────────────
// A quality preset (`@shared/video-quality`: Auto by the rendering GPU's VRAM, Draft, Balanced, Best) sets the
// resolution, block-sparse attention, the turbo LoRA and steps together; "Custom" keeps each setting as given.

const H3_QUALITY = [
  { value: '0.3', label: '416p · fastest' },
  { value: '0.4', label: '480p · fast' },
  { value: '0.6', label: '608p · balanced' },
  { value: '0.98', label: '768p · native' }
]

/**
 * An H3 video model for first/last-frame clips: FastH3, or the base fl2va model. Not "any file with h3 in its name" —
 * a Krea 2 checkpoint called …H3Director… sat in the same folder — and not a reference model (FastH3 Omni, MiniMax's
 * older ref2va), which only the reference recipe runs.
 */
const H3_I2V_FILE = /^(?!.*(?:ref2va|omni|h3[_ -]?image)).*(?:fasth3|minimax[_ -]?h3|(?:^|[\\/])h3[_ -])/i

const H3_COMMON_REQ: Requirement[] = [
  { folder: 'text_encoders', label: 'Qwen3-VL 32B H3 encoder', match: /qwen3vl_32b.*h3/i },
  { folder: 'vae', label: 'H3 video VAE', name: 'minimax_h3_video_vae_fp16.safetensors' },
  { folder: 'vae', label: 'H3 audio VAE', name: 'minimax_h3_audio_vae_fp32.safetensors' }
]

/**
 * The queue lent this clip the PC's other GPUs (`jobs.ts splitPartners`, dense attention only): Stitch's split node runs
 * every block on all of them, each on its share of the sequence — or the fastest alone, whatever it measured fastest.
 */
function splitAcrossGpus(g: Graph, model: [string, number], p: Params): [string, number] {
  return p.splitGpus === true ? out(g.add('StitchSplitGPUs', { model, gpus: 'all', share: -1 })) : model
}

const VIDEO_QUALITY_PARAM: ParamSpec = {
  key: 'videoQuality',
  label: 'Quality preset',
  type: 'select',
  // Auto, not Custom: Custom's own defaults (480p with 10% sparse attention) are what smears and morphs.
  default: 'auto',
  help: 'Auto = the best the GPU that renders it holds (Best on 16 GB+). Low resolution with sparse attention is what makes clips smear and morph.',
  options: [{ value: 'custom', label: 'Custom (the settings below)' }, ...VIDEO_QUALITIES.map((q) => ({ value: q.value, label: `${q.label} · ${q.hint}` }))]
}

/**
 * The preset a job asked for, resolved for the GPU it runs on (`gpuVramGb` / `gpuShared`, set at dispatch); undefined = Custom. A job
 * that doesn't say is Auto, like the setting's default — unless it set the resolution, attention or steps itself.
 */
const presetKey = (p: Params): VideoPreset | undefined => {
  const own = ['quality', 'sparse', 'sparseKeep', 'turbo', 'steps', 'refSize'].some((k) => p[k] !== undefined)
  return resolveQuality(p.videoQuality ?? (own ? 'custom' : 'auto'), typeof p.gpuVramGb === 'number' ? p.gpuVramGb : undefined, p.gpuShared === true)
}
const presetOf = (p: Params): H3Preset | undefined => {
  const q = presetKey(p)
  return q ? H3_PRESETS[q] : undefined
}

const H3_PROMPT_HELP =
  'Describe shots, camera motion and sound in one block. Dialogue in quotes is spoken with native audio. e.g. “One single continuous take — no cuts. Slow push-in… She whispers, ‘We’re not alone.’ Ambient sound: rain on tin.” Numbered shots ([Shot 1], [Shot 2]) only for a clip meant to cut.'

/**
 * The clip's canvas and the first frame made exactly its size: the frame Lanczos-scaled when the clip follows its shape,
 * else cover-cropped to the aspect's canvas. ComfyUI's node stretches whatever it gets to the canvas — the frame used
 * to go in unscaled (the scaled copy only gave the size), so a 1376 × 768 picture was squeezed onto 1344 × 768, and one
 * of another shape was stretched.
 */
function h3Size(g: Graph, p: Params, firstFrame?: [string, number]): { width: number | [string, number]; height: number | [string, number]; frame?: [string, number] } {
  const mp = num(p.quality, 0.4)
  if (firstFrame && str(p.sizeFrom, 'image') === 'image') {
    // Lanczos, not nearest-exact: jagged edges on the first frame turn into shimmering and glitches once it moves.
    const scaled = g.add('ImageScaleToTotalPixels', { image: firstFrame, upscale_method: 'lanczos', megapixels: mp, resolution_steps: 32 })
    const size = g.add('GetImageSize', { image: out(scaled) })
    return { width: out(size, 0), height: out(size, 1), frame: out(scaled) }
  }
  const d = dims(str(p.aspect, '16:9'), mp, 32)
  if (!firstFrame) return d
  return { ...d, frame: out(g.add('ImageScale', { image: firstFrame, upscale_method: 'lanczos', width: d.width, height: d.height, crop: 'center' })) }
}

function h3Finish(g: Graph, sampled: [string, number], videoVae: string, audioVae: string, prefix: string): void {
  const frames = g.add('VAEDecode', { samples: sampled, vae: out(videoVae) })
  const audio = g.add('VAEDecodeAudio', { samples: sampled, vae: out(audioVae) })
  const video = g.add('CreateVideo', { images: out(frames), audio: out(audio), fps: 24 })
  g.add('SaveVideo', { video: out(video), filename_prefix: `stitch/${prefix}`, format: 'auto', 'format.codec': 'auto' })
}

const h3Fast: RecipeDef = {
  id: 'h3-fast',
  name: 'FastH3',
  kind: 'video',
  mode: 'first-frame',
  family: 'MiniMax H3',
  baseModelMatch: RECIPE_BASES['h3-fast'],
  refs: { syntax: 'h3-frames' },
  description: 'Video with native voice, sound effects and music in 8 steps. Optional first/last frame to animate a shot — use a locked character keyframe for consistency.',
  estSeconds: 150,
  params: [
    P.prompt(H3_PROMPT_HELP),
    { key: 'firstFrame', label: 'First frame', type: 'image', help: 'Animate this image. Use a character-consistent keyframe.' },
    { key: 'lastFrame', label: 'Last frame', type: 'image', advanced: true },
    { key: 'voiceGuide', label: 'Voice line (audio guide)', type: 'audio', advanced: true, help: 'Anchor a pre-recorded line (e.g. a cloned voice) so the character says it.' },
    { key: 'duration', label: 'Duration (s)', type: 'number', default: 5, min: 2, max: 15, step: 0.5 },
    P.aspect('16:9'),
    { key: 'sizeFrom', label: 'Frame size', type: 'select', default: 'image', advanced: true, options: [{ value: 'image', label: 'Follow first frame' }, { value: 'aspect', label: 'Use aspect ratio' }] },
    VIDEO_QUALITY_PARAM,
    P.quality(0.4, H3_QUALITY),
    P.model('diffusion_models', 'H3 model'),
    P.loras(),
    { key: 'sparse', label: 'Sparse attention (faster)', type: 'bool', default: true, advanced: true },
    { key: 'sparseKeep', label: 'Sparse attention keeps (%)', type: 'number', default: 10, min: 5, max: 60, step: 5, advanced: true, help: 'More keeps faces and fine detail steadier; less is faster.' },
    P.steps(8, 50),
    P.seed()
  ],
  requires: [{ folder: 'diffusion_models', label: 'FastH3 / H3 model', match: H3_I2V_FILE }, ...H3_COMMON_REQ],
  build(raw, m) {
    // A quality preset sets resolution and attention together.
    const preset = presetOf(raw)
    const p: Params = preset ? { ...raw, quality: preset.quality, sparse: preset.sparse, sparseKeep: preset.keep } : raw
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', H3_I2V_FILE.test(str(p.model)) ? p.model : undefined, [/^(?!.*omni).*fasth3/i, H3_I2V_FILE], 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    // FastH3 is distilled to 8 steps; the base fl2va model needs its 8-step turbo LoRA for that, else its full 20 (at 8
    // without either a clip comes out half-made — soft and smeared), and runs as ComfyUI's template does.
    const distilled = /fasth3/i.test(unetName)
    const turboLora = distilled ? undefined : (m.loras ?? []).find((l) => /h3_fl2v_turbo_8step/i.test(l))
    let model: [string, number] = out(unet)
    if (turboLora) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: turboLora, strength_model: 1 }))
    model = withLora(g, model, p)
    if (distilled) {
      model = out(g.add('MiniMaxH3SigmaShift', { model, shift_video: 10, shift_audio: 3 }))
      model = out(g.add('ModelAttentionBackend', { model, attention: 'comfy kitchen attention' }))
    }
    const steps = distilled || turboLora ? num(p.steps, 8) : Math.max(num(p.steps, 8), 20)
    if (p.sparse !== false && distilled) {
      model = out(g.add('BlockSparseAttention', {
        model, selection: 'vsa', 'selection.keep_percent': Math.round(Math.min(60, Math.max(5, num(p.sparseKeep, 10)))), start_percent: 0.2, end_percent: 1,
        dense_blocks: '', min_tokens: 12288, extra_tokens: 256, sink_conditioning: 'exact_kv_and_rows', verbose: false
      }))
    } else model = splitAcrossGpus(g, model, p)
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/qwen3vl_32b.*h3/i], 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), type: 'minimax', device: 'default' })
    const vvae = g.add('VAELoader', { vae_name: 'minimax_h3_video_vae_fp16.safetensors' })
    const avae = g.add('VAELoader', { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' })
    const first = str(p.firstFrame) ? out(g.add('LoadImage', { image: str(p.firstFrame) })) : undefined
    const last = str(p.lastFrame) ? out(g.add('LoadImage', { image: str(p.lastFrame) })) : undefined
    const { width, height, frame } = h3Size(g, p, first)
    const cond = g.add('MiniMaxH3ImageToVideo', {
      clip: out(clip), vae: out(vvae), prompt: str(p.prompt), width, height,
      length: h3Frames(num(p.duration, 5)), first_frame: frame ?? first, last_frame: last
    })
    let positive: [string, number] = out(cond, 0)
    if (str(p.voiceGuide)) {
      const audio = g.add('LoadAudio', { audio: str(p.voiceGuide) })
      positive = out(g.add('MiniMaxH3AddGuide', { positive, latent: out(cond, 1), frame_idx: 0, audio_vae: out(avae), audio: out(audio) }))
    }
    const guider = g.add('BasicGuider', { model, conditioning: positive })
    const sched = g.add('BasicScheduler', { model, scheduler: 'simple', steps, denoise: 1 })
    const sampler = g.add('KSamplerSelect', { sampler_name: 'res_multistep' })
    const noise = g.add('RandomNoise', { noise_seed: seedOf(p.seed) })
    const s = g.add('SamplerCustomAdvanced', { noise: out(noise), guider: out(guider), sampler: out(sampler), sigmas: out(sched), latent_image: out(cond, 1) })
    h3Finish(g, out(s), vvae, avae, 'h3')
    return g
  }
}

/**
 * FastH3 Omni (FastVideo / Hao AI Lab, on MiniMax H3; ComfyUI's "FastH3 OmniRef" template): reference to video in 8
 * steps — pictures, clips and voices as references, guidance 1, video shift 12 / audio shift 3, euler on the simple
 * schedule, Comfy Kitchen attention (block-sparse VSA below Best). It replaced MiniMax's own ref2va model and its turbo
 * LoRA (20 steps — about 1.5 h a 15 s clip on a 16 GB card); the id stays, so stories, productions and long scenes that
 * chose it carry on.
 */
const h3Ref: RecipeDef = {
  id: 'h3-reference',
  name: 'FastH3 Omni',
  kind: 'video',
  mode: 'reference',
  family: 'MiniMax H3',
  baseModelMatch: RECIPE_BASES['h3-reference'],
  refs: { syntax: 'h3' },
  description: 'Lock identity and voice in 8 steps: up to 9 reference pictures, 3 clips and 3 voices, referenced in the prompt as @image1, @video1, @audio1…',
  estSeconds: 150,
  params: [
    P.prompt('e.g. “@image1 walks into the tavern and says, in the voice of @audio1: ‘Evening.’” (type @ to pick one)'),
    { key: 'images', label: 'Reference images', type: 'images', maxItems: 9, required: true },
    { key: 'audios', label: 'Voice references', type: 'audios', maxItems: 3 },
    { key: 'firstFrame', label: 'First frame', type: 'image', advanced: true, help: 'Start the clip on this exact frame (e.g. the previous clip’s last frame) so shots join without a jump.' },
    { key: 'voiceGuide', label: 'Voice line (audio guide)', type: 'audio', advanced: true, help: 'Anchor a pre-recorded line from the first frame so the character says exactly it, in that voice.' },
    { key: 'refVideo', label: 'Reference clip', type: 'video', advanced: true, help: '2–15 s clip referenced as @video1 (its sound comes along with it) — e.g. the previous shot for motion and continuity.' },
    { key: 'duration', label: 'Duration (s)', type: 'number', default: 5, min: 2, max: 15, step: 0.5 },
    P.aspect('16:9'),
    VIDEO_QUALITY_PARAM,
    P.quality(0.4, H3_QUALITY),
    { key: 'refSize', label: 'Identity fidelity', type: 'select', default: 'match', advanced: true, options: [{ value: 'match', label: 'Fast (match output)' }, { value: 'max', label: 'Max (slower)' }] },
    P.model('diffusion_models', 'Omni model', 'A FastH3 Omni file (int8, bf16, fp8 or nvfp4 on Blackwell).'),
    P.loras(),
    { key: 'sparse', label: 'Sparse attention (faster)', type: 'bool', default: true, advanced: true },
    { key: 'sparseKeep', label: 'Sparse attention keeps (%)', type: 'number', default: 10, min: 5, max: 60, step: 5, advanced: true, help: 'More keeps faces and fine detail steadier; less is faster.' },
    P.steps(8, 20),
    { key: 'scheduler', label: 'Scheduler', type: 'select', default: 'simple', advanced: true, options: ['simple', 'beta', 'normal'].map((v) => ({ value: v, label: v })) },
    P.seed()
  ],
  // Only an Omni model: FastH3 was distilled from the first/last-frame model and never learnt references.
  requires: [{ folder: 'diffusion_models', label: 'FastH3 Omni model', match: H3_OMNI_FILE }, ...H3_COMMON_REQ],
  build(raw, m) {
    // A quality preset: resolution, attention and how closely the references are matched (always 8 steps).
    const preset = presetOf(raw)
    const p: Params = preset ? { ...raw, quality: preset.quality, refSize: preset.refSize, sparse: preset.sparse, sparseKeep: preset.keep } : raw
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', H3_OMNI_FILE.test(str(p.model)) ? p.model : undefined, [/omniref.*int8/i, H3_OMNI_FILE], 'fasth3_omniref_8step_pruned_int8_convrot.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    let model: [string, number] = withLora(g, out(unet), p)
    model = out(g.add('MiniMaxH3SigmaShift', { model, shift_video: 12, shift_audio: 3 }))
    model = out(g.add('ModelAttentionBackend', { model, attention: 'comfy kitchen attention' }))
    if (p.sparse !== false) {
      model = out(g.add('BlockSparseAttention', {
        model, selection: 'vsa', 'selection.keep_percent': Math.round(Math.min(60, Math.max(5, num(p.sparseKeep, 10)))), start_percent: 0, end_percent: 1,
        dense_blocks: '', min_tokens: 12288, extra_tokens: 256, sink_conditioning: 'exact_kv_and_rows', verbose: false
      }))
    } else model = splitAcrossGpus(g, model, p)
    const { positive, latent, vvae, avae } = h3RefConditioning(g, p, m)
    const guider = g.add('BasicGuider', { model, conditioning: positive })
    const sched = g.add('BasicScheduler', { model, scheduler: str(p.scheduler, 'simple'), steps: Math.round(num(p.steps, 8)), denoise: 1 })
    const sampler = g.add('KSamplerSelect', { sampler_name: 'euler' })
    const noise = g.add('RandomNoise', { noise_seed: seedOf(p.seed) })
    const s = g.add('SamplerCustomAdvanced', { noise: out(noise), guider: out(guider), sampler: out(sampler), sigmas: out(sched), latent_image: latent })
    h3Finish(g, out(s), vvae, avae, 'h3-ref')
    return g
  }
}

/**
 * The reference models' conditioning (FastH3 Omni and H3 Reference alike): the H3 encoder and VAEs, up to 9 pictures,
 * 3 voices and the previous shot as <Video 1> with its sound, then the exact first frame and the spoken line anchored
 * from frame 0.
 */
function h3RefConditioning(g: Graph, p: Params, m: Models): { positive: [string, number]; latent: [string, number]; vvae: string; avae: string } {
  const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/qwen3vl_32b.*h3/i], 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), type: 'minimax', device: 'default' })
  const vvae = g.add('VAELoader', { vae_name: 'minimax_h3_video_vae_fp16.safetensors' })
  const avae = g.add('VAELoader', { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' })
  const { width, height } = dims(str(p.aspect, '16:9'), num(p.quality, 0.4), 32)
  const inputs: Record<string, unknown> = {
    clip: out(clip), vae: out(vvae), audio_vae: out(avae), prompt: str(p.prompt), width, height,
    length: h3Frames(num(p.duration, 5)), ref_image_size: str(p.refSize, 'match')
  }
  list(p.images).slice(0, 9).forEach((name, i) => {
    inputs[`ref_images.ref_image_${i}`] = out(g.add('LoadImage', { image: name }))
  })
  list(p.audios).slice(0, 3).forEach((name, i) => {
    inputs[`ref_audios.ref_audio_${i}`] = out(g.add('LoadAudio', { audio: name }))
  })
  // The previous shot as <Video 1>, with its soundtrack (labelled as the <Audio> right before it).
  if (str(p.refVideo)) {
    const parts = g.add('GetVideoComponents', { video: out(g.add('LoadVideo', { file: str(p.refVideo) })) })
    inputs['ref_videos.ref_video_0'] = out(parts, 0)
    if (p.refVideoAudio !== false) inputs['ref_video_audios.ref_video_audio_0'] = out(parts, 1)
  }
  const cond = g.add('MiniMaxH3ReferenceToVideo', inputs)
  // Anchors on the reference latent: the exact first frame (continuity) and the spoken line from frame 0.
  let positive: [string, number] = out(cond, 0)
  if (str(p.firstFrame)) {
    const img = g.add('LoadImage', { image: str(p.firstFrame) })
    positive = out(g.add('MiniMaxH3AddGuide', { positive, vae: out(vvae), latent: out(cond, 1), frame_idx: 0, image: out(img) }))
  }
  if (str(p.voiceGuide)) {
    const audio = g.add('LoadAudio', { audio: str(p.voiceGuide) })
    positive = out(g.add('MiniMaxH3AddGuide', { positive, latent: out(cond, 1), frame_idx: 0, audio_vae: out(avae), audio: out(audio) }))
  }
  return { positive, latent: out(cond, 1), vvae, avae }
}

/**
 * H3 Reference: MiniMax's own ref2va reference-to-video model — the same references as FastH3 Omni, with its 4-step
 * turbo LoRA (Draft / Balanced) or the full 20 steps (Best; ≈ 1.5 h a 15 s clip on a 16 GB card). Automatic clips use
 * FastH3 Omni first and this one when Omni isn't installed (`lib/characters.ts refRecipeId`).
 */
const h3Ref2va: RecipeDef = {
  ...h3Ref,
  id: H3_REF2VA_RECIPE,
  name: 'H3 Reference',
  baseModelMatch: RECIPE_BASES[H3_REF2VA_RECIPE],
  description: 'MiniMax’s own reference model: up to 9 reference pictures, 3 clips and 3 voices (@image1, @video1, @audio1…), 4 steps with its turbo LoRA or 20 at Best. Slower than FastH3 Omni.',
  estSeconds: 240,
  params: [
    ...h3Ref.params.filter((x) => !['model', 'sparse', 'sparseKeep', 'steps', 'scheduler', 'seed'].includes(x.key)),
    P.model('diffusion_models', 'H3 model', 'A MiniMax H3 ref2va model — FastH3 wasn’t trained on references.'),
    { key: 'turbo', label: 'Turbo LoRA (4 steps)', type: 'bool', default: true, advanced: true },
    P.steps(20, 60),
    { key: 'scheduler', label: 'Scheduler', type: 'select', default: 'simple', advanced: true, options: ['simple', 'beta', 'normal'].map((v) => ({ value: v, label: v })) },
    P.seed()
  ],
  // Only the ref2va model (its turbo LoRA when it's there): FastH3 never learnt references.
  requires: [{ folder: 'diffusion_models', label: 'H3 ref2va model', match: H3_REF2VA_FILE }, ...H3_COMMON_REQ],
  build(raw, m) {
    // A quality preset: resolution, how closely the references are matched, and the turbo LoRA (4 steps) or full steps.
    const key = presetKey(raw)
    const p: Params = key ? { ...raw, quality: H3_PRESETS[key].quality, refSize: H3_PRESETS[key].refSize, turbo: REF2VA_STEPS[key].turbo, steps: REF2VA_STEPS[key].steps } : raw
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', H3_REF2VA_FILE.test(str(p.model)) ? p.model : undefined, [H3_REF2VA_FILE], 'minimax_h3_ref2va_pruned_int8_convrot.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    let model: [string, number] = out(unet)
    const turboLora = (m.loras ?? []).find((l) => /h3_ref2v_turbo/i.test(l))
    const turbo = p.turbo !== false && !!turboLora
    if (turbo) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: turboLora!, strength_model: 1 }))
    model = splitAcrossGpus(g, withLora(g, model, p), p)
    const { positive, latent, vvae, avae } = h3RefConditioning(g, p, m)
    const guider = g.add('BasicGuider', { model, conditioning: positive })
    const sched = g.add('BasicScheduler', { model, scheduler: str(p.scheduler, 'simple'), steps: turbo ? 4 : Math.round(num(p.steps, 20)), denoise: 1 })
    const sampler = g.add('KSamplerSelect', { sampler_name: 'res_multistep' })
    const noise = g.add('RandomNoise', { noise_seed: seedOf(p.seed) })
    const s = g.add('SamplerCustomAdvanced', { noise: out(noise), guider: out(guider), sampler: out(sampler), sigmas: out(sched), latent_image: latent })
    h3Finish(g, out(s), vvae, avae, 'h3-ref')
    return g
  }
}

// ─── 3D models (image → 3D) ──────────────────────────────────────────────────
// TRELLIS.2 (Microsoft) and Pixal3D (TencentARC, TRELLIS.2's architecture, pixel-aligned) run natively in ComfyUI 0.41+:
// the picture's subject is cut out and cropped, DINOv3 encodes it, then four sampling stages — sparse structure,
// shape at 512, the shape upsampled to the detail resolution, texture — decode to a mesh and its voxel colours. The
// mesh is remeshed, decimated, UV-unwrapped and its PBR textures (base colour, metallic, roughness, normal, AO) baked,
// as ComfyUI's own "Pixal3D / TRELLIS.2 image to model" template does, every setting exposed. Saved as a GLB.

const DETAIL_OPTIONS = [
  { value: '1024', label: '1024 · Standard', hint: '12–16 GB GPUs' },
  { value: '1280', label: '1280', hint: '16 GB+' },
  { value: '1536', label: '1536 · Detailed', hint: '20 GB+' },
  { value: '1792', label: '1792', hint: '24 GB+' },
  { value: '2048', label: '2048 · Max', hint: '32 GB+' }
]
const TEXTURE_SIZES = ['1024', '2048', '4096', '8192'].map((v) => ({ value: v, label: `${v} × ${v}` }))

/** One sampling stage's settings (steps, guidance, sampler, schedule), as in ComfyUI's template. */
function stageParams(prefix: string, group: string, d: { steps: number; cfg: number; scheduler: string; rescale?: number; until?: number; shift?: number }): ParamSpec[] {
  return [
    { key: `${prefix}Steps`, label: 'Steps', type: 'int', default: d.steps, min: 1, max: 100, group },
    { key: `${prefix}Cfg`, label: 'Guidance (CFG)', type: 'number', default: d.cfg, min: 0, max: 20, step: 0.1, group, help: 'How closely it follows the picture. 1 = no guidance.' },
    ...(d.until !== undefined ? [{ key: `${prefix}GuideUntil`, label: 'Guidance until', type: 'number' as const, default: d.until, min: 0, max: 1, step: 0.01, group, help: 'The share of the steps that use the guidance above; the rest run at 1 (ComfyUI’s CFG override).' }] : []),
    ...(d.rescale !== undefined ? [{ key: `${prefix}Rescale`, label: 'Rescale guidance', type: 'number' as const, default: d.rescale, min: 0, max: 1, step: 0.01, group, help: 'Tames strong guidance (RescaleCFG). 0 = off.' }] : []),
    ...(d.shift !== undefined ? [{ key: `${prefix}Shift`, label: 'Shift', type: 'number' as const, default: d.shift, min: 0, max: 20, step: 0.1, group, help: 'Spends more of the steps on the coarse shape.' }] : []),
    { key: `${prefix}Sampler`, label: 'Sampling method', type: 'select', default: 'euler', options: SAMPLER_OPTIONS, group },
    { key: `${prefix}Scheduler`, label: 'Schedule type', type: 'select', default: d.scheduler, options: SCHEDULER_OPTIONS, group }
  ]
}

function meshParams(pixal: boolean, multi = false): ParamSpec[] {
  const view = (key: string, label: string): ParamSpec => ({ key, label, type: 'image', help: `The subject seen from its ${label.toLowerCase()}, framed like the front.` })
  return [
    multi
      ? { key: 'image', label: 'Front', type: 'image', required: true, help: 'The subject from the front; the views go front, left, back, right — the mesh faces the way the front does.' }
      : { key: 'image', label: 'Picture', type: 'image', required: true, help: 'One subject, whole and centred, on a plain background works best.' },
    ...(multi ? [view('left', 'Left side'), view('back', 'Back'), view('right', 'Right side')] : []),
    { key: 'detail', label: 'Detail', type: 'select', default: '1024', options: DETAIL_OPTIONS, help: 'The shape’s voxel resolution: more detail, more GPU memory and time (1024 takes about 5 min on a 16 GB card).' },
    { key: 'textures', label: 'PBR textures', type: 'bool', default: true, help: 'Off = colours painted on the vertices (faster, no UVs).' },
    P.seed(),
    // the picture
    { key: 'removeBackground', label: 'Remove the background', type: 'bool', default: true, group: 'input', help: 'Cuts the subject out (BiRefNet). Off = the picture’s own transparency.' },
    { key: 'bgModel', label: 'Background remover', type: 'model', folder: 'background_removal', group: 'input', showIf: { key: 'removeBackground', truthy: true }, placeholder: 'Automatic' },
    { key: 'pad', label: 'Margin', type: 'number', default: 0, min: 0, max: 2, step: 0.01, group: 'input', zeroLabel: pixal ? 'Model default (1.1)' : 'Model default (1.0)', help: 'Space around the subject in the crop, as a multiple of its size.' },
    { key: 'growMask', label: 'Grow the cut-out', type: 'int', default: 0, min: -32, max: 32, group: 'input', help: 'Pixels the subject’s mask grows (or shrinks, below 0) before the crop.' },
    { key: 'inputSize', label: 'Crop size', type: 'int', default: 1024, min: 512, max: 2048, step: 64, group: 'input' },
    ...(multi
      ? [
          {
            key: 'camera', label: 'Camera', type: 'select' as const, default: 'rig',
            options: [{ value: 'rig', label: 'Turnaround / rendered views (20°)' }, { value: 'moge', label: 'Estimate from the front (MoGe)' }, { value: 'manual', label: 'Set the field of view' }],
            group: 'camera', help: 'How the views were framed: sheets, turnarounds and renders are near 20°; photos — estimate it.'
          },
          { key: 'fov', label: 'Field of view', type: 'number' as const, default: 20, min: 1, max: 170, step: 0.01, group: 'camera', showIf: { key: 'camera', is: ['manual'] }, help: 'Horizontal, in degrees, the same for every view.' },
          { key: 'mogeDetail', label: 'Estimate detail', type: 'int' as const, default: 9, min: 0, max: 9, group: 'camera', showIf: { key: 'camera', is: ['moge'] } }
        ]
      : pixal
        ? [
            { key: 'camera', label: 'Camera', type: 'select' as const, default: 'moge', options: [{ value: 'moge', label: 'Estimate from the picture (MoGe)' }, { value: 'manual', label: 'Set the field of view' }], group: 'camera', help: 'Pixal3D places the shape as the picture’s camera saw it.' },
            { key: 'fov', label: 'Field of view', type: 'number' as const, default: 49.13, min: 1, max: 170, step: 0.01, group: 'camera', showIf: { key: 'camera', is: ['manual'] }, help: 'Horizontal, in degrees: ~50 for a normal lens, ~20 for a long one.' },
            { key: 'mogeDetail', label: 'Estimate detail', type: 'int' as const, default: 9, min: 0, max: 9, group: 'camera', showIf: { key: 'camera', is: ['moge'] } }
          ]
        : []),
    { key: 'model', label: 'Weights', type: 'model', folder: 'diffusion_models', group: 'advanced', placeholder: 'Automatic (int8)', help: 'The bf16 file is a little more faithful and needs more memory.' },
    { key: 'structureRes', label: 'Structure grid', type: 'select', default: '32', options: [{ value: '32', label: '32³' }, { value: '64', label: '64³ (finer, slower)' }], group: 'advanced' },
    ...stageParams('struct', 'structure', { steps: 12, cfg: 7.5, scheduler: 'normal', until: 0.667, rescale: 0.7, shift: 5 }),
    ...stageParams('shape', 'shape', { steps: 20, cfg: 7.5, scheduler: 'normal', until: 0.769, rescale: 0.5 }),
    ...stageParams('detail', 'detailing', { steps: 12, cfg: 7.5, scheduler: 'simple' }),
    ...stageParams('tex', 'texture', { steps: 12, cfg: 1, scheduler: 'normal' }),
    // the mesh
    { key: 'remesh', label: 'Remesh', type: 'bool', default: true, group: 'mesh', groupToggle: true, help: 'Rebuilds a clean, watertight surface before decimating.' },
    { key: 'remeshRes', label: 'Remesh resolution', type: 'int', default: 768, min: 32, max: 2048, group: 'mesh', showIf: { key: 'remesh', truthy: true }, help: '256 ≈ 100k faces, 512 ≈ 1M.' },
    { key: 'signMode', label: 'Surface', type: 'select', default: 'udf', options: [{ value: 'udf', label: 'UDF — robust to messy input' }, { value: 'sdf', label: 'SDF — one clean surface, sharp edges' }], group: 'mesh', showIf: { key: 'remesh', truthy: true } },
    { key: 'sharpEdges', label: 'Sharp edges (QEF)', type: 'bool', default: false, group: 'mesh', showIf: { key: 'remesh', truthy: true } },
    { key: 'smoothIters', label: 'Smoothing passes', type: 'int', default: 20, min: 0, max: 20, group: 'mesh', showIf: { key: 'remesh', truthy: true } },
    { key: 'dropSmall', label: 'Drop small pieces', type: 'number', default: 0.01, min: 0, max: 0.5, step: 0.005, group: 'mesh', showIf: { key: 'remesh', truthy: true }, help: 'Pieces smaller than this share of the largest go.' },
    { key: 'band', label: 'Band', type: 'number', default: 1, min: 0.5, max: 4, step: 0.1, group: 'mesh', showIf: { key: 'remesh', truthy: true }, advanced: true },
    { key: 'projectBack', label: 'Snap to the original', type: 'number', default: 0, min: 0, max: 1, step: 0.05, group: 'mesh', showIf: { key: 'remesh', truthy: true }, advanced: true },
    { key: 'fixPoles', label: 'Fix poles', type: 'bool', default: false, group: 'mesh', showIf: { key: 'remesh', truthy: true }, advanced: true },
    { key: 'faces', label: 'Faces', type: 'int', default: 700000, min: 0, max: 5000000, step: 1000, group: 'mesh', zeroLabel: 'Keep every face', help: 'Decimates to at most this many triangles (games want 10k–100k).' },
    { key: 'decimation', label: 'Decimation', type: 'select', default: 'midpoint', options: [{ value: 'midpoint', label: 'Midpoint (recommended)' }, { value: 'qem', label: 'QEM (keeps the shape best)' }], group: 'mesh' },
    { key: 'creaseAngle', label: 'Smooth normals up to', type: 'number', default: 180, min: 0, max: 180, step: 1, group: 'mesh', help: 'Degrees: edges sharper than this stay hard. 180 = all smooth; 30–60 for hard surfaces.' },
    // the textures
    { key: 'textureSize', label: 'Texture size', type: 'select', default: '4096', options: TEXTURE_SIZES, group: 'bake', showIf: { key: 'textures', truthy: true } },
    { key: 'uvSegmenter', label: 'UV charts', type: 'select', default: 'pec', options: [{ value: 'pec', label: 'Fast (GPU)' }, { value: 'adaptive', label: 'Adaptive (CPU, slower)' }], group: 'bake', showIf: { key: 'textures', truthy: true } },
    { key: 'uvPadding', label: 'Chart padding', type: 'int', default: 1, min: 0, max: 16, group: 'bake', showIf: { key: 'textures', truthy: true } },
    { key: 'weld', label: 'Weld distance', type: 'number', default: 0.0002, min: 0, max: 0.01, step: 0.0001, group: 'bake', showIf: { key: 'textures', truthy: true }, advanced: true },
    { key: 'normalMap', label: 'Normal map', type: 'bool', default: true, group: 'bake', showIf: { key: 'textures', truthy: true }, help: 'Keeps the detail the decimation took out.' },
    { key: 'normalRes', label: 'Normal map size', type: 'int', default: 2048, min: 64, max: 8192, step: 64, group: 'bake', showIf: { key: 'normalMap', truthy: true } },
    { key: 'cage', label: 'Search band', type: 'number', default: 0.05, min: 0.001, max: 0.5, step: 0.001, group: 'bake', showIf: { key: 'normalMap', truthy: true }, advanced: true },
    { key: 'aoMap', label: 'Ambient occlusion', type: 'bool', default: true, group: 'bake', showIf: { key: 'textures', truthy: true } },
    { key: 'aoRes', label: 'AO map size', type: 'int', default: 1024, min: 64, max: 8192, step: 64, group: 'bake', showIf: { key: 'aoMap', truthy: true } },
    { key: 'aoSamples', label: 'AO rays', type: 'int', default: 64, min: 4, max: 1024, step: 4, group: 'bake', showIf: { key: 'aoMap', truthy: true } },
    { key: 'aoDistance', label: 'AO distance', type: 'number', default: 0.71, min: 0.01, max: 2, step: 0.01, group: 'bake', showIf: { key: 'aoMap', truthy: true } },
    { key: 'aoStrength', label: 'AO strength', type: 'number', default: 1, min: 0, max: 2, step: 0.05, group: 'bake', showIf: { key: 'aoMap', truthy: true } },
    { key: 'aoBias', label: 'AO bias', type: 'number', default: 0.01, min: 0.0001, max: 0.2, step: 0.0005, group: 'bake', showIf: { key: 'aoMap', truthy: true }, advanced: true }
  ]
}

const DINO_NAF = /dino_?v3.*naf/i
/** The ViT-L TRELLIS.2 reads — Idol's ViT-H+ sits in the same folder and isn't one. */
const DINO = /dino_?v3(?!.*vit_?h)/i
const SHAPE_VAE = /trellis[_-]?2.*shape.*vae/i
const TEXTURE_VAE = /trellis[_-]?2.*texture.*vae/i
const MOGE = /moge/i
const TRELLIS2_FILE = /trellis[_-]?2(?!.*vae)/i
const PIXAL3D_FILE = /pixal3d(?!.*multi)/i
const PIXAL3D_MV_FILE = /pixal3d.*multi/i
/** The views of the multi-view model, in its order, and their recipe params (the front is `image`). */
const MV_VIEWS: [string, string][] = [['front', 'image'], ['left', 'left'], ['back', 'back'], ['right', 'right']]

function meshGraph(p: Params, m: Models, pixal: boolean, multi = false): Graph {
  const g = new Graph()
  const seed = seedOf(p.seed)
  const sampler = (prefix: string, model: Link, cond: string, latent: Link, s: number, d: { steps: number; cfg: number; scheduler: string }, title: string): string =>
    g.add('KSampler', {
      model, positive: out(cond, 0), negative: out(cond, 1), latent_image: latent, seed: s,
      steps: num(p[`${prefix}Steps`], d.steps), cfg: num(p[`${prefix}Cfg`], d.cfg),
      sampler_name: str(p[`${prefix}Sampler`], 'euler'), scheduler: str(p[`${prefix}Scheduler`], d.scheduler), denoise: 1
    }, title)

  // the picture(s): cut out, cropped square around the subject (every view alike)
  const size = clamp(Math.round(num(p.inputSize, 1024) / 8) * 8, 512, 2048)
  const pad = num(p.pad, 0) > 0 ? clamp(num(p.pad, 1), 1, 2) : pixal ? 1.1 : 1
  let remover: string | undefined
  const cutOut = (file: unknown, title: string): string => {
    const img = g.add('LoadImage', { image: str(file) })
    const loader = (): string => (remover ??= g.add('LoadBackgroundRemovalModel', { bg_removal_name: pick(m, 'background_removal', p.bgModel, [/birefnet/i], 'birefnet.safetensors') }))
    const mask: Link = p.removeBackground !== false ? out(g.add('RemoveBackground', { bg_removal_model: out(loader()), image: out(img) }, title)) : out(img, 1)
    return g.add('ImageCropToMask', { images: out(img), masks: mask, width: size, height: size, pad_factor: pad, grow_mask: clamp(Math.round(num(p.growMask, 0)), -32, 32), background: '#000000' })
  }
  const views = multi ? MV_VIEWS.filter(([, key]) => typeof p[key] === 'string' && p[key]) : [['front', 'image'] as [string, string]]
  const crops = views.map(([view, key]) => [view, cutOut(p[key], views.length > 1 ? `Cutting out the ${view} view` : 'Removing the background')] as const)
  const crop = crops[0][1]

  // DINOv3 conditioning (Pixal3D also gets the picture's camera)
  const dino = g.add('CLIPVisionLoader', { clip_name: pick(m, 'clip_vision', undefined, pixal ? [DINO_NAF] : [/dino_?v3_vit_?l/i, DINO], pixal ? 'dino_v3_L_naf_fp32.safetensors' : 'dino_v3_vit_l.safetensors') })
  const camera = str(p.camera, multi ? 'rig' : 'moge')
  const estimated = (): unknown =>
    out(g.add('MoGeGeometryToFOV', {
      moge_geometry: out(g.add('MoGeInference', { moge_model: out(g.add('LoadMoGeModel', { model_name: pick(m, 'geometry_estimation', undefined, [/moge_2/i, MOGE], 'moge_2_vitl_normal_fp16.safetensors') })), image: out(crop), resolution_level: clamp(Math.round(num(p.mogeDetail, 9)), 0, 9), fov_x_degrees: 0, batch_size: 1, force_projection: true, apply_mask: true, refine_steps: 3 }, 'Estimating the camera')),
      axis: 'horizontal', unit: 'degrees'
    }))
  let cond: string
  if (multi) {
    const fov: unknown = camera === 'moge' ? estimated() : camera === 'manual' ? clamp(num(p.fov, 20), 1, 170) : 20
    cond = g.add('Pixal3DMultiViewConditioning', { clip_vision_model: out(dino), fov, ...Object.fromEntries(crops.map(([view, c]) => [view, out(c)])) })
  } else if (pixal) {
    const fov: unknown = camera === 'manual' ? clamp(num(p.fov, 49.13), 1, 170) : estimated()
    cond = g.add('Pixal3DConditioning', { clip_vision_model: out(dino), image: out(crop), camera_angle_x: fov })
  } else {
    cond = g.add('Trellis2Conditioning', { clip_vision_model: out(dino), image: out(crop) })
  }

  const weights = multi
    ? pick(m, 'diffusion_models', p.model, [/pixal3d.*multi.*int8/i, PIXAL3D_MV_FILE], 'pixal3d_multiview_int8_convrot.safetensors')
    : pick(m, 'diffusion_models', p.model, pixal ? [/pixal3d.*int8/i, PIXAL3D_FILE] : [/trellis[_-]?2.*int8/i, TRELLIS2_FILE], pixal ? 'pixal3d_int8_convrot.safetensors' : 'trellis_2_int8_convrot.safetensors')
  const unet = g.add('UNETLoader', { unet_name: weights, weight_dtype: 'default' })
  /** The model with guidance dropping to 1 for the last part of the steps, rescaled. */
  const guided = (until: number, rescale: number): Link => {
    let model: Link = out(g.add('CFGOverride', { model: out(unet), cfg: 1, start_percent: unit(until, 0.7), end_percent: 1 }))
    if (rescale > 0) model = out(g.add('RescaleCFG', { model, multiplier: unit(rescale, 0.7) }))
    return model
  }
  const shapeVae = g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [SHAPE_VAE], 'trellis_2_shape_vae_bf16.safetensors') })

  // 1. sparse structure
  const structModel = out(g.add('ModelSamplingSD3', { model: guided(num(p.structGuideUntil, 0.667), num(p.structRescale, 0.7)), shift: num(p.structShift, 5) }))
  const s1 = sampler('struct', structModel, cond, out(g.add('EmptyTrellis2LatentStructure', { batch_size: 1 })), seed, { steps: 12, cfg: 7.5, scheduler: 'normal' }, 'Structure')
  const voxels = g.add('VaeDecodeStructureTrellis2', { samples: out(s1), vae: out(shapeVae), resolution: str(p.structureRes, '32') === '64' ? '64' : '32' })
  // 2. shape at 512, 3. upsampled to the detail resolution
  const shapeModel = guided(num(p.shapeGuideUntil, 0.769), num(p.shapeRescale, 0.5))
  const shapeStage = g.add('Trellis2ShapeStage', { positive: out(cond, 0), negative: out(cond, 1), voxel: out(voxels) })
  const s2 = sampler('shape', shapeModel, shapeStage, out(shapeStage, 2), seed + 1, { steps: 20, cfg: 7.5, scheduler: 'normal' }, 'Shape')
  const detail = clamp(Math.round(num(p.detail, 1024) / 128) * 128, 1024, 2048)
  const up = g.add('Trellis2UpsampleStage', { positive: out(shapeStage, 0), negative: out(shapeStage, 1), shape_latent: out(s2), vae: out(shapeVae), target_resolution: detail })
  const s3 = sampler('detail', shapeModel, up, out(up, 2), seed + 1, { steps: 12, cfg: 7.5, scheduler: 'simple' }, 'Detail')
  const shape = g.add('VaeDecodeShapeTrellis', { samples: out(s3), vae: out(shapeVae) }, 'Decoding the shape')
  // 4. texture
  const texStage = g.add('Trellis2TextureStage', { positive: out(up, 0), negative: out(up, 1), shape_latent: out(s3) })
  const s4 = sampler('tex', out(unet), texStage, out(texStage, 2), seed + 2, { steps: 12, cfg: 1, scheduler: 'normal' }, 'Texture')
  const colours = g.add('VaeDecodeTextureTrellis', { samples: out(s4), vae: out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [TEXTURE_VAE], 'trellis_2_texture_vae_bf16.safetensors') })), shape_subdivides: out(shape, 1) }, 'Decoding the colours')

  // the mesh: remeshed, decimated, normals smoothed
  let mesh: Link = out(shape)
  if (p.remesh !== false) {
    const udf = str(p.signMode, 'udf') !== 'sdf'
    mesh = out(g.add('RemeshMesh', {
      mesh, resolution: clamp(Math.round(num(p.remeshRes, 768)), 32, 2048),
      sign_mode: udf ? 'udf' : 'sdf', 'sign_mode.qef': p.sharpEdges === true,
      ...(udf ? { 'sign_mode.drop_inverted_components': false, 'sign_mode.drop_enclosed_components': false } : { 'sign_mode.manifold': false }),
      band: clamp(num(p.band, 1), 0.5, 4), project_back: unit(p.projectBack, 0), fix_poles: p.fixPoles === true,
      smooth_iters: clamp(Math.round(num(p.smoothIters, 20)), 0, 20), drop_small_components: clamp(num(p.dropSmall, 0.01), 0, 0.5), precluster_max_verts: 20000000
    }, 'Cleaning up the mesh'))
  }
  const highPoly = mesh
  const faces = Math.max(0, Math.round(num(p.faces, 700000)))
  if (faces > 0) mesh = out(g.add('DecimateMesh', { mesh, target_face_count: faces, placement_mode: str(p.decimation, 'midpoint') === 'qem' ? 'qem' : 'midpoint', ...(str(p.decimation) === 'qem' ? { 'placement_mode.line_quadric_weight': 0, 'placement_mode.feature_edge_quadric_weight': 0, 'placement_mode.feature_edge_min_dihedral_deg': 30, 'placement_mode.clamp_v_to_edge': true } : {}) }, 'Decimating'))
  const crease = clamp(num(p.creaseAngle, 180), 0, 180)
  mesh = out(g.add('MeshSmoothNormals', { mesh, crease_angle: crease }))

  let final: Link
  if (p.textures !== false) {
    const tex = Number(str(p.textureSize, '4096')) || 4096
    const uv = g.add('UnwrapMesh', { mesh, segmenter: str(p.uvSegmenter, 'pec') === 'adaptive' ? 'adaptive' : 'pec', resolution: tex, padding: clamp(Math.round(num(p.uvPadding, 1)), 0, 16), weld_distance: clamp(num(p.weld, 0.0002), 0, 1) }, 'Unwrapping UVs')
    const bake = g.add('BakeTextureFromVoxel', { mesh: out(uv), voxel_colors: out(colours), texture_size: tex, reference_mesh: out(shape) }, 'Baking textures')
    const normal = p.normalMap !== false ? out(g.add('BakeNormalMapFromMesh', { low_poly: out(uv), high_poly: highPoly, resolution: clamp(Math.round(num(p.normalRes, 2048) / 64) * 64, 64, 8192), cage_distance: clamp(num(p.cage, 0.05), 0.001, 0.5), ignore_backfaces: true }, 'Baking the normal map')) : undefined
    const ao = p.aoMap !== false
      ? out(g.add('BakeAmbientOcclusion', { low_poly: out(uv), high_poly: highPoly, resolution: clamp(Math.round(num(p.aoRes, 1024) / 64) * 64, 64, 8192), samples: clamp(Math.round(num(p.aoSamples, 64) / 4) * 4, 4, 1024), max_distance: clamp(num(p.aoDistance, 0.71), 0.01, 2), strength: clamp(num(p.aoStrength, 1), 0, 2), bias: clamp(num(p.aoBias, 0.01), 0.0001, 0.2) }, 'Baking ambient occlusion'))
      : undefined
    const textured = g.add('ApplyTextureToMesh', { mesh: out(uv), base_color: out(bake, 0), metallic: out(bake, 1), roughness: out(bake, 2), occlusion: ao, normal_map: normal })
    final = out(g.add('MeshSmoothNormals', { mesh: out(textured), crease_angle: crease }))
  } else {
    final = out(g.add('PaintMesh', { mesh, voxel_colors: out(colours) }, 'Painting the colours'))
  }
  g.add('SaveGLB', { mesh: final, filename_prefix: `stitch/3d/${multi ? 'pixal3d-mv' : pixal ? 'pixal3d' : 'trellis2'}` }, 'Saving the model')
  return g
}

const trellis2: RecipeDef = {
  id: 'trellis2-3d',
  name: 'TRELLIS.2',
  kind: '3d',
  mode: 'image-to-3d',
  family: 'TRELLIS.2',
  refs: { syntax: 'none' },
  description: 'Microsoft’s 4B image-to-3D model: a textured, game-ready mesh (PBR materials, UVs, normal and AO maps) from one picture.',
  estSeconds: 300,
  params: meshParams(false),
  requires: [
    { folder: 'diffusion_models', label: 'TRELLIS.2 model', match: TRELLIS2_FILE },
    { folder: 'vae', label: 'TRELLIS.2 shape VAE', match: SHAPE_VAE },
    { folder: 'vae', label: 'TRELLIS.2 texture VAE', match: TEXTURE_VAE },
    { folder: 'clip_vision', label: 'DINOv3 image encoder', match: DINO },
    { folder: 'background_removal', label: 'BiRefNet background remover', match: /birefnet|lucida/i }
  ],
  build: (p, m) => meshGraph(p, m, false)
}

const pixal3d: RecipeDef = {
  id: 'pixal3d-3d',
  name: 'Pixal3D',
  kind: '3d',
  mode: 'image-to-3d',
  family: 'Pixal3D',
  refs: { syntax: 'none' },
  description: 'TencentARC’s pixel-aligned image-to-3D model on TRELLIS.2’s architecture: it keeps what the picture shows where it shows it, with the camera estimated from the photo.',
  estSeconds: 320,
  params: meshParams(true),
  requires: [
    { folder: 'diffusion_models', label: 'Pixal3D model', match: PIXAL3D_FILE },
    { folder: 'vae', label: 'TRELLIS.2 shape VAE', match: SHAPE_VAE },
    { folder: 'vae', label: 'TRELLIS.2 texture VAE', match: TEXTURE_VAE },
    { folder: 'clip_vision', label: 'DINOv3 image encoder with NAF', match: DINO_NAF },
    { folder: 'geometry_estimation', label: 'MoGe camera estimator', match: MOGE },
    { folder: 'background_removal', label: 'BiRefNet background remover', match: /birefnet|lucida/i }
  ],
  build: (p, m) => meshGraph(p, m, true)
}

const pixal3dMv: RecipeDef = {
  id: 'pixal3d-mv-3d',
  name: 'Pixal3D multi-view',
  kind: '3d',
  mode: 'image-to-3d',
  family: 'Pixal3D',
  refs: { syntax: 'none' },
  description: 'Pixal3D from up to four views of one subject (front, left, back, right — a character’s sheet, a turnaround, photos around a thing): every side comes from what it really looks like.',
  estSeconds: 340,
  params: meshParams(true, true),
  requires: [
    { folder: 'diffusion_models', label: 'Pixal3D multi-view model', match: PIXAL3D_MV_FILE },
    { folder: 'vae', label: 'TRELLIS.2 shape VAE', match: SHAPE_VAE },
    { folder: 'vae', label: 'TRELLIS.2 texture VAE', match: TEXTURE_VAE },
    { folder: 'clip_vision', label: 'DINOv3 image encoder with NAF', match: DINO_NAF },
    { folder: 'background_removal', label: 'BiRefNet background remover', match: /birefnet|lucida/i },
    { folder: '__nodes', label: 'ComfyUI’s multi-view Pixal3D node (ComfyUI 0.41 or newer)', match: /^Pixal3DMultiViewConditioning$/ }
  ],
  build: (p, m) => meshGraph(p, m, true, true)
}

// ─── Idol (image → 3D Gaussian splat) ────────────────────────────────────────
// Speridlabs' Idol is TripoSplat's network with its own weights, so it runs on ComfyUI 0.42's native TripoSplat nodes:
// cut out → cropped → DINOv3 ViT-H+ and the Flux 2 VAE read it → KSampler → the decoder places the Gaussians. Its
// `--cfg_strength` is (1 + w) v(cond) − w v(uncond), which is KSampler CFG w + 1; its `--rescale_t` is the flow shift.
// Stitch's nodes load the denoiser at 16-bit and give "TripoSplat Decode" the decoder Idol ships as two files
// (resources/comfy-nodes/stitch_splat).

const IDOL_FILE = /idol[_-]?denoiser/i
const DINO_H = /dino_?v3.*vit_?h/i
/** How much room Idol's crop leaves around the object: crop side = its bounding box × this. */
const IDOL_MARGIN = { synthetic: 1.2, real: 1.7 }
const GAUSSIAN_COUNTS = [65536, 131072, 262144, 524288, 1048576]

const idol: RecipeDef = {
  id: 'idol-3d',
  name: 'Idol',
  kind: '3d',
  mode: 'image-to-3d',
  family: 'Idol',
  refs: { syntax: 'none' },
  description: 'Speridlabs’ image-to-3D model: a photoreal 3D Gaussian splat from one picture, sides it doesn’t show included, in under a minute.',
  estSeconds: 45,
  params: [
    { key: 'image', label: 'Picture', type: 'image', required: true, help: 'One object, whole and centred. Its background is cut out.' },
    {
      key: 'mode', label: 'The picture is', type: 'select', default: 'synthetic',
      options: [{ value: 'synthetic', label: 'A render or generated picture', hint: 'tight crop' }, { value: 'real', label: 'A photograph', hint: 'looser crop' }],
      help: 'How much room the crop leaves around the object: what Idol was trained to expect from each.'
    },
    {
      key: 'gaussians', label: 'Gaussians', type: 'select', default: '262144',
      options: GAUSSIAN_COUNTS.map((n) => ({ value: String(n), label: n >= 1048576 ? '1 million' : `${Math.round(n / 1024)} k`, ...(n === 262144 ? { hint: 'recommended' } : {}) })),
      help: 'More Gaussians look denser and make a bigger file: 262 k is about 18 MB, a million about 70 MB.'
    },
    P.seed(),
    { key: 'removeBackground', label: 'Remove the background', type: 'bool', default: true, group: 'input', help: 'Cuts the object out (BiRefNet). Off = the picture’s own transparency.' },
    { key: 'bgModel', label: 'Background remover', type: 'model', folder: 'background_removal', group: 'input', showIf: { key: 'removeBackground', truthy: true }, placeholder: 'Automatic' },
    { key: 'steps', label: 'Sampling steps', type: 'int', default: 50, min: 8, max: 100, group: 'sampling', help: 'Fewer is faster and loses detail.' },
    { key: 'guidance', label: 'Guidance', type: 'number', default: 3, min: 0, max: 10, step: 0.1, group: 'sampling', help: 'How closely it follows the picture.' },
    { key: 'shift', label: 'Time shift', type: 'number', default: 3, min: 1, max: 10, step: 0.1, group: 'sampling', help: 'Higher favours the overall shape, lower the fine detail.' }
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Idol model', match: IDOL_FILE },
    { folder: 'idol', label: 'Idol octree decoder', match: /(?:^|[\\/])decoder\.safetensors$/i },
    { folder: 'idol', label: 'Idol Gaussian decoder', match: /(?:^|[\\/])decoder_gs\.safetensors$/i },
    { folder: 'clip_vision', label: 'DINOv3 ViT-H+ image encoder', match: DINO_H },
    { folder: 'vae', label: 'Flux 2 VAE', match: /^flux2-vae\.safetensors$|[\\/]flux2-vae\.safetensors$/i },
    { folder: 'background_removal', label: 'BiRefNet background remover', match: /birefnet|lucida/i },
    { folder: '__nodes', label: 'Stitch’s splat nodes (in ComfyUIs Stitch runs)', match: /^StitchIdolDecoder$/ },
    { folder: '__nodes', label: 'ComfyUI’s TripoSplat nodes (ComfyUI 0.42 or newer)', match: /^VAEDecodeTripoSplat$/ }
  ],
  build(p, m) {
    const g = new Graph()
    const seed = seedOf(p.seed)
    const img = g.add('LoadImage', { image: str(p.image) })
    const mask: Link = p.removeBackground !== false
      ? out(g.add('RemoveBackground', { bg_removal_model: out(g.add('LoadBackgroundRemovalModel', { bg_removal_name: pick(m, 'background_removal', p.bgModel, [/birefnet/i], 'birefnet.safetensors') })), image: out(img) }, 'Removing the background'))
      : out(g.add('InvertMask', { mask: out(img, 1) }))
    // erode 1 px, crop square around the object, composite on black. ComfyUI's Idol-shaped preprocess has the render margin built in.
    const crop = str(p.mode, 'synthetic') === 'real'
      ? g.add('ImageCropToMask', { images: out(img), masks: mask, width: 1024, height: 1024, pad_factor: IDOL_MARGIN.real, grow_mask: -1, background: '#000000' })
      : g.add('TripoSplatPreprocessImage', { image: out(img), mask, erode_radius: 1, size: 1024 })
    const cond = g.add('TripoSplatConditioning', {
      clip_vision: out(g.add('CLIPVisionLoader', { clip_name: pick(m, 'clip_vision', undefined, [DINO_H], 'dino_v3_vit_h.safetensors') })),
      vae: out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/^flux2-vae\.safetensors$/i, /flux2-vae(?!_small)/i], 'flux2-vae.safetensors') })),
      image: out(crop)
    }, 'Reading the picture')
    const unet = g.add('StitchIdolModel', { unet_name: pick(m, 'diffusion_models', undefined, [IDOL_FILE], 'idol_denoiser.safetensors') })
    const samples = g.add('KSampler', {
      model: out(g.add('ModelSamplingSD3', { model: out(unet), shift: clamp(num(p.shift, 3), 1, 10) })),
      positive: out(cond, 0), negative: out(cond, 1), latent_image: out(cond, 2), seed,
      steps: Math.round(clamp(num(p.steps, 50), 8, 100)), cfg: clamp(num(p.guidance, 3), 0, 10) + 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1
    }, 'Making the object')
    const count = Number(str(p.gaussians, '262144'))
    const splat = g.add('VAEDecodeTripoSplat', {
      samples: out(samples), vae: out(g.add('StitchIdolDecoder', {})),
      num_gaussians: GAUSSIAN_COUNTS.includes(count) ? count : 262144, seed
    }, 'Placing the Gaussians')
    g.add('StitchSaveSplat', { splat: out(splat), filename_prefix: 'stitch/3d/idol' }, 'Saving the splat')
    return g
  }
}

// A splat has no surface to rig, smooth or texture; this gives it one. ComfyUI's Extract Mesh from Splat: the Gaussians'
// density on a grid → Surface Nets → loose bits off → Taubin smoothing → colours from the same grid, unlit like the splat.
const splatMesh: RecipeDef = {
  id: 'splat-mesh',
  name: 'Make a mesh',
  kind: '3d',
  mode: 'splat-mesh',
  family: 'Gaussian splat',
  refs: { syntax: 'none' },
  description: 'Turns a Gaussian splat into a textured mesh, so it can be cleaned up, rigged, animated and exported like any other model.',
  estSeconds: 45,
  params: [
    { key: 'splat', label: 'Splat', type: 'file3d', required: true },
    { key: 'resolution', label: 'Surface detail', type: 'select', default: '384', options: ['256', '384', '512', '768'].map((v) => ({ value: v, label: v, ...(v === '384' ? { hint: 'recommended' } : {}) })), help: 'The grid the surface is taken from. Higher is finer and needs more memory and time.' },
    { key: 'smooth', label: 'Smoothing', type: 'int', default: 4, min: 0, max: 60, help: 'Passes that smooth the surface without shrinking it.' },
    { key: 'faces', label: 'Faces', type: 'int', default: 300000, min: 0, max: 5000000, step: 1000, zeroLabel: 'Keep every face', help: 'Simplifies to at most this many triangles (games want 10k–100k). The texture keeps the detail. Keeping every face at 384 is 1.5 to 4 million triangles.' },
    { key: 'textureSize', label: 'Texture', type: 'select', default: '2048', options: [...TEXTURE_SIZES.slice(0, 3), { value: 'none', label: 'None, colours on its vertices' }], help: 'The splat’s colours baked onto the mesh. Without a texture the colours are only as fine as the triangles, so keep every face.' },
    { key: 'level', label: 'Tightness', type: 'number', default: 0.06, min: 0.01, max: 2, step: 0.01, group: 'mesh', help: 'Lower wraps fatter and joins more of it up, higher hugs the Gaussians tighter. Dark patches on shiny parts mean the surface fell inside: lower it. Under about 0.05 it starts to bulge.' },
    { key: 'kernel', label: 'Gaussian reach', type: 'int', default: 8, min: 1, max: 8, group: 'mesh', help: 'How far a large Gaussian counts towards the surface. Lower it only for speed.' },
    { key: 'minComponent', label: 'Drop pieces under', type: 'int', default: 500, min: 0, max: 100000, step: 50, group: 'mesh', help: 'Vertices. Removes floaters and the inner wall of the surface.' },
    { key: 'minOpacity', label: 'Ignore Gaussians under', type: 'number', default: 0.02, min: 0, max: 1, step: 0.01, group: 'mesh', help: 'Opacity. Fainter ones don’t count towards the surface.' },
    { key: 'colorSharpen', label: 'Colour sharpness', type: 'number', default: 2, min: 1, max: 8, step: 0.5, group: 'mesh', help: 'Higher takes each point’s colour from its strongest Gaussian instead of a blend.' }
  ],
  requires: [
    { folder: '__nodes', label: 'Stitch’s splat nodes (in ComfyUIs Stitch runs)', match: /^StitchLoadSplat$/ },
    { folder: '__nodes', label: 'Stitch’s mesh nodes (in ComfyUIs Stitch runs)', match: /^StitchPlainMesh$/ },
    { folder: '__nodes', label: 'ComfyUI’s splat nodes (ComfyUI 0.42 or newer)', match: /^SplatToMesh$/ }
  ],
  build(p) {
    const g = new Graph()
    const splat = g.add('StitchLoadSplat', { file: str(p.splat) }, 'Reading the splat')
    // every face, with the splat's colours: what the texture is baked from
    const surface: Link = out(g.add('SplatToMesh', {
      splat: out(splat), resolution: clamp(Math.round(num(p.resolution, 384) / 16) * 16, 64, 768), kernel: Math.round(clamp(num(p.kernel, 8), 1, 8)), smooth: Math.round(clamp(num(p.smooth, 4), 0, 60)),
      level: clamp(num(p.level, 0.06), 0, 2), min_component: Math.round(clamp(num(p.minComponent, 500), 0, 100000)), min_opacity: clamp(num(p.minOpacity, 0.02), 0, 1), color_sharpen: clamp(num(p.colorSharpen, 2), 1, 8)
    }, 'Extracting the surface'))
    const faces = Math.max(0, Math.round(num(p.faces, 300000)))
    const tex = str(p.textureSize, '2048') === 'none' ? 0 : Number(str(p.textureSize, '2048')) || 2048
    let mesh = surface
    if (faces > 0) mesh = out(g.add('DecimateMesh', { mesh, target_face_count: faces, placement_mode: 'midpoint' }, 'Simplifying'))
    if (tex) mesh = out(g.add('StitchPlainMesh', { mesh }))
    mesh = out(g.add('MeshSmoothNormals', { mesh, crease_angle: 180 }))
    const prefix = 'stitch/3d/splat-mesh'
    if (!tex) {
      g.add('SaveGLB', { mesh, filename_prefix: prefix }, 'Saving the model')
      return g
    }
    // the splat's colours hold its lighting: unlit, as ComfyUI's vertex colours are, or lights wash them out
    const uv = g.add('UnwrapMesh', { mesh, segmenter: 'pec', resolution: tex, padding: 2, weld_distance: 0.0002 }, 'Unwrapping UVs')
    const colours = g.add('StitchBakeFromMesh', { low_poly: out(uv), high_poly: surface, resolution: tex }, 'Baking its colours')
    g.add('StitchSaveUnlit', { mesh: out(g.add('ApplyTextureToMesh', { mesh: out(uv), base_color: out(colours, 0) })), filename_prefix: prefix }, 'Saving the model')
    return g
  }
}

// ─── HY-Motion (text → human motion) ─────────────────────────────────────────
// Tencent's HY-Motion 1.0 through the ComfyUI-HY-Motion1 extension: Qwen3-8B (4-bit) + CLIP-L encode the words, the
// motion DiT generates SMPL-H motion, and its GLB export retargets that onto the rigged character Stitch hands it (a
// copy of the 3D studio's rig with Mixamo bone names) — the GLB comes back with the motion as its animation. Stitch's
// own file nodes resolve the upload and hand the result to the queue.

const HY_MOTION_FILE = /tencent[\\/]HY-Motion-1\.0[\\/]latest\.ckpt$/i
const HY_MOTION_LITE_FILE = /tencent[\\/]HY-Motion-1\.0-Lite[\\/]latest\.ckpt$/i
const hyMotion: RecipeDef = {
  id: 'hy-motion',
  name: 'HY-Motion 1.0',
  kind: '3d',
  mode: 'text-to-motion',
  family: 'HY-Motion',
  refs: { syntax: 'none' },
  description: 'Tencent’s text-to-motion model: realistic human motion from a description, retargeted onto your rigged character.',
  estSeconds: 60,
  params: [
    { key: 'prompt', label: 'Motion', type: 'prompt', required: true, help: 'What the person does, in plain words (under ~30 words works best).' },
    { key: 'character', label: 'Rigged character', type: 'file3d', required: true },
    { key: 'model', label: 'Model', type: 'select', default: 'HY-Motion-1.0', options: [{ value: 'HY-Motion-1.0', label: 'HY-Motion 1.0', hint: '1B' }, { value: 'HY-Motion-1.0-Lite', label: 'HY-Motion 1.0 Lite', hint: '0.46B, lighter' }] },
    { key: 'duration', label: 'Seconds', type: 'number', default: 4, min: 0.5, max: 12, step: 0.1 },
    { key: 'cfg', label: 'Guidance', type: 'number', default: 5, min: 1, max: 15, step: 0.5, advanced: true },
    { key: 'yaw', label: 'Turn', type: 'number', default: 0, min: -180, max: 180, step: 1, advanced: true, help: 'Degrees the motion turns about the vertical axis.' },
    P.seed()
  ],
  requires: [
    { folder: '__nodes', label: 'HY-Motion nodes (ComfyUI extension “ComfyUI-HY-Motion1”)', match: /^HYMotionGenerate$/ },
    { folder: '__nodes', label: 'Stitch’s file nodes (in ComfyUIs Stitch runs)', match: /^StitchKeep3D$/ },
    { folder: 'hymotion', label: 'HY-Motion 1.0 model', match: /tencent[\\/]HY-Motion-1\.0(-Lite)?[\\/]latest\.ckpt$/i },
    { folder: 'hymotion', label: 'Qwen3-8B text encoder', match: /Qwen3-8B[^\\/]*[\\/]model[^\\/]*\.safetensors$/i },
    { folder: 'hymotion', label: 'CLIP-L text encoder', match: /clip-vit-large-patch14[\\/]model\.safetensors$/i }
  ],
  build(p, m) {
    const g = new Graph()
    const files = m.hymotion ?? []
    // the model asked for, else the one installed
    const want = str(p.model, 'HY-Motion-1.0') === 'HY-Motion-1.0-Lite' ? 'HY-Motion-1.0-Lite' : 'HY-Motion-1.0'
    const has = (re: RegExp): boolean => files.some((f) => re.test(f))
    const model = want === 'HY-Motion-1.0' && !has(HY_MOTION_FILE) && has(HY_MOTION_LITE_FILE) ? 'HY-Motion-1.0-Lite' : want === 'HY-Motion-1.0-Lite' && !has(HY_MOTION_LITE_FILE) && has(HY_MOTION_FILE) ? 'HY-Motion-1.0' : want
    const qwen = files.map((f) => /(?:^|[\\/])(Qwen3-8B[^\\/]*)[\\/]model[^\\/]*\.safetensors$/i.exec(f)?.[1]).find(Boolean) ?? 'Qwen3-8B-bnb-4bit'
    const llm = g.add('HYMotionLoadLLM', { model_name: qwen, quantization: /bnb-4bit/i.test(qwen) ? 'bnb-4bit' : /awq/i.test(qwen) ? 'awq' : 'none', offload_to_cpu: false }, 'Loading the text encoder')
    const cond = g.add('HYMotionEncodeText', { llm: out(llm), text: str(p.prompt) }, 'Reading the description')
    const net = g.add('HYMotionLoadNetwork', { model_name: model })
    const motion = g.add('HYMotionGenerate', { network: out(net), conditioning: out(cond), duration: clamp(num(p.duration, 4), 0.5, 12), seed: seedOf(p.seed) % 0x7fffffff, cfg_scale: clamp(num(p.cfg, 5), 1, 15), num_samples: 1 }, 'Generating the motion')
    const target = g.add('StitchFilePath', { file: str(p.character) })
    const glb = g.add('HYMotionExportGLB', { motion_data: out(motion), target_glb_path: out(target), output_dir: 'stitch_motion', filename_prefix: 'motion', yaw_offset: clamp(num(p.yaw, 0), -180, 180), scale: 0 }, 'Retargeting onto the character')
    g.add('StitchKeep3D', { paths: out(glb), subfolder: 'stitch/3d' }, 'Saving the motion')
    return g
  }
}

// ─── MSFlow (text → human motion) ────────────────────────────────────────────
// MotionSpaceFlow (LY Corporation) through Stitch's own ComfyUI node (resources/comfy-nodes/stitch_msflow, its
// generation code vendored, CC0): a small model (DistilBERT reads the words) that writes the motion as joint positions —
// HumanML3D's 22-joint body at 20 fps, 2–9.8 s — saved as a GLB of animated joints. The 3D studio turns the positions
// into rotations on the rigged character (rig/msflow.ts). Light: about 1 GB of GPU memory for a few seconds.

const msflow: RecipeDef = {
  id: 'msflow-motion',
  name: 'MSFlow',
  kind: '3d',
  mode: 'text-to-motion',
  family: 'MSFlow',
  refs: { syntax: 'none' },
  description: 'MotionSpaceFlow (LY Corporation): human motion from a description, quick and light — the 3D studio puts it on your rigged character.',
  estSeconds: 12,
  params: [
    { key: 'prompt', label: 'Motion', type: 'prompt', required: true, help: 'What the person does, in plain words — one or two actions works best.' },
    { key: 'duration', label: 'Seconds', type: 'number', default: 4, min: 2, max: 9.8, step: 0.1, help: 'MSFlow makes 2 to 9.8 seconds (what it was trained on).' },
    { key: 'cfg', label: 'Guidance', type: 'number', default: 3, min: 1, max: 10, step: 0.1, advanced: true, help: 'How closely it follows the words; higher can look stiffer.' },
    { key: 'steps', label: 'Steps', type: 'number', default: 50, min: 10, max: 200, step: 1, advanced: true, help: 'Sampling steps: more is smoother and slower.' },
    P.seed()
  ],
  requires: [
    { folder: '__nodes', label: 'Stitch’s MSFlow node (in ComfyUIs Stitch runs)', match: /^StitchMSFlow$/ },
    { folder: 'msflow', label: 'MSFlow model', match: /MMDiT_xyz_pretrained[\\/](?:model[\\/])?latest\.(?:tar|pt)$/i },
    { folder: 'msflow', label: 'DistilBERT text encoder', match: /distilbert-base-uncased[\\/]model\.safetensors$/i }
  ],
  build(p) {
    const g = new Graph()
    g.add(
      'StitchMSFlow',
      { prompt: str(p.prompt), seconds: clamp(num(p.duration, 4), 2, 9.8), guidance: clamp(num(p.cfg, 3), 1, 10), steps: Math.round(clamp(num(p.steps, 50), 10, 200)), seed: seedOf(p.seed) % 0xffffffff, filename_prefix: 'stitch/3d/msflow' },
      'Generating the motion'
    )
    return g
  }
}

// ─── Rebuild a rough 3D model ────────────────────────────────────────────────
// The 3D studio's Clean tab → "Rebuild the mesh": a finished model (any GLB / glTF / OBJ / STL in the library) read by
// Stitch's own node, holes filled, an even watertight surface re-extracted (Dual Contouring + Taubin smoothing,
// loose bits dropped), simplified, unwrapped, and its colours baked back from the original (Stitch's node: the
// closest point on the original's surface per texel) with the normal / AO maps from the rebuilt surface — so the
// bumps and noise smoothed away don't come back through the normal map.

const meshClean: RecipeDef = {
  id: 'mesh-cleanup',
  name: 'Rebuild the mesh',
  kind: '3d',
  mode: 'mesh-cleanup',
  family: 'Mesh clean-up',
  refs: { syntax: 'none' },
  description: 'Rebuilds a rough 3D model: holes filled, an even surface without bumps or loose bits, simplified, with its colours baked onto new UVs.',
  estSeconds: 90,
  params: [
    { key: 'model', label: 'Model', type: 'file3d', required: true },
    {
      key: 'detail', label: 'Surface detail', type: 'select', default: '512',
      options: [{ value: '256', label: '256 · Light', hint: 'smooths the most' }, { value: '384', label: '384' }, { value: '512', label: '512 · Standard' }, { value: '768', label: '768 · Fine' }, { value: '1024', label: '1024 · Finest', hint: 'more memory' }],
      showIf: { key: 'remesh', truthy: true },
      help: 'The grid the surface is rebuilt on: finer keeps small details, coarser evens out more.'
    },
    { key: 'smoothing', label: 'Smoothing', type: 'int', default: 4, min: 0, max: 20, showIf: { key: 'remesh', truthy: true }, help: 'Smoothing passes over the rebuilt surface: more evens out bumps and noise, too many round off sharp edges.' },
    { key: 'faces', label: 'Faces', type: 'int', default: 200000, min: 0, max: 5000000, step: 1000, zeroLabel: 'Keep every face', help: 'Simplifies to at most this many triangles (games want 10k–100k).' },
    { key: 'keepColours', label: 'Keep its colours', type: 'bool', default: true, help: 'Bakes the original’s textures (or vertex colours) onto the rebuilt mesh. Off = plain clay.' },
    // holes
    { key: 'fillHoles', label: 'Fill holes', type: 'bool', default: true, group: 'holes', groupToggle: true },
    { key: 'holeSize', label: 'Largest hole', type: 'number', default: 0.03, min: 0, max: 1, step: 0.005, group: 'holes', showIf: { key: 'fillHoles', truthy: true }, help: 'Perimeter of the biggest hole to close, in the model’s units (it is about 1 across).' },
    // the surface
    { key: 'remesh', label: 'Rebuild the surface', type: 'bool', default: true, group: 'mesh', groupToggle: true, help: 'Re-extracts an even, watertight surface — fixes messy, doubled or self-crossing triangles.' },
    { key: 'signMode', label: 'Surface', type: 'select', default: 'udf', options: [{ value: 'udf', label: 'UDF — robust to messy input' }, { value: 'sdf', label: 'SDF — one clean surface, sharp edges' }], group: 'mesh', showIf: { key: 'remesh', truthy: true } },
    { key: 'sharpEdges', label: 'Sharp edges (QEF)', type: 'bool', default: false, group: 'mesh', showIf: { key: 'remesh', truthy: true }, help: 'Keeps hard edges crisp (props, armour); off is smoother for organic shapes.' },
    { key: 'dropSmall', label: 'Drop small pieces', type: 'number', default: 0.02, min: 0, max: 0.5, step: 0.005, group: 'mesh', showIf: { key: 'remesh', truthy: true }, help: 'Loose bits smaller than this share of the largest piece go.' },
    { key: 'projectBack', label: 'Snap to the original', type: 'number', default: 0, min: 0, max: 1, step: 0.05, group: 'mesh', showIf: { key: 'remesh', truthy: true }, help: '0 = the smoothed surface; 1 = pulled back onto the original (keeps its bumps).' },
    { key: 'fixPoles', label: 'Fix poles', type: 'bool', default: true, group: 'mesh', showIf: { key: 'remesh', truthy: true }, advanced: true },
    { key: 'band', label: 'Band', type: 'number', default: 1, min: 0.5, max: 4, step: 0.1, group: 'mesh', showIf: { key: 'remesh', truthy: true }, advanced: true },
    { key: 'decimation', label: 'Simplifying', type: 'select', default: 'midpoint', options: [{ value: 'midpoint', label: 'Midpoint (recommended)' }, { value: 'qem', label: 'QEM (keeps the shape best)' }], group: 'mesh' },
    { key: 'creaseAngle', label: 'Smooth normals up to', type: 'number', default: 180, min: 0, max: 180, step: 1, group: 'mesh', help: 'Degrees: edges sharper than this stay hard. 180 = all smooth; 30–60 for hard surfaces.' },
    // the textures
    { key: 'textureSize', label: 'Texture size', type: 'select', default: '2048', options: TEXTURE_SIZES, group: 'bake', showIf: { key: 'keepColours', truthy: true } },
    { key: 'uvSegmenter', label: 'UV charts', type: 'select', default: 'pec', options: [{ value: 'pec', label: 'Fast (GPU)' }, { value: 'adaptive', label: 'Adaptive (CPU, slower)' }], group: 'bake', showIf: { key: 'keepColours', truthy: true } },
    { key: 'uvPadding', label: 'Chart padding', type: 'int', default: 2, min: 0, max: 16, group: 'bake', showIf: { key: 'keepColours', truthy: true } },
    { key: 'normalMap', label: 'Normal map', type: 'bool', default: true, group: 'bake', showIf: { key: 'keepColours', truthy: true }, help: 'The rebuilt surface’s detail that simplifying took out (not the original’s bumps).' },
    { key: 'normalRes', label: 'Normal map size', type: 'int', default: 2048, min: 64, max: 8192, step: 64, group: 'bake', showIf: { key: 'normalMap', truthy: true } },
    { key: 'aoMap', label: 'Ambient occlusion', type: 'bool', default: false, group: 'bake', showIf: { key: 'keepColours', truthy: true } },
    { key: 'aoRes', label: 'AO map size', type: 'int', default: 1024, min: 64, max: 8192, step: 64, group: 'bake', showIf: { key: 'aoMap', truthy: true } },
    { key: 'aoStrength', label: 'AO strength', type: 'number', default: 1, min: 0, max: 2, step: 0.05, group: 'bake', showIf: { key: 'aoMap', truthy: true } }
  ],
  requires: [
    { folder: '__nodes', label: 'Stitch’s mesh nodes (in ComfyUIs Stitch runs)', match: /^StitchBakeFromMesh$/ },
    { folder: '__nodes', label: 'ComfyUI’s mesh nodes (ComfyUI 0.41 or newer)', match: /^RemeshMesh$/ }
  ],
  build(p) {
    const g = new Graph()
    const original = g.add('StitchLoadMesh', { file: str(p.model) }, 'Reading the model')
    let mesh: Link = out(g.add('WeldVertices', { mesh: out(original), epsilon_rel: 0.00001, epsilon_abs: 0 }))
    if (p.fillHoles !== false) mesh = out(g.add('FillHoles', { mesh, max_perimeter: clamp(num(p.holeSize, 0.03), 0, 1), weld_epsilon_rel: 0.00001, max_vertices: 16, fill_chains: false }, 'Filling holes'))
    if (p.remesh !== false) {
      const udf = str(p.signMode, 'udf') !== 'sdf'
      mesh = out(g.add('RemeshMesh', {
        mesh, resolution: clamp(Math.round(num(p.detail, 512)), 32, 2048),
        sign_mode: udf ? 'udf' : 'sdf', 'sign_mode.qef': p.sharpEdges === true,
        ...(udf ? { 'sign_mode.drop_inverted_components': false, 'sign_mode.drop_enclosed_components': false } : { 'sign_mode.manifold': false }),
        band: clamp(num(p.band, 1), 0.5, 4), project_back: unit(p.projectBack, 0), fix_poles: p.fixPoles !== false,
        smooth_iters: clamp(Math.round(num(p.smoothing, 4)), 0, 20), drop_small_components: clamp(num(p.dropSmall, 0.02), 0, 0.5), precluster_max_verts: 20000000
      }, 'Rebuilding the surface'))
    }
    // the normal / AO maps come from this (smoothed) surface, the colours from the original
    const surface = mesh
    const faces = Math.max(0, Math.round(num(p.faces, 200000)))
    if (faces > 0) mesh = out(g.add('DecimateMesh', { mesh, target_face_count: faces, placement_mode: str(p.decimation, 'midpoint') === 'qem' ? 'qem' : 'midpoint', ...(str(p.decimation) === 'qem' ? { 'placement_mode.line_quadric_weight': 0, 'placement_mode.feature_edge_quadric_weight': 0, 'placement_mode.feature_edge_min_dihedral_deg': 30, 'placement_mode.clamp_v_to_edge': true } : {}) }, 'Simplifying'))
    const crease = clamp(num(p.creaseAngle, 180), 0, 180)
    mesh = out(g.add('MeshSmoothNormals', { mesh, crease_angle: crease }))
    let final: Link = mesh
    if (p.keepColours !== false) {
      const tex = Number(str(p.textureSize, '2048')) || 2048
      const uv = g.add('UnwrapMesh', { mesh, segmenter: str(p.uvSegmenter, 'pec') === 'adaptive' ? 'adaptive' : 'pec', resolution: tex, padding: clamp(Math.round(num(p.uvPadding, 2)), 0, 16), weld_distance: 0.0002 }, 'Unwrapping UVs')
      const colours = g.add('StitchBakeFromMesh', { low_poly: out(uv), high_poly: out(original), resolution: tex }, 'Baking its colours')
      const normal = p.normalMap !== false ? out(g.add('BakeNormalMapFromMesh', { low_poly: out(uv), high_poly: surface, resolution: clamp(Math.round(num(p.normalRes, 2048) / 64) * 64, 64, 8192), cage_distance: 0.05, ignore_backfaces: true }, 'Baking the normal map')) : undefined
      const ao = p.aoMap === true
        ? out(g.add('BakeAmbientOcclusion', { low_poly: out(uv), high_poly: surface, resolution: clamp(Math.round(num(p.aoRes, 1024) / 64) * 64, 64, 8192), samples: 64, max_distance: 0.71, strength: clamp(num(p.aoStrength, 1), 0, 2), bias: 0.01 }, 'Baking ambient occlusion'))
        : undefined
      const textured = g.add('ApplyTextureToMesh', { mesh: out(uv), base_color: out(colours, 0), metallic: out(colours, 1), roughness: out(colours, 2), occlusion: ao, normal_map: normal })
      final = out(g.add('MeshSmoothNormals', { mesh: out(textured), crease_angle: crease }))
    }
    g.add('SaveGLB', { mesh: final, filename_prefix: 'stitch/3d/cleaned' }, 'Saving the model')
    return g
  }
}

// ─── Lip sync (any video model) ──────────────────────────────────────────────
// A clip from a video model that can't take a voice line (a ComfyUI workflow of the user's, Wan, LTX…) gets its mouths
// synced to the line or the song's vocals afterwards: ByteDance LatentSync 1.6 through the "ComfyUI LatentSync
// Enhanced" node (no-face frames pass through untouched; it works in chunks sized for the GPU), or the AV-LatentSync
// node when that's the one installed. The clip keeps its own frame rate and the full-quality audio.

const LATENTSYNC_NODES = /^(?:LatentSyncEnhanced|AVLatentSync)$/
/** Files a runtime keeps in a model folder that aren't models to pick (LatentSync's UNet, Whisper, VAE). */
export const HELPER_FILES = /(?:^|[\\/])latentsync-[\d.]+[\\/]|(?:^|[\\/])ditto[_-]?(?:global|local|sim2real)[^\\/]*$/i

/** Node classes from ComfyUI extensions that recipes need: the queue asks each ComfyUI for them (`jobs.ts refreshModels`). */
export const EXTENSION_CLASSES = ['LatentSyncEnhanced', 'AVLatentSync', 'StitchSplitGPUs', 'HYMotionGenerate', 'HYMotionExportGLB', 'StitchFilePath', 'StitchKeep3D', 'StitchMSFlow', 'StitchLoadMesh', 'StitchPlainMesh', 'StitchBakeFromMesh', 'RemeshMesh', 'StitchIdolModel', 'StitchIdolDecoder', 'StitchSaveSplat', 'StitchLoadSplat', 'VAEDecodeTripoSplat', 'SplatToMesh', 'UnetLoaderGGUF']

/**
 * Every node class the queue asks a ComfyUI about (the `__nodes` pseudo folder): the classes above plus each one a
 * recipe's requirements name (`^Name$` / `^(A|B)$` matches) — a recipe that needs a node is never left unavailable
 * because nobody asked for it.
 */
export function requiredNodeClasses(): string[] {
  const out = new Set(EXTENSION_CLASSES)
  for (const r of RECIPES) {
    for (const q of r.requires) {
      for (const x of [q, q.or]) {
        if (!x || x.folder !== '__nodes') continue
        if ('name' in x && x.name) out.add(x.name)
        const m = /^\^\(?([A-Za-z0-9_|]+)\)?\$$/.exec(x.match?.source ?? '')
        if (m) for (const c of m[1].split('|')) if (c) out.add(c)
      }
    }
  }
  return [...out]
}
const lipSync: RecipeDef = {
  id: LIP_SYNC_RECIPE,
  name: 'Lip sync (LatentSync)',
  kind: 'video',
  mode: 'video-edit',
  family: 'LatentSync',
  // No prompt: it reads no @image / @audio tags (the clip and the voice are its inputs).
  refs: { syntax: 'none' },
  description: 'Syncs the mouths in a clip to a voice line or a song’s vocals — for any video model. Faces it can’t find are left as they are.',
  estSeconds: 120,
  params: [
    { key: 'video', label: 'Clip', type: 'video', required: true },
    { key: 'audio', label: 'Voice or vocals', type: 'audio', required: true, help: 'The line, or the song’s vocals alone (lips follow the voice, not the beat).' },
    { key: 'mix', label: 'Soundtrack', type: 'audio', advanced: true, help: 'What the finished clip plays (the whole song); unset = the voice above.' },
    { key: 'lips', label: 'Lip movement', type: 'number', default: 1.5, min: 1, max: 3, step: 0.1 },
    P.steps(20, 60),
    { key: 'chunkFrames', label: 'Frames at a time', type: 'number', default: 0, min: 0, max: 512, step: 16, advanced: true, help: '0 = by the GPU (80 on 24 GB, 32 on 12 GB). Lower it if it runs out of memory.' },
    P.seed()
  ],
  requires: [
    { folder: '__nodes', label: 'LatentSync node (ComfyUI extension “ComfyUI LatentSync Enhanced”)', match: LATENTSYNC_NODES },
    { folder: 'checkpoints', label: 'LatentSync 1.6 lip-sync model', match: /latentsync-1\.6[\\/]latentsync_unet\.pt$/i, or: { folder: '__nodes', match: /^AVLatentSync$/ } },
    { folder: 'checkpoints', label: 'LatentSync 1.6 audio encoder (Whisper tiny)', match: /latentsync-1\.6[\\/]whisper[\\/]tiny\.pt$/i, or: { folder: '__nodes', match: /^AVLatentSync$/ } },
    { folder: 'checkpoints', label: 'LatentSync 1.6 VAE', match: /latentsync-1\.6[\\/]vae[\\/]diffusion_pytorch_model\.safetensors$/i, or: { folder: '__nodes', match: /^AVLatentSync$/ } }
  ],
  build(p, m) {
    const g = new Graph()
    const enhanced = (m.__nodes ?? []).includes('LatentSyncEnhanced') || !(m.__nodes ?? []).includes('AVLatentSync')
    const parts = g.add('GetVideoComponents', { video: out(g.add('LoadVideo', { file: str(p.video) })) })
    const voice = g.add('LoadAudio', { audio: str(p.audio) })
    const vram = typeof p.gpuVramGb === 'number' ? p.gpuVramGb : undefined
    const chunk = num(p.chunkFrames, 0) > 0 ? Math.round(num(p.chunkFrames, 80) / 16) * 16 : lipSyncChunk(vram)
    const synced = enhanced
      ? g.add('LatentSyncEnhanced', { images: out(parts, 0), audio: out(voice), seed: seedOf(p.seed) % 2 ** 32, lips_expression: num(p.lips, 1.5), inference_steps: num(p.steps, 20), chunk_frames: Math.max(16, chunk), video_fps: out(parts, 2) }, 'Lip sync')
      : g.add('AVLatentSync', { images: out(parts, 0), audio: out(voice), seed: seedOf(p.seed) % 2 ** 32, lips_expression: num(p.lips, 1.5), inference_steps: num(p.steps, 20) }, 'Lip sync')
    // The finished clip plays the whole mix when one is given, else the voice (never LatentSync's 16 kHz copy).
    const sound = str(p.mix) ? out(g.add('LoadAudio', { audio: str(p.mix) })) : out(voice)
    const video = g.add('CreateVideo', { images: out(synced, 0), audio: sound, fps: out(parts, 2) })
    g.add('SaveVideo', { video: out(video), filename_prefix: 'stitch/lipsync', format: 'auto', 'format.codec': 'auto' })
    return g
  }
}

// ─── Audio recipes ───────────────────────────────────────────────────────────
// Every music recipe takes the music studio's `MusicRecipeParams` (@shared/music: the Create page and the
// remix / edit actions) and keeps a ParamSpec list for Generate → Audio; each ignores what it can't use.
// `sourceAudio` / `referenceAudio` are `audio` params, so the queue uploads them and passes their length as
// `sourceAudioSeconds` / `referenceAudioSeconds`. Results are FLAC: lossless masters for Extend, Replace
// section, stems and the DAW (an MP3's encoder delay would shift every re-encode); exports convert.

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const unit = (v: unknown, d: number): number => clamp(num(v, d), 0, 1)
const r2 = (n: number): number => Math.round(n * 100) / 100

/** First installed file matching the preferences, in their order (unlike `pick`, the official default doesn't jump the queue). */
function firstOf(models: Models, folder: string, prefer: RegExp[], fallback: string): string {
  const files = models[folder] ?? []
  for (const re of prefer) {
    const hit = files.find((f) => re.test(f))
    if (hit) return hit
  }
  return fallback
}

const KEY_ROOTS = ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B']
/** ACE-Step's keyscale list ('C major' … 'B minor'). */
const MUSIC_KEYS = ['major', 'minor'].flatMap((q) => KEY_ROOTS.map((r) => `${r} ${q}`))
const ENHARMONIC: Record<string, string> = { Cb: 'B', Fb: 'E', 'E#': 'F', 'B#': 'C' }

/** 'f#m', 'Bb maj', 'A minor', 'C' → 'F# minor', 'Bb major', 'A minor', 'C major'; undefined when it isn't a key. */
function keyOf(v: unknown): string | undefined {
  const m = /^\s*([A-Ga-g])\s*([#♯b♭]?)\s*(m|min|minor|M|maj|major)?\s*$/.exec(str(v))
  if (!m) return undefined
  const acc = m[2] === '♯' ? '#' : m[2] === '♭' ? 'b' : m[2]
  let root = m[1].toUpperCase() + acc
  root = ENHARMONIC[root] ?? root
  const quality = !m[3] || m[3] === 'M' || /^maj/i.test(m[3]) ? 'major' : 'minor'
  const key = `${root} ${quality}`
  return MUSIC_KEYS.includes(key) ? key : undefined
}

/** A key named in a style prompt ("… in D minor", "F# major ballad"). */
function keyIn(text: string): string | undefined {
  const m = /\b([A-G][#♯b♭]?)[ -]?(major|minor)\b/i.exec(text)
  return m ? keyOf(`${m[1]} ${m[2]}`) : undefined
}

const COMMON_ROOTS = ['C', 'G', 'D', 'A', 'E', 'F', 'Bb', 'Eb', 'Ab', 'B', 'F#', 'Db']
/** No key asked for: one from the seed (so takes differ), minor for dark moods, major for bright ones. */
function seededKey(seed: number, style: string): string {
  const minor = /\b(sad|dark|melanchol\w*|moody|haunt\w*|sorrow\w*|lonely|grief|eerie|sinister|epic|brooding|tragic|gothic|minor)\b/i.test(style)
  const major = /\b(happy|uplift\w*|bright|cheer\w*|joy\w*|sunny|summer|fun|party|playful|major)\b/i.test(style)
  const root = COMMON_ROOTS[Math.floor(seed / 7) % COMMON_ROOTS.length]
  return `${root} ${minor ? 'minor' : major ? 'major' : seed % 2 ? 'minor' : 'major'}`
}

function bpmIn(text: string): number | undefined {
  const m = /\b(\d{2,3})\s*bpm\b/i.exec(text) ?? /\bbpm\s*:?\s*(\d{2,3})\b/i.exec(text)
  return m ? clamp(Number(m[1]), 30, 300) : undefined
}

const BPM_GUESS: [RegExp, number][] = [
  [/drum ?(and|&|n'?) ?bass|\bdnb\b|jungle|footwork|neurofunk/i, 172],
  [/hardstyle|hardcore|gabber/i, 150],
  [/dubstep|\btrap\b|\bdrill\b|phonk/i, 140],
  [/punk|thrash|speed metal|metalcore|ska/i, 165],
  [/techno|trance|house|\bedm\b|dance|disco|electro|eurodance|k-?pop|hyperpop/i, 124],
  [/hip ?hop|boom ?bap|\brap\b|lo-?fi|chillhop/i, 88],
  [/reggae(?!ton)|\bdub\b|dancehall/i, 84],
  [/ballad|ambient|downtempo|\bslow\b|lullaby|meditat\w*|neo-?soul|\bsoul\b|r&b|\brnb\b|cinematic|orchestral/i, 76],
  [/reggaeton|funk|afrobeat|latin|salsa|samba|bossa/i, 104],
  [/metal|rock|grunge|indie|emo/i, 122],
  [/jazz|swing|blues/i, 100],
  [/country|folk|acoustic|bluegrass/i, 96],
  [/pop|synthwave|city pop|anthem/i, 112]
]

/** No BPM given or named in the style: a typical tempo for the genre words. */
function guessBpm(style: string): number {
  return BPM_GUESS.find(([re]) => re.test(style))?.[1] ?? 110
}

/** Languages ACE-Step's encoder takes. */
const ACE_LANGS = ['ar', 'az', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fr', 'he', 'hi', 'hr', 'ht', 'hu', 'id', 'is', 'it', 'ja', 'ko', 'la', 'lt', 'ms', 'ne', 'nl', 'no', 'pa', 'pl', 'pt', 'ro', 'ru', 'sa', 'sk', 'sr', 'sv', 'sw', 'ta', 'te', 'th', 'tl', 'tr', 'uk', 'ur', 'vi', 'yue', 'zh']
const LANG_NAMES: Record<string, string> = {
  en: 'English', zh: 'Chinese', yue: 'Cantonese', ja: 'Japanese', ko: 'Korean', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
  ru: 'Russian', ar: 'Arabic', hi: 'Hindi', tr: 'Turkish', nl: 'Dutch', sv: 'Swedish', pl: 'Polish', uk: 'Ukrainian', vi: 'Vietnamese', th: 'Thai',
  id: 'Indonesian', he: 'Hebrew', el: 'Greek', fa: 'Persian', fi: 'Finnish', da: 'Danish', no: 'Norwegian', cs: 'Czech', ro: 'Romanian', hu: 'Hungarian',
  ms: 'Malay', tl: 'Tagalog', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', ur: 'Urdu', sw: 'Swahili', la: 'Latin', ca: 'Catalan', hr: 'Croatian', sr: 'Serbian',
  bg: 'Bulgarian', sk: 'Slovak', lt: 'Lithuanian', is: 'Icelandic', az: 'Azerbaijani', ne: 'Nepali', pa: 'Punjabi', sa: 'Sanskrit', ht: 'Haitian Creole'
}

/** The vocal language: the ISO code or name asked for, else read from the lyrics' script (Latin script → English). */
function languageOf(v: unknown, lyrics: string): string {
  const s = str(v).trim().toLowerCase()
  if (s && s !== 'auto') {
    if (ACE_LANGS.includes(s)) return s
    const byName = Object.entries(LANG_NAMES).find(([, n]) => n.toLowerCase() === s)?.[0]
    if (byName) return byName
    if (ACE_LANGS.includes(s.slice(0, 2))) return s.slice(0, 2)
  }
  const t = lyrics.replace(/\[[^\]]*\]/g, '')
  if (/[぀-ヿ]/.test(t)) return 'ja'
  if (/[가-힯]/.test(t)) return 'ko'
  if (/[一-鿿]/.test(t)) return 'zh'
  if (/[Ѐ-ӿ]/.test(t)) return 'ru'
  if (/[؀-ۿ]/.test(t)) return 'ar'
  if (/[ऀ-ॿ]/.test(t)) return 'hi'
  if (/[฀-๿]/.test(t)) return 'th'
  if (/[֐-׿]/.test(t)) return 'he'
  if (/[Ͱ-Ͽ]/.test(t)) return 'el'
  return 'en'
}

const isInstrumental = (lyrics: string): boolean => !lyrics.trim() || /^\[?\s*instrumental\s*\]?$/i.test(lyrics.trim())

/** Tempo / key / language written into a text-only model's style ("English, dream pop, … 92 BPM, D minor"), unless already there. */
function styleWith(style: string, o: { bpm?: number; key?: string; language?: string }): string {
  let s = style.trim().replace(/[.,;\s]+$/, '')
  if (o.language && !new RegExp(`\\b${o.language}\\b`, 'i').test(s)) s = `${o.language}, ${s}`
  if (o.bpm && !/\bbpm\b/i.test(s)) s += `, ${o.bpm} BPM`
  if (o.key && !/\b(major|minor)\b/i.test(s)) s += `, ${o.key}`
  return s
}

// ─── Shared param specs ──────────────────────────────────────────────────────

const MUSIC_GROUP = 'Music'
const CREATIVITY_GROUP = 'Creativity'
const SOURCE_GROUP = 'Source audio'
const withSource = { key: 'sourceAudio', truthy: true }

function qualityParam(fast: string, max: string): ParamSpec {
  return { key: 'quality', label: 'Quality', type: 'select', default: 'fast', options: [{ value: 'fast', label: fast }, { value: 'max', label: max }] }
}

function musicParams(o: { key?: boolean; timeSignature?: boolean; language?: boolean } = {}): ParamSpec[] {
  const auto = { value: '', label: 'Auto' }
  return [
    adv({ key: 'bpm', label: 'BPM', type: 'int', default: 0, min: 0, max: 300, zeroLabel: 'Auto', group: MUSIC_GROUP }),
    ...(o.key === false ? [] : [adv({ key: 'key', label: 'Key', type: 'select', default: '', options: [auto, ...MUSIC_KEYS.map((k) => ({ value: k, label: k }))], group: MUSIC_GROUP })]),
    ...(o.timeSignature
      ? [adv({ key: 'timeSignature', label: 'Time signature', type: 'select', default: '', options: [auto, { value: '2', label: '2/4' }, { value: '3', label: '3/4' }, { value: '4', label: '4/4' }, { value: '6', label: '6/8' }], group: MUSIC_GROUP })]
      : []),
    ...(o.language === false
      ? []
      : [
          adv({
            key: 'language',
            label: 'Vocal language',
            type: 'select',
            default: '',
            options: [{ value: '', label: 'Auto (from the lyrics)' }, ...Object.entries(LANG_NAMES).map(([value, label]) => ({ value, label }))],
            group: MUSIC_GROUP
          })
        ])
  ]
}

function creativityParams(keys: ('weirdness' | 'styleInfluence' | 'variety')[]): ParamSpec[] {
  const specs: Record<string, ParamSpec> = {
    weirdness: adv({ key: 'weirdness', label: 'Weirdness', type: 'number', default: 0.5, min: 0, max: 1, step: 0.05, group: CREATIVITY_GROUP, help: 'Higher takes more surprising turns (sampling temperature).' }),
    styleInfluence: adv({ key: 'styleInfluence', label: 'Style influence', type: 'number', default: 0.5, min: 0, max: 1, step: 0.05, group: CREATIVITY_GROUP, help: 'How strictly it follows the style (guidance).' }),
    variety: adv({ key: 'variety', label: 'Variety', type: 'number', default: 0.5, min: 0, max: 1, step: 0.05, group: CREATIVITY_GROUP, help: 'How widely it samples its options (top-p / top-k).' })
  }
  return keys.map((k) => specs[k])
}

// ─── Replace section / Extend: RePaint with core nodes ───────────────────────

/** Latent frames per second of ACE-Step 1.5 and YuE2 (48 kHz / 1920). */
const AUDIO_FPS = 25
/** LatentCut's largest amount: "to the end". */
const TO_END = 16384

/**
 * A flow model's sigmas for ComfyUI's `simple` or `sgm_uniform` schedule with a time shift (ModelSamplingAuraFlow
 * etc., multiplier 1), and BasicScheduler's `denoise` (a longer schedule's tail).
 */
function flowSigmas(shift: number, scheduler: 'simple' | 'sgm_uniform', steps: number, denoise = 1): number[] {
  const sigma = (t: number): number => (shift === 1 ? t : (shift * t) / (1 + (shift - 1) * t))
  const total = denoise < 1 ? Math.max(steps, Math.floor(steps / Math.max(0.01, denoise))) : steps
  const s: number[] = []
  if (scheduler === 'simple') {
    const ss = 1000 / total
    for (let x = 0; x < total; x++) s.push(sigma((1000 - Math.floor(x * ss)) / 1000))
  } else {
    const start = sigma(1)
    const end = sigma(0.001)
    for (let x = 0; x < total; x++) s.push(sigma(start + ((end - start) * x) / total))
  }
  s.push(0)
  return denoise < 1 ? s.slice(-(steps + 1)) : s
}

/** Multiply a latent by any factor (LatentMultiply takes at most 10 per node). */
function scaleLatent(g: Graph, x: Link, f: number): Link {
  if (Math.abs(f - 1) < 1e-9) return x
  const n = Math.max(1, Math.ceil(Math.log(Math.abs(f)) / Math.log(9.9)))
  const each = Math.sign(f) * Math.abs(f) ** (1 / n)
  for (let i = 0; i < n; i++) x = out(g.add('LatentMultiply', { samples: x, multiplier: each }))
  return x
}

/** `gen` for latent frames [from, to), `keep` elsewhere (to unset = to the end). */
function spliceLatent(g: Graph, keep: Link, gen: Link, from: number, to?: number): Link {
  const cut = (samples: Link, index: number, amount: number): Link => out(g.add('LatentCut', { samples, dim: 'x', index, amount }))
  const parts: Link[] = []
  if (from > 0) parts.push(cut(keep, 0, from))
  parts.push(from > 0 || to !== undefined ? cut(gen, from, to === undefined ? TO_END : Math.max(1, to - from)) : gen)
  if (to !== undefined) parts.push(cut(keep, to, TO_END))
  return parts.reduce((a, b) => out(g.add('LatentConcat', { samples1: a, samples2: b, dim: 'x' })))
}

export interface RepaintOpts {
  model: Link
  positive: Link
  negative: Link
  cfg: number
  sampler: string
  /** The whole schedule (`flowSigmas`), ending at 0. */
  sigmas: number[]
  seed: number
  /** Where sampling starts: the source, or the source cut at the extend point + an empty tail. */
  latent: Link
  /** The audio that survives (same length as `latent`). */
  keep: Link
  /** Latent frames [from, to) are generated; `to` unset = to the end. */
  from: number
  to?: number
  /** Put the kept frames back every N steps (1 = every step). */
  every?: number
  title?: string
}

/**
 * Regenerate a time range of an audio latent and keep the rest exactly (Replace section, Extend).
 * ComfyUI's SetLatentNoiseMask can't mask 1-D audio latents (its 4-D mask breaks `reshape_mask`), so this
 * is RePaint with core nodes: the schedule runs in short SamplerCustomAdvanced segments, and after each one
 * the kept frames go back in, noised to that segment's last sigma with the sampler's own noise. AddNoise
 * gives σ·n + (1−σ)·x; samplers hand each other x_σ / (1−σ), hence the scaling. Audio latent formats are
 * unscaled, so no latent-format shift gets in the way.
 */
export function repaintSampling(g: Graph, o: RepaintOpts): Link {
  const noise = out(g.add('RandomNoise', { noise_seed: o.seed }))
  const quiet = out(g.add('DisableNoise', {}))
  const guider = out(g.add('CFGGuider', { model: o.model, positive: o.positive, negative: o.negative, cfg: o.cfg }))
  const sampler = out(g.add('KSamplerSelect', { sampler_name: o.sampler }))
  const fmt = (n: number): string => n.toFixed(6)
  const n = o.sigmas.length - 1
  const every = Math.max(1, Math.round(o.every ?? 1))
  let x = o.latent
  for (let i = 0; i < n; i += every) {
    const j = Math.min(n, i + every)
    const seg = out(g.add('ManualSigmas', { sigmas: o.sigmas.slice(i, j + 1).map(fmt).join(', ') }))
    x = out(g.add('SamplerCustomAdvanced', { noise: i === 0 ? noise : quiet, guider, sampler, sigmas: seg, latent_image: x }, o.title ?? 'Repainting'))
    const s = Number(fmt(o.sigmas[j]))
    let known = o.keep
    if (s > 0) {
      const at = out(g.add('ManualSigmas', { sigmas: `${fmt(s)}, 0` }))
      known = scaleLatent(g, out(g.add('AddNoise', { model: o.model, noise, sigmas: at, latent_image: o.keep })), 1 / (1 - s))
    }
    x = spliceLatent(g, known, x, o.from, o.to)
  }
  return x
}

/** Frames [from, to) to regenerate for Replace section; `to` unset when the range reaches the end. */
function repaintRange(p: Params): { from: number; to?: number } {
  const start = Math.max(0, num(p.repaintStart, 0))
  const end = num(p.repaintEnd, 0)
  const total = num(p.sourceAudioSeconds, 0)
  return { from: Math.round(start * AUDIO_FPS), to: total && end >= total - 0.05 ? undefined : Math.round(end * AUDIO_FPS) }
}

/** An audio file looped (and trimmed) to `seconds`, so a short reference covers the whole song. */
function loopAudio(g: Graph, name: string, own: number, seconds: number): Link {
  let audio: Link = out(g.add('LoadAudio', { audio: name }))
  if (own > 0 && own < seconds - 0.5) {
    const one = audio
    for (let i = 1; i < Math.min(12, Math.ceil(seconds / own)); i++) audio = out(g.add('AudioConcat', { audio1: audio, audio2: one, direction: 'after' }))
  }
  return out(g.add('TrimAudioDuration', { audio, start_index: 0, duration: seconds }))
}

function saveAudio(g: Graph, audio: Link, prefix: string): void {
  g.add('SaveAudio', { audio, filename_prefix: `stitch/${prefix}` })
}

// ─── ACE-Step 1.5 ────────────────────────────────────────────────────────────

const ACE_DIT = /acestep_v1\.5|ace_?step.?1\.5/i
/** The all-in-one checkpoint (turbo DiT + 0.6B encoder + 1.7B planner + VAE). */
const ACE_AIO = /ace_?step.?1\.5.*aio/i
const ACE_BUNDLED = { folder: 'checkpoints', match: ACE_AIO }

type AceVariant = 'turbo' | 'sft' | 'base'
const aceVariant = (name: string): AceVariant => (/sft/i.test(name) ? 'sft' : /base/i.test(name) ? 'base' : 'turbo')

/** The DiT: the user's pick, else by quality — Max: XL SFT → XL base → base → turbo; Fast: XL turbo → turbo → the others. */
function aceModel(m: Models, p: Params, max: boolean): { unet?: string; ckpt?: string; variant: AceVariant } {
  const unets = (m.diffusion_models ?? []).filter((f) => ACE_DIT.test(f))
  const ckpts = (m.checkpoints ?? []).filter((f) => ACE_AIO.test(f))
  const explicit = str(p.model)
  if (explicit) return ckpts.includes(explicit) ? { ckpt: explicit, variant: aceVariant(explicit) } : { unet: explicit, variant: aceVariant(explicit) }
  const order = max ? [/xl_sft/i, /xl_base/i, /v1\.5_base/i, /xl_turbo/i, /turbo/i] : [/xl_turbo/i, /v1\.5_turbo/i, /turbo/i, /xl_sft/i, /xl_base/i, /base/i]
  for (const re of order) {
    const hit = unets.find((f) => re.test(f))
    if (hit) return { unet: hit, variant: aceVariant(hit) }
  }
  if (unets[0]) return { unet: unets[0], variant: aceVariant(unets[0]) }
  if (ckpts[0]) return { ckpt: ckpts[0], variant: 'turbo' }
  return { unet: max ? 'acestep_v1.5_xl_sft_bf16.safetensors' : 'acestep_v1.5_turbo.safetensors', variant: max ? 'sft' : 'turbo' }
}

const aceParams: ParamSpec[] = [
  { key: 'prompt', label: 'Style', type: 'prompt', required: true, help: 'Genre, mood, instruments, vocals — e.g. “dark synthwave, pulsing bass, breathy female vocals, 100 BPM”' },
  { key: 'lyrics', label: 'Lyrics', type: 'text', default: '', help: 'Tag sections with [Verse], [Chorus], [Bridge]… Leave empty (or [Instrumental]) for an instrumental.' },
  { key: 'duration', label: 'Length (s)', type: 'number', default: 0, min: 0, max: 600, step: 5, zeroLabel: 'Auto (from the lyrics)', help: 'With Extend: the seconds to add.' },
  qualityParam('Fast · turbo, 8 steps', 'Max · SFT / base model, 50 steps'),
  adv({ key: 'negative', label: 'Exclude styles', type: 'text', default: '', group: 'main', help: 'Steers away from these with an SFT / base model (Max); turbo models ignore it.' }),
  ...musicParams({ timeSignature: true }),
  ...creativityParams(['weirdness', 'styleInfluence', 'variety']),
  adv({ key: 'sourceAudio', label: 'Source audio', type: 'audio', group: SOURCE_GROUP, help: 'A track to cover, remix, remaster, extend or edit.' }),
  adv({ key: 'sourceStrength', label: 'Audio influence', type: 'number', default: 0.5, min: 0, max: 1, step: 0.05, group: SOURCE_GROUP, showIf: withSource, help: 'How much of the source survives: 0 = a new take, 1 = unchanged.' }),
  adv({
    key: 'coverMode',
    label: 'Cover',
    type: 'select',
    default: '',
    options: [
      { value: '', label: 'Off — remix the sound' },
      { value: 'full', label: 'Follow its melody and structure' }
    ],
    group: SOURCE_GROUP,
    showIf: withSource,
    help: 'Follows the source’s own musical tokens — for covers, remasters and new words on the same tune.'
  }),
  adv({ key: 'repaintStart', label: 'Replace from (s)', type: 'number', default: 0, min: 0, max: 600, step: 0.5, group: SOURCE_GROUP, showIf: withSource }),
  adv({ key: 'repaintEnd', label: 'Replace until (s)', type: 'number', default: 0, min: 0, max: 600, step: 0.5, zeroLabel: 'Off', group: SOURCE_GROUP, showIf: withSource, help: 'Regenerates only this range; the rest stays exactly as it is.' }),
  adv({ key: 'extendFrom', label: 'Extend from (s)', type: 'number', default: 0, min: 0, max: 600, step: 0.5, zeroLabel: 'Off', group: SOURCE_GROUP, showIf: withSource, help: 'Keeps the source up to here and continues it for “Length” more seconds.' }),
  adv({ key: 'referenceAudio', label: 'Reference audio', type: 'audio', group: SOURCE_GROUP, help: 'A song whose sound and structure it follows (ACE-Step’s reference is a cover-style reference).' }),
  adv({ key: 'model', label: 'Model', type: 'model', folder: 'diffusion_models', group: 'sampling', placeholder: 'Automatic (by quality)' }),
  adv({ key: 'steps', label: 'Steps', type: 'int', default: 0, min: 0, max: 100, zeroLabel: 'Auto', group: 'sampling' }),
  adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 0, min: 0, max: 15, step: 0.1, zeroLabel: 'Auto', group: 'sampling', help: 'SFT / base models only — turbo models run at 1.' }),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

/**
 * ACE-Step 1.5 (ComfyUI's native nodes, mirroring the official ace_step1_5 templates). Text to music: the
 * 5 Hz planner LM writes audio codes from style + lyrics + metas, the DiT renders them. With a source: audio to
 * audio at `1 − sourceStrength` denoise; `coverMode` adds ReferenceTimbreAudio (the DiT follows the source's own
 * semantic tokens — ComfyUI's port uses one latent for timbre and structure). Replace section and Extend use
 * `repaintSampling` with the planner off (the DiT fills in around the kept audio).
 */
const aceStep: RecipeDef = {
  id: 'ace-step-music',
  name: 'ACE-Step 1.5 Music',
  kind: 'audio',
  mode: 'text',
  family: 'ACE-Step',
  baseModelMatch: RECIPE_BASES['ace-step-music'],
  description: 'Full songs with vocals or instrumentals from a style and lyrics in seconds; covers, remixes, extends and section edits.',
  estSeconds: 40,
  params: aceParams,
  requires: [
    { folder: 'diffusion_models', label: 'ACE-Step 1.5 model', match: ACE_DIT, or: ACE_BUNDLED },
    { folder: 'text_encoders', label: 'ACE 0.6B text encoder', match: /qwen_0\.6b_ace/i, or: ACE_BUNDLED },
    { folder: 'text_encoders', label: 'ACE song planner (1.7B or 4B)', match: /qwen_(1\.7b|4b)_ace/i, or: ACE_BUNDLED },
    { folder: 'vae', label: 'ACE 1.5 VAE', match: /ace_1\.5_vae/i, or: ACE_BUNDLED }
  ],
  build(p0, m) {
    const p = withDefaults(aceParams, p0)
    const g = new Graph()
    const max = str(p.quality) === 'max'
    const v = aceModel(m, p, max)
    let model: Link
    let clip: Link
    let vae: Link
    if (v.ckpt) {
      const ck = g.add('CheckpointLoaderSimple', { ckpt_name: v.ckpt })
      ;[model, clip, vae] = [out(ck, 0), out(ck, 1), out(ck, 2)]
    } else {
      model = out(g.add('UNETLoader', { unet_name: v.unet, weight_dtype: 'default' }))
      const planner = firstOf(m, 'text_encoders', max ? [/qwen_4b_ace/i, /qwen_1\.7b_ace/i] : [/qwen_1\.7b_ace/i, /qwen_4b_ace/i], max ? 'qwen_4b_ace15.safetensors' : 'qwen_1.7b_ace15.safetensors')
      clip = out(g.add('DualCLIPLoader', { clip_name1: firstOf(m, 'text_encoders', [/qwen_0\.6b_ace/i], 'qwen_0.6b_ace15.safetensors'), clip_name2: planner, type: 'ace', device: 'default' }))
      vae = out(g.add('VAELoader', { vae_name: firstOf(m, 'vae', [/ace_1\.5_vae/i], 'ace_1.5_vae.safetensors') }))
    }
    model = out(g.add('ModelSamplingAuraFlow', { model, shift: 3 }))

    const seed = num(p.seed, 0)
    const style = str(p.prompt)
    const lyrics = isInstrumental(str(p.lyrics)) ? '[Instrumental]' : str(p.lyrics).trim()
    const bpm = Math.round(num(p.bpm, 0) > 0 ? clamp(num(p.bpm, 0), 30, 300) : (bpmIn(style) ?? guessBpm(style)))
    const key = keyOf(p.key) ?? keyIn(style) ?? seededKey(seed, style)
    const ts = ['2', '3', '4', '6'].includes(str(p.timeSignature)) ? str(p.timeSignature) : /\b(waltz|3\/4)\b/i.test(style) ? '3' : /\b6\/8\b/.test(style) ? '6' : '4'
    const language = languageOf(p.language, lyrics === '[Instrumental]' ? '' : lyrics)
    const [w, s, vr] = [unit(p.weirdness, 0.5), unit(p.styleInfluence, 0.5), unit(p.variety, 0.5)]

    const source = str(p.sourceAudio)
    const sourceSeconds = num(p.sourceAudioSeconds, 0)
    const extendAt = source && num(p.extendFrom, 0) > 0 ? (sourceSeconds ? Math.min(num(p.extendFrom, 0), sourceSeconds) : num(p.extendFrom, 0)) : 0
    const repaint = !!source && !extendAt && num(p.repaintEnd, 0) > num(p.repaintStart, 0)
    const added = num(p.duration, 0) > 0 ? num(p.duration, 0) : 30
    const seconds = extendAt
      ? extendAt + added
      : source
        ? sourceSeconds || num(p.duration, 0) || 120
        : num(p.duration, 0) > 0
          ? num(p.duration, 0)
          : estimateSongSeconds(lyrics, bpm)
    const cover = !!source && !extendAt && !!str(p.coverMode)
    const reference = !source ? str(p.referenceAudio) : ''

    const encode = (tags: string, codes: boolean, words = lyrics): Link =>
      out(
        g.add('TextEncodeAceStepAudio1.5', {
          clip, tags, lyrics: words, seed, bpm, duration: Math.round(seconds * 10) / 10, timesignature: ts, language, keyscale: key,
          generate_audio_codes: codes, cfg_scale: r2(1 + 2 * s), temperature: r2(0.55 + 0.6 * w), top_p: r2(0.8 + 0.2 * vr), top_k: vr < 0.25 ? 20 : vr < 0.45 ? 50 : 0, min_p: 0
        })
      )
    // The planner LM only for text to music: with audio to follow, the DiT takes its tokens from that audio.
    let positive = encode(style, !source && !reference)
    const src = source ? out(g.add('VAEEncodeAudio', { audio: out(g.add('LoadAudio', { audio: source })), vae })) : undefined
    if (cover && src) positive = out(g.add('ReferenceTimbreAudio', { conditioning: positive, latent: src }))
    if (reference) {
      const ref = out(g.add('VAEEncodeAudio', { audio: loopAudio(g, reference, num(p.referenceAudioSeconds, 0), seconds), vae }))
      positive = out(g.add('ReferenceTimbreAudio', { conditioning: positive, latent: ref }))
    }
    const turbo = v.variant === 'turbo'
    const cfg = turbo ? 1 : num(p.cfg, 0) > 0 ? num(p.cfg, 0) : r2((v.variant === 'sft' ? 4 : 3) + 6 * s)
    let negative = out(g.add('ConditioningZeroOut', { conditioning: positive }))
    const exclude = str(p.negative).trim()
    // Exclude styles: averaged into the unconditional side next to ACE's null condition (CFG models only).
    if (!turbo && exclude) negative = out(g.add('ConditioningCombine', { conditioning_1: negative, conditioning_2: encode(exclude, false, lyrics === '[Instrumental]' ? lyrics : '') }))
    const steps = num(p.steps, 0) > 0 ? Math.round(num(p.steps, 0)) : turbo ? 8 : max ? 50 : 30

    let samples: Link
    if (src && (extendAt || repaint)) {
      let latent = src
      let range: { from: number; to?: number }
      if (extendAt) {
        const from = Math.round(extendAt * AUDIO_FPS)
        const kept = out(g.add('LatentCut', { samples: src, dim: 'x', index: 0, amount: from }))
        const tail = out(g.add('EmptyAceStep1.5LatentAudio', { seconds: Math.max(1, added), batch_size: 1 }))
        latent = out(g.add('LatentConcat', { samples1: kept, samples2: tail, dim: 'x' }))
        range = { from }
      } else range = repaintRange(p)
      const editSteps = turbo ? steps : Math.min(steps, 32)
      const denoise = repaint ? clamp(1 - unit(p0.sourceStrength, 0), 0.05, 1) : 1
      samples = repaintSampling(g, {
        model, positive, negative, cfg, sampler: 'euler', seed, latent, keep: latent, ...range,
        sigmas: flowSigmas(3, 'simple', editSteps, denoise), every: editSteps > 16 ? 2 : 1, title: extendAt ? 'Extending' : 'Replacing the section'
      })
    } else {
      const latent = src ?? out(g.add('EmptyAceStep1.5LatentAudio', { seconds, batch_size: 1 }))
      // Measured on ACE-Step turbo (chroma vs source): 0.75 ≈ remaster (0.98), 0.5 ≈ same tune in a new sound, 0.4 ≈ loose remix (0.5), 0 = new take.
      const denoise = src ? clamp(1 - unit(p.sourceStrength, 0.5), 0.05, 1) : 1
      samples = out(g.add('KSampler', { model, positive, negative, latent_image: latent, seed, steps, cfg, sampler_name: 'euler', scheduler: 'simple', denoise }, src ? 'Remixing' : 'Rendering the song'))
    }
    saveAudio(g, out(g.add('VAEDecodeAudio', { samples, vae })), 'music')
    return g
  }
}

// ─── Stable Audio 3 ──────────────────────────────────────────────────────────

const saParams: ParamSpec[] = [
  { key: 'prompt', label: 'Sound description', type: 'prompt', required: true, help: 'e.g. “heavy wooden door creaks open in a stone hall, echo” or “punchy 808 kick with a long tail”' },
  {
    key: 'soundCategory',
    label: 'Kind of sound',
    type: 'select',
    default: 'sfx',
    options: [
      { value: 'sfx', label: 'Sound effect / ambience' },
      { value: 'one-shot', label: 'One-shot sample' },
      { value: 'instrument', label: 'Instrument / loop' },
      { value: 'music', label: 'Instrumental music' }
    ]
  },
  {
    key: 'soundType',
    label: 'Shape',
    type: 'select',
    default: '',
    options: [
      { value: '', label: 'Free' },
      { value: 'one-shot', label: 'One-shot' },
      { value: 'loop', label: 'Loop (whole bars)' }
    ]
  },
  { key: 'duration', label: 'Length (s)', type: 'number', default: 0, min: 0, max: 190, step: 0.5, zeroLabel: 'Auto (by kind)' },
  qualityParam('Fast · distilled, 8 steps', 'Max · base model, 50 steps'),
  adv({ key: 'negative', label: 'Exclude', type: 'text', default: '', group: 'main', help: 'Used by the base models (Max); the distilled ones ignore it.' }),
  ...musicParams({ language: false }),
  ...creativityParams(['styleInfluence']),
  adv({ key: 'model', label: 'Checkpoint', type: 'model', folder: 'checkpoints', group: 'sampling', placeholder: 'Automatic (by kind and quality)' }),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

/** Default length per kind of sound (seconds; loops: bars at the tempo). */
function soundSeconds(cat: string, shape: string, bpm: number | undefined): number {
  if (shape === 'one-shot' || cat === 'one-shot') return 2
  if (shape === 'loop') return bpm ? (240 / bpm) * 4 : 8
  return cat === 'music' ? 60 : cat === 'instrument' ? 12 : 5
}

/**
 * Stable Audio 3 (official templates' prompt format: "<description>. BPM: X. Length: N seconds"). Sound effects
 * and one-shots prefer the small SFX model, music / instruments the medium one, then whatever is installed;
 * Max takes the non-distilled base variant (50 steps, real CFG and the negative prompt). Loops snap to whole
 * bars at the tempo; the output is trimmed to the exact length.
 */
const stableAudio: RecipeDef = {
  id: 'stable-audio-sfx',
  name: 'Stable Audio 3',
  kind: 'audio',
  mode: 'text',
  family: 'Stable Audio',
  baseModelMatch: RECIPE_BASES['stable-audio-sfx'],
  description: 'Sound effects, ambiences, one-shots, loops and instrumental beds from a description.',
  estSeconds: 20,
  params: saParams,
  requires: [
    { folder: 'checkpoints', label: 'Stable Audio 3 checkpoint', match: /stable_audio_3/i },
    { folder: 'text_encoders', label: 'T5Gemma encoder', match: /t5gemma/i }
  ],
  build(p0, m) {
    const p = withDefaults(saParams, p0)
    const g = new Graph()
    const max = str(p.quality) === 'max'
    const cat = str(p.soundCategory, 'sfx')
    const shape = str(p.soundType)
    const loop = shape === 'loop'
    const effects = cat === 'sfx' || cat === 'one-shot' || shape === 'one-shot'
    const sizes = effects ? ['small_sfx', 'medium', 'small_music'] : ['medium', 'small_music', 'small_sfx']
    const prefer = sizes.flatMap((n) => {
      const distilled = new RegExp(`stable_audio_3_${n}(?!_base)`, 'i')
      const base = new RegExp(`stable_audio_3_${n}_base`, 'i')
      return max ? [base, distilled] : [distilled, base]
    })
    const ckpt = str(p.model) || firstOf(m, 'checkpoints', [...prefer, /stable_audio_3/i], effects ? 'stable_audio_3_small_sfx.safetensors' : 'stable_audio_3_medium.safetensors')
    const baseModel = /_base/i.test(ckpt)

    const text = str(p.prompt).trim()
    const tempo = loop || cat === 'music' || cat === 'instrument'
    const bpm = tempo ? Math.round(num(p.bpm, 0) > 0 ? clamp(num(p.bpm, 0), 30, 300) : (bpmIn(text) ?? guessBpm(text))) : undefined
    let seconds = num(p.duration, 0) > 0 ? num(p.duration, 0) : soundSeconds(cat, shape, bpm)
    if (loop && bpm) {
      const bar = 240 / bpm
      seconds = Math.max(1, Math.round(seconds / bar)) * bar
    }
    seconds = clamp(seconds, 0.5, 190)
    const key = keyOf(p.key)
    let desc = text.replace(/\s*(bpm\s*:?\s*\d+|length\s*:?\s*\d+\s*s(ec(ond)?s?)?)\.?/gi, '').replace(/[.\s]+$/, '')
    if (loop && !/\bloop\b/i.test(desc)) desc += ' loop'
    if (key && !/\b(major|minor)\b/i.test(desc)) desc += ` in ${key}`
    const prompt = `${desc}. ${bpm ? `BPM: ${bpm}. ` : ''}Length: ${Math.max(1, Math.round(seconds))} seconds`

    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: ckpt })
    const clip = out(g.add('CLIPLoader', { clip_name: firstOf(m, 'text_encoders', [/t5gemma/i], 't5gemma_b_b_ul2.safetensors'), type: 'stable_audio', device: 'default' }))
    const positive = out(g.add('CLIPTextEncode', { clip, text: prompt }))
    const negative = out(g.add('CLIPTextEncode', { clip, text: baseModel ? str(p.negative) : '' }))
    const latent = out(g.add('EmptyLatentAudio', { seconds: Math.max(1, Math.ceil(seconds * 10) / 10 + 0.2), batch_size: 1 }))
    const samples = out(
      g.add('KSampler', {
        model: out(ck, 0), positive, negative, latent_image: latent, seed: num(p.seed, 0),
        steps: baseModel ? 50 : 8, cfg: baseModel ? r2(4 + 6 * unit(p.styleInfluence, 0.5)) : 1, sampler_name: 'lcm', scheduler: 'simple', denoise: 1
      }, 'Rendering the sound')
    )
    const audio = out(g.add('VAEDecodeAudio', { samples, vae: out(ck, 2) }))
    saveAudio(g, out(g.add('TrimAudioDuration', { audio, start_index: 0, duration: Math.round(seconds * 1000) / 1000 })), 'sound')
    return g
  }
}

// ─── YuE2 ────────────────────────────────────────────────────────────────────

const yue2Params: ParamSpec[] = [
  { key: 'prompt', label: 'Style & genre', type: 'prompt', required: true, help: 'Genre, mood, instruments, vocal type, language and BPM — e.g. “English, warm piano pop, expressive female vocals, 88 BPM”' },
  { key: 'lyrics', label: 'Lyrics', type: 'text', default: '', help: 'Tag sections with [Verse], [Chorus], [Bridge]… The song follows the lyrics’ structure and length.' },
  { key: 'duration', label: 'Max length (s)', type: 'number', default: 0, min: 0, max: 360, step: 10, zeroLabel: 'Auto (from the lyrics)', help: 'An upper limit — the song ends when the lyrics do.' },
  qualityParam('Fast · int8, 32 steps', 'Max · bf16 when installed, 50 steps'),
  adv({ key: 'plan', label: 'Plan melody & chords first', type: 'bool', default: true, group: MUSIC_GROUP, help: 'Writes an ABC score before rendering: better structure, a little slower.' }),
  adv({ key: 'mode', label: 'Planning', type: 'select', default: 'full', group: MUSIC_GROUP, options: [{ value: 'full', label: 'Melody + chords' }, { value: 'melody', label: 'Melody only' }] }),
  ...musicParams(),
  ...creativityParams(['weirdness', 'styleInfluence', 'variety']),
  adv({ key: 'sourceAudio', label: 'Song to cover', type: 'audio', group: SOURCE_GROUP, help: 'Its melody is transcribed (SheetSage2) and sung again with your style and lyrics.' }),
  adv({
    key: 'coverMode',
    label: 'Cover keeps',
    type: 'select',
    default: 'melody',
    options: [
      { value: 'melody', label: 'The melody' },
      { value: 'full', label: 'Melody and chords' }
    ],
    group: SOURCE_GROUP,
    showIf: withSource
  }),
  adv({ key: 'model', label: 'Checkpoint', type: 'model', folder: 'checkpoints', group: 'sampling', placeholder: 'Automatic (by quality)' }),
  adv({ key: 'steps', label: 'Steps', type: 'int', default: 0, min: 0, max: 80, zeroLabel: 'Auto', group: 'sampling' }),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

/**
 * YuE2 (multimodal-art-projection, Sept 2026) through ComfyUI's native nodes (comfy_extras/nodes_yue2.py,
 * ComfyUI ≥ 0.36), mirroring the official "YuE2: Text to Music" and "Music Cover" templates: optional ABC
 * planning (or a SheetSage2 transcription of the song to cover) → music tokens → 32-step dpm_2 render → audio
 * VAE, all from one checkpoint. Tempo, key and language are written into the style (it has no separate inputs).
 */
const yue2: RecipeDef = {
  id: 'yue2-music',
  name: 'YuE2 Songs',
  kind: 'audio',
  mode: 'text',
  family: 'YuE',
  baseModelMatch: RECIPE_BASES['yue2-music'],
  description: 'Complete songs with sung vocals from your lyrics and a style description, up to 6 minutes; melody-true covers of a song.',
  estSeconds: 120,
  params: yue2Params,
  requires: [
    { folder: 'checkpoints', label: 'YuE2 checkpoint', match: /yue2/i },
    { folder: 'audio_encoders', label: 'SheetSage2 (melody covers)', match: /sheetsage/i, optional: true }
  ],
  build(p0, m) {
    const p = withDefaults(yue2Params, p0)
    const g = new Graph()
    const max = str(p.quality) === 'max'
    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: str(p.model) || firstOf(m, 'checkpoints', max ? [/yue2.*bf16/i, /yue2/i] : [/yue2.*int8/i, /yue2/i], 'yue2_3b_int8_convrot.safetensors') })
    const clip = out(ck, 1)
    const seed = num(p.seed, 0)
    const lyrics = isInstrumental(str(p.lyrics)) ? '' : str(p.lyrics).trim()
    const [w, s, vr] = [unit(p.weirdness, 0.5), unit(p.styleInfluence, 0.5), unit(p.variety, 0.5)]
    const bpm = num(p.bpm, 0) > 0 ? Math.round(clamp(num(p.bpm, 0), 30, 300)) : undefined
    const language = lyrics ? LANG_NAMES[languageOf(p.language, lyrics)] : undefined
    const style = styleWith(str(p.prompt), { bpm, key: keyOf(p.key), language })
    const source = str(p.sourceAudio)
    const sourceSeconds = num(p.sourceAudioSeconds, 0)
    let mode = str(p.mode, 'full') === 'melody' ? 'melody' : 'full'
    let abc: Link | string = ''
    if (source) {
      if (m.audio_encoders && !m.audio_encoders.some((f) => /sheetsage/i.test(f))) throw new Error('Melody covers with YuE2 need SheetSage2 — install it under Models (YuE2).')
      mode = str(p.coverMode) === 'full' ? 'full' : 'melody'
      const encoder = out(g.add('AudioEncoderLoader', { audio_encoder_name: firstOf(m, 'audio_encoders', [/sheetsage/i], 'sheetsage2_bf16.safetensors') }))
      abc = out(g.add('SheetSage2AudioToABC', { audio_encoder: encoder, audio: out(g.add('LoadAudio', { audio: source })), mode }))
    } else if (p.plan !== false) {
      abc = out(g.add('YuE2GenerateABC', { clip, style, lyrics, seed, mode, max_abc_tokens: 8192, temperature: r2(0.5 + 0.4 * w), top_p: 0.9, top_k: 30, repetition_penalty: 1.005, penalty_window: 100 }, 'Writing the score'))
    }
    const maxDuration =
      num(p.duration, 0) > 0 ? clamp(num(p.duration, 0), 10, 360) : source && sourceSeconds ? Math.min(360, Math.round(sourceSeconds + 10)) : Math.min(360, Math.round(estimateSongSeconds(lyrics, bpm) * 1.3) + 10)
    const music = g.add('YuE2GenerateMusic', {
      clip, style, lyrics, abc, seed, mode, max_duration: maxDuration, temperature: r2(0.8 + 0.4 * w), top_p: r2(Math.min(1, 0.9 + 0.1 * vr)), top_k: Math.round(50 + 100 * vr), repetition_penalty: 1.2,
      // Guidance for style and lyrics: off at the default (as in the ABC workflow), mild above it.
      cfg_scale: s > 0.5 ? r2(1 + (s - 0.5) * 0.8) : undefined
    }, 'Composing the song')
    const negative = out(g.add('ConditioningZeroOut', { conditioning: out(music, 0) }))
    const latent = out(g.add('EmptyYuE2LatentAudio', { seconds: out(music, 1), batch_size: 1 }))
    const steps = num(p.steps, 0) > 0 ? Math.round(num(p.steps, 0)) : max ? 50 : 32
    const samples = out(
      g.add('KSampler', { model: out(ck, 0), positive: out(music, 0), negative, latent_image: latent, seed, steps, cfg: 1, sampler_name: 'dpm_2', scheduler: 'sgm_uniform', denoise: 1 }, source ? 'Singing the cover' : 'Rendering the song')
    )
    saveAudio(g, out(g.add('VAEDecodeAudio', { samples, vae: out(ck, 2) })), 'song')
    return g
  }
}

// ─── MiniMax Music 3 ─────────────────────────────────────────────────────────

const minimaxParams: ParamSpec[] = [
  {
    key: 'prompt',
    label: 'Caption',
    type: 'prompt',
    required: true,
    help: 'Style, mood, vocals and arrangement — best in three parts: “Global Metadata: …”, “Vocal Details: …”, “Arrangement: …”.'
  },
  { key: 'lyrics', label: 'Lyrics', type: 'text', default: '', help: 'Section tags ([Intro] [Verse] [Chorus] [Bridge] [Instrumental] [Outro]) set the structure. Empty = instrumental.' },
  { key: 'duration', label: 'Length (s)', type: 'number', default: 0, min: 0, max: 300, step: 5, zeroLabel: 'Auto (from the lyrics)', help: 'An upper limit — the model may end the song earlier.' },
  qualityParam('Fast · int8, 30 steps', 'Max · full precision when installed, 50 steps'),
  ...musicParams(),
  ...creativityParams(['weirdness', 'styleInfluence', 'variety']),
  adv({ key: 'model', label: 'Model', type: 'model', folder: 'diffusion_models', group: 'sampling', placeholder: 'Automatic (by quality)' }),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

/** Tempo, key and language written into MiniMax's caption (its "Global Metadata" / "Vocal Details" parts). */
function minimaxCaption(text: string, o: { bpm?: number; key?: string; language?: string }): string {
  let caption = text.trim()
  const meta = [o.bpm && !/\bbpm\b/i.test(caption) ? `${o.bpm} BPM` : '', o.key && !/\b(major|minor)\b/i.test(caption) ? o.key : ''].filter(Boolean).join(', ')
  if (meta) caption = /global metadata:/i.test(caption) ? caption.replace(/(global metadata:[^\n]*?)([.\s]*)(\n|$)/i, `$1. ${meta}.$3`) : `Global Metadata: ${caption.replace(/[.\s]+$/, '')}. ${meta}.`
  if (o.language && !new RegExp(`\\b${o.language}\\b`, 'i').test(caption)) caption += `\n\nVocal Details: sung in ${o.language}.`
  return caption
}

/** MiniMax Music 3 (the official template): AR planner → 30-step DiT → DAV decoder (tiled for long songs). */
const minimaxMusic: RecipeDef = {
  id: 'minimax-music3',
  name: 'MiniMax Music 3',
  kind: 'audio',
  mode: 'text',
  family: 'MiniMax Music',
  baseModelMatch: RECIPE_BASES['minimax-music3'],
  description: 'Studio-quality songs up to 5 minutes with stable structure, from a caption and lyrics.',
  estSeconds: 120,
  params: minimaxParams,
  requires: [
    { folder: 'diffusion_models', label: 'MiniMax Music 3 model', match: /minimax_music3_dit/i },
    { folder: 'text_encoders', label: 'MiniMax Music 3 text encoder', match: /minimax_music3_text_encoder/i },
    { folder: 'vae', label: 'MiniMax Music 3 VAE', match: /minimax_music3_dav/i }
  ],
  build(p0, m) {
    const p = withDefaults(minimaxParams, p0)
    const g = new Graph()
    const max = str(p.quality) === 'max'
    const unet = str(p.model) || firstOf(m, 'diffusion_models', max ? [/minimax_music3_dit.*fp32/i, /minimax_music3_dit.*fp16/i, /minimax_music3_dit/i] : [/minimax_music3_dit.*int8/i, /minimax_music3_dit.*fp16/i, /minimax_music3_dit/i], 'minimax_music3_dit_int8_convrot.safetensors')
    const model = out(g.add('UNETLoader', { unet_name: unet, weight_dtype: 'default' }))
    const clip = out(g.add('CLIPLoader', { clip_name: firstOf(m, 'text_encoders', [/minimax_music3_text_encoder.*int8/i, /minimax_music3_text_encoder_pruned/i, /minimax_music3_text_encoder/i], 'minimax_music3_text_encoder_pruned_int8_convrot.safetensors'), type: 'minimax', device: 'default' }))
    const vae = out(g.add('VAELoader', { vae_name: firstOf(m, 'vae', [/minimax_music3_dav/i], 'minimax_music3_dav.safetensors') }))
    const seed = num(p.seed, 0)
    const lyrics = isInstrumental(str(p.lyrics)) ? '[instrumental]' : str(p.lyrics).trim()
    const [w, s, vr] = [unit(p.weirdness, 0.5), unit(p.styleInfluence, 0.5), unit(p.variety, 0.5)]
    const bpm = num(p.bpm, 0) > 0 ? Math.round(clamp(num(p.bpm, 0), 30, 300)) : undefined
    const language = lyrics !== '[instrumental]' ? LANG_NAMES[languageOf(p.language, lyrics)] : undefined
    const caption = minimaxCaption(str(p.prompt), { bpm, key: keyOf(p.key), language: language === 'English' && !str(p.language) ? undefined : language })
    const seconds = num(p.duration, 0) > 0 ? clamp(num(p.duration, 0), 5, 300) : Math.min(300, estimateSongSeconds(lyrics === '[instrumental]' ? '' : lyrics, bpm))
    const enc = g.add('MiniMaxMusic3TextEncode', { clip, caption, lyrics, seed, max_duration: seconds, cfg_scale: r2(1 + 1.4 * s), top_k: Math.round(clamp(20 + 60 * vr + 40 * (w - 0.5), 5, 200)) })
    const negative = out(g.add('ConditioningZeroOut', { conditioning: out(enc, 0) }))
    const latent = out(g.add('EmptyMiniMaxMusic3LatentAudio', { seconds: out(enc, 1), batch_size: 1 }))
    const samples = out(
      g.add('KSampler', { model, positive: out(enc, 0), negative, latent_image: latent, seed, steps: max ? 50 : 30, cfg: r2(1.2 + s), sampler_name: 'euler', scheduler: 'simple', denoise: 1 }, 'Rendering the song')
    )
    // Tiled decoding keeps long songs within a 16 GB card.
    const audio = seconds > 150 ? g.add('VAEDecodeAudioTiled', { samples, vae, tile_size: 1536, overlap: 64 }) : g.add('VAEDecodeAudio', { samples, vae })
    saveAudio(g, out(audio), 'music')
    return g
  }
}

/** Pure helpers for scripts that check the audio graphs. */
export const audioTestHooks = { flowSigmas, keyOf, languageOf, guessBpm, styleWith, minimaxCaption }

export const RECIPES: RecipeDef[] = [krea2, klein, qwenT2i, qwenEdit, kontext, anima, sdxl, mossImage, ideogram4, h3Image, h3Fast, h3Ref, h3Ref2va, lipSync, aceStep, yue2, minimaxMusic, stableAudio, trellis2, pixal3d, pixal3dMv, idol, hyMotion, msflow, meshClean, splatMesh]

RECIPES.push(...anyModelRecipes(), ...videoModelRecipes())

export function recipeById(id: string): RecipeDef | undefined {
  return RECIPES.find((r) => r.id === id)
}
