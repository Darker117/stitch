// Built-in generation recipes. Each recipe turns a flat parameter object into a
// ComfyUI API graph. Media params arrive already uploaded (ComfyUI input names).
import type { GenKind, ParamSpec } from '@shared/types'
import { dims, Graph, h3Frames, out, randomSeed } from './graph'
import { baseSize, hiresSize } from '@shared/gen-size'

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
  description: string
  estSeconds: number
  params: ParamSpec[]
  requires: Requirement[]
  build(p: Params, models: Models): Graph
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : d)
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : typeof v === 'string' && v ? [v] : [])
const seedOf = (v: unknown): number => {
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
function pick(models: Models, folder: string, explicit: unknown, prefer: RegExp[], fallback: string): string {
  const available = models[folder] ?? []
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
const NOT_AUDIO_CKPT = /^(?!.*(stable_audio|yue|ace_?step|audio)).+$/i

const ASPECT_OPTIONS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'].map((v) => ({ value: v, label: v }))

const P = {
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

const IMAGE_QUALITY = [
  { value: '0.6', label: 'Draft · 0.6 MP' },
  { value: '1', label: 'Standard · 1 MP' },
  { value: '1.5', label: 'High · 1.5 MP' },
  { value: '2.2', label: 'Ultra · 2.2 MP' }
]

function saveImage(g: Graph, image: [string, number], prefix: string): void {
  g.add('SaveImage', { images: image, filename_prefix: `stitch/${prefix}` })
}

/** The LoRA stack from params (`loras: LoraRef[]`, or the older single `lora`). */
function loraStack(p: Params): { name: string; strength: number }[] {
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
function withLora(g: Graph, model: [string, number], p: Params): [string, number] {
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
const SAMPLER_OPTIONS = SAMPLERS.map(opt)
const SCHEDULER_OPTIONS = SCHEDULERS.map(opt)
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

const adv = (s: ParamSpec): ParamSpec => ({ advanced: true, ...s })

/** What differs between model families. */
interface Family {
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
function samplingParams(f: Family, extra: ParamSpec[] = []): ParamSpec[] {
  return [
    adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: f.sampler, options: SAMPLER_OPTIONS, group: 'sampling' }),
    adv({ key: 'scheduler', label: 'Schedule type', type: 'select', default: f.scheduler, options: f.flux2 ? [FLUX2_SCHEDULE, ...SCHEDULER_OPTIONS] : SCHEDULER_OPTIONS, group: 'sampling' }),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: f.steps, min: 1, max: f.maxSteps ?? 150, group: 'sampling' }),
    ...(f.fixedCfg === undefined ? [adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: f.cfg, min: 0, max: 30, step: 0.1, group: 'sampling', help: f.cfgHelp })] : []),
    ...extra,
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'variationSeed', label: 'Variation seed', type: 'seed', default: -1, group: 'sampling', help: 'Blended into the seed’s noise for close variations (text to image).' }),
    adv({ key: 'variationStrength', label: 'Variation strength', type: 'number', default: 0, min: 0, max: 1, step: 0.01, group: 'sampling', zeroLabel: 'Off' })
  ]
}

/** Size & batch section. `auto` = what "Auto" means when no exact size is set. */
function sizeParams(f: Family, auto = 'Leave on Auto to follow the aspect ratio and quality.', show?: ParamSpec['showIf']): ParamSpec[] {
  return [
    adv({ key: 'size', label: 'Width × height', type: 'size', keys: ['width', 'height'], multiple: f.multiple, group: 'size', help: auto, showIf: show }),
    adv({ key: 'batchSize', label: 'Batch size', type: 'int', default: 1, min: 1, max: 8, group: 'size', help: 'Images per run — uses more VRAM. Batch count is the stepper next to Generate.' })
  ]
}

/** Hires. fix section — A1111's options. */
function hiresParams(f: Family): ParamSpec[] {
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
function img2imgParams(): ParamSpec[] {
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

function negativeParam(f: Family): ParamSpec[] {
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
function withDefaults(specs: ParamSpec[], p: Params): Params {
  const out: Params = {}
  for (const s of specs) if (s.default !== undefined) out[s.key] = s.default
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = v
  for (const s of specs) if (s.type === 'seed') out[s.key] = seedOf(out[s.key])
  return out
}

// ─── Image pipeline ──────────────────────────────────────────────────────────

interface Cond {
  positive: Link
  negative: Link
  /** Qwen Image 2.1's encoder also gives an empty latent the size of the first reference. */
  latent?: Link
}

interface Pipe {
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

interface Start {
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
const cfgOf = (pipe: { p: Params; f: Family }): number => pipe.f.fixedCfg ?? num(pipe.p.cfg, pipe.f.cfg)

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
function emptyStart(pipe: Pipe, shaped?: (width: number, height: number, batch: number) => Link): Start {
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
function initStart(pipe: Pipe): Start | undefined {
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
function prune(g: Graph): void {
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
function render(pipe: Pipe, start: Start, pass?: Partial<PassOpts>): Graph {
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
function negativeFor(g: Graph, pipe: { p: Params; f: Family }, encode: (text: string) => Link, positive: Link, text?: string): Link {
  const t = (text ?? str(pipe.p.negative)).trim()
  return cfgOf(pipe) !== 1 && t ? encode(t) : out(g.add('ConditioningZeroOut', { conditioning: positive }))
}

const krea2: RecipeDef = {
  id: 'krea2-t2i',
  name: 'Krea 2 Turbo',
  kind: 'image',
  mode: 'text',
  family: 'Krea 2',
  baseModelMatch: 'krea',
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
    { folder: 'diffusion_models', label: 'Krea 2 model', match: /krea/i },
    { folder: 'text_encoders', label: 'Qwen3-VL 4B encoder', name: 'qwen3vl_4b_fp8_scaled.safetensors' },
    { folder: 'vae', label: 'Qwen Image VAE', name: 'qwen_image_vae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(krea2.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/krea2.*turbo/i, /krea/i], 'krea2_turbo_int8_convrot.safetensors'), weight_dtype: 'default' })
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

/** Qwen Image 2.1's encoder takes the prompt, the negative and any references in one node. */
function qwenEncoder(g: Graph, clip: string, vae: Link, images: string[]): (pos: string, neg: string) => Cond {
  const loaded = images.slice(0, 10).map((name) => out(g.add('LoadImage', { image: name })))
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
  baseModelMatch: 'qwen',
  description: 'Precise prompt following and crisp text rendering, native up to 2K.',
  estSeconds: 45,
  params: [
    P.prompt(),
    ...negativeParam(QWEN),
    P.aspect('1:1'),
    P.quality(1, IMAGE_QUALITY),
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(QWEN),
    ...sizeParams(QWEN),
    ...hiresParams(QWEN),
    ...img2imgParams()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'Qwen Image 2.1', match: /qwen_image_2\.1/i },
    { folder: 'text_encoders', label: 'Qwen3-VL 8B encoder', name: 'qwen3vl_8b_int8_convrot.safetensors' },
    { folder: 'vae', label: 'Qwen Image 2.1 VAE', name: 'qwen_image_2.1_vae_bf16.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(qwenT2i.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/qwen_image_2\.1/i], 'qwen_image_2.1_int8_convrot.safetensors'), weight_dtype: 'default' })
    const clip = g.add('CLIPLoader', { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' }))
    const encode = qwenEncoder(g, clip, vae, [])
    const pipe: Pipe = { g, p, f: QWEN, model: withLora(g, out(unet), p), vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: 'qwen21' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe))
  }
}

const qwenEdit: RecipeDef = {
  id: 'qwen21-edit',
  name: 'Qwen Image 2.1 Edit',
  kind: 'image',
  mode: 'reference',
  family: 'Qwen Image',
  baseModelMatch: 'qwen',
  description: 'Edit or re-stage images with up to 10 references. Refer to them as <image1>, <image2>… Best for character-consistent shots.',
  estSeconds: 55,
  params: [
    P.prompt('Refer to references as <image1>, <image2>, …'),
    { key: 'images', label: 'Reference images', type: 'images', maxItems: 10, required: true },
    ...negativeParam(QWEN),
    { key: 'sizeFrom', label: 'Output size', type: 'select', default: 'aspect', options: [{ value: 'aspect', label: 'Use aspect ratio' }, { value: 'reference', label: 'Match first reference' }] },
    { ...P.aspect('3:4'), showIf: { key: 'sizeFrom', is: ['aspect'] } },
    { ...P.quality(1, IMAGE_QUALITY), showIf: { key: 'sizeFrom', is: ['aspect'] } },
    P.model('diffusion_models'),
    P.loras(),
    ...samplingParams(QWEN),
    ...sizeParams(QWEN, 'Leave on Auto to follow the aspect ratio and quality.', { key: 'sizeFrom', is: ['aspect'] }),
    ...hiresParams(QWEN)
  ],
  requires: qwenT2i.requires,
  build(raw, m) {
    const p = withDefaults(qwenEdit.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/qwen_image_2\.1/i], 'qwen_image_2.1_int8_convrot.safetensors'), weight_dtype: 'default' })
    const cached = g.add('QwenImage21Cache', { model: withLora(g, out(unet), p), device: 'auto', dtype: 'default' })
    const clip = g.add('CLIPLoader', { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' })
    const vae = out(g.add('VAELoader', { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' }))
    const encode = qwenEncoder(g, clip, vae, list(p.images))
    const cond = encode(str(p.prompt), str(p.negative))
    const pipe: Pipe = { g, p, f: QWEN, model: out(cached), vae, cond, encode, prefix: 'qwen21-edit' }
    let start: Start
    if (str(p.sizeFrom) === 'reference' && cond.latent) {
      const batch = batchOf(p)
      const latent = batch > 1 ? out(g.add('RepeatLatentBatch', { samples: cond.latent, amount: batch })) : cond.latent
      // The first reference at about 1 MP (the encoder's resolution 1024); ComfyUI knows the exact size.
      start = { latent, area: 1024 * 1024, shaped: true }
    } else start = emptyStart(pipe)
    return render(pipe, start)
  }
}

const klein: RecipeDef = {
  id: 'flux2-klein',
  name: 'Flux 2 Klein',
  kind: 'image',
  mode: 'reference',
  family: 'Flux 2',
  baseModelMatch: 'flux\.2|klein',
  description: 'Sub-10-second generation and editing in 4 steps. Add references to edit or keep a character on-model.',
  estSeconds: 8,
  params: [
    P.prompt('With references: “put image1 character in a rainy alley at night”'),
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
    { folder: 'diffusion_models', label: 'Flux 2 Klein', match: /klein/i },
    { folder: 'text_encoders', label: 'Qwen3 4B encoder', name: 'qwen_3_4b.safetensors' },
    { folder: 'vae', label: 'Flux 2 VAE', name: 'flux2-vae.safetensors' }
  ],
  build(raw, m) {
    const p = withDefaults(klein.params, raw)
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/klein/i], 'flux-2-klein-4b.safetensors'), weight_dtype: 'default' })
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
    const pipe: Pipe = { g, p, f: KLEIN, model, vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: 'flux2-klein' }
    return render(pipe, initStart(pipe) ?? emptyStart(pipe, (width, height, batch) => out(g.add('EmptyFlux2LatentImage', { width, height, batch_size: batch }))))
  }
}

const kontext: RecipeDef = {
  id: 'flux-kontext',
  name: 'Flux Kontext',
  kind: 'image',
  mode: 'image-edit',
  family: 'Flux 1',
  baseModelMatch: 'kontext|flux\.1',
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
  baseModelMatch: 'anima',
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
  baseModelMatch: 'sdxl|pony|illustrious|noob',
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

// ─── Video recipes (MiniMax H3) ──────────────────────────────────────────────

const H3_QUALITY = [
  { value: '0.3', label: '416p · fastest' },
  { value: '0.4', label: '480p · fast' },
  { value: '0.6', label: '608p · balanced' },
  { value: '0.98', label: '768p · native' }
]

const H3_COMMON_REQ: Requirement[] = [
  { folder: 'text_encoders', label: 'Qwen3-VL 32B H3 encoder', match: /qwen3vl_32b.*h3/i },
  { folder: 'vae', label: 'H3 video VAE', name: 'minimax_h3_video_vae_fp16.safetensors' },
  { folder: 'vae', label: 'H3 audio VAE', name: 'minimax_h3_audio_vae_fp32.safetensors' }
]

const H3_PROMPT_HELP =
  'Describe shots, camera motion and sound in one block. Dialogue in quotes is spoken with native audio. e.g. “[Shot 1] … She whispers, ‘We’re not alone.’ Ambient sound: rain on tin.”'

function h3Size(g: Graph, p: Params, firstFrame?: [string, number]): { width: number | [string, number]; height: number | [string, number] } {
  const mp = num(p.quality, 0.4)
  if (firstFrame && str(p.sizeFrom, 'image') === 'image') {
    const scaled = g.add('ImageScaleToTotalPixels', { image: firstFrame, upscale_method: 'nearest-exact', megapixels: mp, resolution_steps: 32 })
    const size = g.add('GetImageSize', { image: out(scaled) })
    return { width: out(size, 0), height: out(size, 1) }
  }
  return dims(str(p.aspect, '16:9'), mp, 32)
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
  baseModelMatch: 'h3|minimax',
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
    P.quality(0.4, H3_QUALITY),
    P.model('diffusion_models', 'H3 model'),
    P.loras(),
    { key: 'sparse', label: 'Sparse attention (faster)', type: 'bool', default: true, advanced: true },
    P.steps(8, 50),
    P.seed()
  ],
  requires: [{ folder: 'diffusion_models', label: 'FastH3 / H3 model', match: /h3/i }, ...H3_COMMON_REQ],
  build(p, m) {
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', p.model, [/fasth3/i, /h3(?!.*ref2va)/i], 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    let model: [string, number] = withLora(g, out(unet), p)
    model = out(g.add('MiniMaxH3SigmaShift', { model, shift_video: 10, shift_audio: 3 }))
    model = out(g.add('ModelAttentionBackend', { model, attention: 'comfy kitchen attention' }))
    if (p.sparse !== false && /fasth3/i.test(unetName)) {
      model = out(g.add('BlockSparseAttention', {
        model, selection: 'vsa', 'selection.keep_percent': 10, start_percent: 0.2, end_percent: 1,
        dense_blocks: '', min_tokens: 12288, extra_tokens: 256, sink_conditioning: 'exact_kv_and_rows', verbose: false
      }))
    }
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/qwen3vl_32b.*h3/i], 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), type: 'minimax', device: 'default' })
    const vvae = g.add('VAELoader', { vae_name: 'minimax_h3_video_vae_fp16.safetensors' })
    const avae = g.add('VAELoader', { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' })
    const first = str(p.firstFrame) ? out(g.add('LoadImage', { image: str(p.firstFrame) })) : undefined
    const last = str(p.lastFrame) ? out(g.add('LoadImage', { image: str(p.lastFrame) })) : undefined
    const { width, height } = h3Size(g, p, first)
    const cond = g.add('MiniMaxH3ImageToVideo', {
      clip: out(clip), vae: out(vvae), prompt: str(p.prompt), width, height,
      length: h3Frames(num(p.duration, 5)), first_frame: first, last_frame: last
    })
    let positive: [string, number] = out(cond, 0)
    if (str(p.voiceGuide)) {
      const audio = g.add('LoadAudio', { audio: str(p.voiceGuide) })
      positive = out(g.add('MiniMaxH3AddGuide', { positive, latent: out(cond, 1), frame_idx: 0, audio_vae: out(avae), audio: out(audio) }))
    }
    const guider = g.add('BasicGuider', { model, conditioning: positive })
    const sched = g.add('BasicScheduler', { model, scheduler: 'simple', steps: num(p.steps, 8), denoise: 1 })
    const sampler = g.add('KSamplerSelect', { sampler_name: 'res_multistep' })
    const noise = g.add('RandomNoise', { noise_seed: seedOf(p.seed) })
    const s = g.add('SamplerCustomAdvanced', { noise: out(noise), guider: out(guider), sampler: out(sampler), sigmas: out(sched), latent_image: out(cond, 1) })
    h3Finish(g, out(s), vvae, avae, 'h3')
    return g
  }
}

const h3Ref: RecipeDef = {
  id: 'h3-reference',
  name: 'H3 Reference',
  kind: 'video',
  mode: 'reference',
  family: 'MiniMax H3',
  baseModelMatch: 'h3|minimax',
  description: 'Lock identity and voice: up to 9 reference images and 3 voice clips, referenced in the prompt as <Picture 1>, <Audio 1>…',
  estSeconds: 240,
  params: [
    P.prompt('e.g. “<Picture 1> walks into the tavern and says, in the voice of <Audio 1>: ‘Evening.’”'),
    { key: 'images', label: 'Reference images', type: 'images', maxItems: 9, required: true },
    { key: 'audios', label: 'Voice references', type: 'audios', maxItems: 3 },
    { key: 'firstFrame', label: 'First frame', type: 'image', advanced: true, help: 'Start the clip on this exact frame (e.g. the previous clip’s last frame) so shots join without a jump.' },
    { key: 'voiceGuide', label: 'Voice line (audio guide)', type: 'audio', advanced: true, help: 'Anchor a pre-recorded line from the first frame so the character says exactly it, in that voice.' },
    { key: 'refVideo', label: 'Reference clip', type: 'video', advanced: true, help: '2–15 s clip referenced as <Video 1> (its soundtrack as the <Audio> right before it) — e.g. the previous shot for motion and continuity.' },
    { key: 'duration', label: 'Duration (s)', type: 'number', default: 5, min: 2, max: 15, step: 0.5 },
    P.aspect('16:9'),
    P.quality(0.4, H3_QUALITY),
    { key: 'refSize', label: 'Identity fidelity', type: 'select', default: 'match', advanced: true, options: [{ value: 'match', label: 'Fast (match output)' }, { value: 'max', label: 'Max (slower)' }] },
    P.model('diffusion_models', 'H3 model', 'Needs the MiniMax H3 ref2va model for best results.'),
    { key: 'turbo', label: 'Turbo LoRA (4 steps)', type: 'bool', default: true, advanced: true },
    P.loras(),
    P.steps(20, 60),
    { key: 'scheduler', label: 'Scheduler', type: 'select', default: 'beta', advanced: true, options: ['beta', 'normal', 'simple'].map((v) => ({ value: v, label: v })) },
    P.seed()
  ],
  requires: [{ folder: 'diffusion_models', label: 'H3 ref2va model (or FastH3)', match: /h3/i }, ...H3_COMMON_REQ],
  build(p, m) {
    const g = new Graph()
    const unetName = pick(m, 'diffusion_models', p.model, [/ref2va/i, /h3/i], 'minimax_h3_ref2va_pruned_int8_convrot.safetensors')
    const unet = g.add('UNETLoader', { unet_name: unetName, weight_dtype: 'default' })
    let model: [string, number] = out(unet)
    const turboLora = (m.loras ?? []).find((l) => /h3_ref2v_turbo/i.test(l))
    const turbo = p.turbo !== false && !!turboLora
    if (turbo) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: turboLora!, strength_model: 1 }))
    model = withLora(g, model, p)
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
    const guider = g.add('BasicGuider', { model, conditioning: positive })
    const sched = g.add('BasicScheduler', { model, scheduler: str(p.scheduler, 'beta'), steps: turbo ? 4 : num(p.steps, 20), denoise: 1 })
    const sampler = g.add('KSamplerSelect', { sampler_name: 'res_multistep' })
    const noise = g.add('RandomNoise', { noise_seed: seedOf(p.seed) })
    const s = g.add('SamplerCustomAdvanced', { noise: out(noise), guider: out(guider), sampler: out(sampler), sigmas: out(sched), latent_image: out(cond, 1) })
    h3Finish(g, out(s), vvae, avae, 'h3-ref')
    return g
  }
}

// ─── Audio recipes ───────────────────────────────────────────────────────────

const aceStep: RecipeDef = {
  id: 'ace-step-music',
  name: 'ACE-Step 1.5 Music',
  kind: 'audio',
  mode: 'text',
  family: 'ACE-Step',
  baseModelMatch: 'ace',
  description: 'Full songs or instrumentals from genre tags and optional lyrics.',
  estSeconds: 40,
  params: [
    { key: 'prompt', label: 'Style tags', type: 'prompt', required: true, help: 'e.g. “dark fantasy orchestral, war drums, choir, 90 BPM”' },
    { key: 'lyrics', label: 'Lyrics', type: 'text', default: '[instrumental]', help: 'Use [verse], [chorus] markers, or [instrumental].' },
    { key: 'duration', label: 'Duration (s)', type: 'number', default: 60, min: 10, max: 300, step: 5 },
    { key: 'bpm', label: 'BPM', type: 'int', default: 110, min: 40, max: 220, advanced: true },
    P.seed()
  ],
  requires: [
    { folder: 'diffusion_models', label: 'ACE-Step 1.5 model', match: /acestep|ace_step/i },
    { folder: 'text_encoders', label: 'ACE 0.6B encoder', match: /qwen_0\.6b_ace/i },
    { folder: 'text_encoders', label: 'ACE 4B encoder', match: /qwen_4b_ace/i },
    { folder: 'vae', label: 'ACE 1.5 VAE', match: /ace_1\.5_vae/i }
  ],
  build(p, m) {
    const g = new Graph()
    const unet = g.add('UNETLoader', { unet_name: pick(m, 'diffusion_models', p.model, [/acestep.*turbo/i, /acestep/i], 'acestep_v1.5_xl_turbo_bf16.safetensors'), weight_dtype: 'default' })
    const model = g.add('ModelSamplingAuraFlow', { model: out(unet), shift: 3 })
    const clip = g.add('DualCLIPLoader', {
      clip_name1: pick(m, 'text_encoders', undefined, [/qwen_0\.6b_ace/i], 'qwen_0.6b_ace15.safetensors'),
      clip_name2: pick(m, 'text_encoders', undefined, [/qwen_4b_ace/i], 'qwen_4b_ace15.safetensors'),
      type: 'ace', device: 'default'
    })
    const vae = g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/ace_1\.5_vae/i], 'ace_1.5_vae.safetensors') })
    const seed = seedOf(p.seed)
    const duration = num(p.duration, 60)
    const enc = g.add('TextEncodeAceStepAudio1.5', {
      clip: out(clip), tags: str(p.prompt), lyrics: str(p.lyrics, '[instrumental]'), seed, bpm: num(p.bpm, 110), duration,
      timesignature: '4', language: 'en', keyscale: 'C major', generate_audio_codes: true, cfg_scale: 2, temperature: 0.85, top_p: 0.9, top_k: 0, min_p: 0
    })
    const neg = g.add('ConditioningZeroOut', { conditioning: out(enc) })
    const latent = g.add('EmptyAceStep1.5LatentAudio', { seconds: duration, batch_size: 1 })
    const s = g.add('KSampler', { model: out(model), positive: out(enc), negative: out(neg), latent_image: out(latent), seed, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 })
    const audio = g.add('VAEDecodeAudio', { samples: out(s), vae: out(vae) })
    g.add('SaveAudioMP3', { audio: out(audio), filename_prefix: 'stitch/music', quality: 'V0' })
    return g
  }
}

const stableAudio: RecipeDef = {
  id: 'stable-audio-sfx',
  name: 'Stable Audio 3',
  kind: 'audio',
  mode: 'text',
  family: 'Stable Audio',
  baseModelMatch: 'stable audio',
  description: 'Sound effects, ambiences and short cues from a text description.',
  estSeconds: 20,
  params: [
    { key: 'prompt', label: 'Sound description', type: 'prompt', required: true, help: 'e.g. “heavy wooden door creaks open in a stone hall, echo”' },
    { key: 'duration', label: 'Duration (s)', type: 'number', default: 10, min: 1, max: 190, step: 1 },
    P.seed()
  ],
  requires: [
    { folder: 'checkpoints', label: 'Stable Audio 3 checkpoint', match: /stable_audio/i },
    { folder: 'text_encoders', label: 'T5Gemma encoder', match: /t5gemma/i }
  ],
  build(p, m) {
    const g = new Graph()
    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: pick(m, 'checkpoints', undefined, [/stable_audio_3/i, /stable_audio/i], 'stable_audio_3_medium.safetensors') })
    const clip = g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', undefined, [/t5gemma/i], 't5gemma_b_b_ul2.safetensors'), type: 'stable_audio', device: 'default' })
    const pos = g.add('CLIPTextEncode', { clip: out(clip), text: str(p.prompt) })
    const neg = g.add('CLIPTextEncode', { clip: out(clip), text: '' })
    const latent = g.add('EmptyLatentAudio', { seconds: num(p.duration, 10), batch_size: 1 })
    const s = g.add('KSampler', { model: out(ck, 0), positive: out(pos), negative: out(neg), latent_image: out(latent), seed: seedOf(p.seed), steps: 8, cfg: 1, sampler_name: 'lcm', scheduler: 'simple', denoise: 1 })
    const audio = g.add('VAEDecodeAudio', { samples: out(s), vae: out(ck, 2) })
    g.add('SaveAudioMP3', { audio: out(audio), filename_prefix: 'stitch/sfx', quality: 'V0' })
    return g
  }
}

/**
 * YuE2 (multimodal-art-projection, Sept 2026) through ComfyUI's native nodes
 * (comfy_extras/nodes_yue2.py, ComfyUI ≥ 0.36). Mirrors the official
 * "YuE2: Text to Music" template: optional ABC planning → music conditioning
 * → 32-step dpm_2 render → audio VAE, all from one checkpoint.
 */
const yue2: RecipeDef = {
  id: 'yue2-music',
  name: 'YuE2 Songs',
  kind: 'audio',
  mode: 'text',
  family: 'YuE',
  baseModelMatch: 'yue',
  description: 'Complete songs with sung vocals from your lyrics and a style description. Plans melody and chords first, up to 6 minutes.',
  estSeconds: 300,
  params: [
    { key: 'prompt', label: 'Style & genre', type: 'prompt', required: true, help: 'Genre, mood, instruments, vocal type, language and BPM — e.g. “English, warm piano pop, expressive female vocals, 88 BPM”' },
    { key: 'lyrics', label: 'Lyrics', type: 'text', default: '', help: 'Tag sections with [Verse], [Chorus], [Bridge]… The song follows the lyrics’ structure and length.' },
    { key: 'duration', label: 'Max length (s)', type: 'number', default: 180, min: 20, max: 360, step: 10, help: 'An upper limit — the song ends when the lyrics do.' },
    { key: 'plan', label: 'Plan melody & chords first', type: 'bool', default: true, advanced: true, help: 'Writes an ABC score before rendering: better structure, a little slower.' },
    { key: 'mode', label: 'Planning', type: 'select', default: 'full', advanced: true, options: [{ value: 'full', label: 'Melody + chords' }, { value: 'melody', label: 'Melody only' }] },
    P.steps(32, 80),
    P.seed()
  ],
  requires: [{ folder: 'checkpoints', label: 'YuE2 checkpoint', match: /yue2/i }],
  build(p, m) {
    const g = new Graph()
    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: pick(m, 'checkpoints', undefined, [/yue2.*bf16/i, /yue2/i], 'yue2_3b_int8_convrot.safetensors') })
    const seed = seedOf(p.seed)
    const style = str(p.prompt)
    const lyrics = str(p.lyrics)
    const mode = str(p.mode, 'full') === 'melody' ? 'melody' : 'full'
    // No score → the music node switches to "off" mode on its own.
    const abc: [string, number] | string =
      p.plan === false
        ? ''
        : out(g.add('YuE2GenerateABC', { clip: out(ck, 1), style, lyrics, seed, mode, max_abc_tokens: 8192, temperature: 0.7, top_p: 0.9, top_k: 30, repetition_penalty: 1.005, penalty_window: 100 }))
    const music = g.add('YuE2GenerateMusic', {
      clip: out(ck, 1), style, lyrics, abc, seed, mode, max_duration: num(p.duration, 180), temperature: 1, top_p: 0.95, top_k: 100, repetition_penalty: 1.2
    })
    const neg = g.add('ConditioningZeroOut', { conditioning: out(music, 0) })
    const latent = g.add('EmptyYuE2LatentAudio', { seconds: out(music, 1), batch_size: 1 })
    const s = g.add('KSampler', {
      model: out(ck, 0), positive: out(music, 0), negative: out(neg), latent_image: out(latent),
      seed, steps: num(p.steps, 32), cfg: 1, sampler_name: 'dpm_2', scheduler: 'sgm_uniform', denoise: 1
    })
    const audio = g.add('VAEDecodeAudio', { samples: out(s), vae: out(ck, 2) })
    g.add('SaveAudioMP3', { audio: out(audio), filename_prefix: 'stitch/song', quality: 'V0' })
    return g
  }
}

export const RECIPES: RecipeDef[] = [krea2, klein, qwenT2i, qwenEdit, kontext, anima, sdxl, h3Fast, h3Ref, aceStep, yue2, stableAudio]

export function recipeById(id: string): RecipeDef | undefined {
  return RECIPES.find((r) => r.id === id)
}
