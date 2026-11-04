// Recipes for any model a user has installed, not only the families Stitch ships recipes for: each runs every file of
// its family (`@shared/model-arch` reads the family from the file's own weights — the library scan, `fileArch`), with
// the text encoders and VAE that family needs picked automatically (each can be chosen), and every setting the family
// honours. Pictures go through the shared image pipeline (sampling, size, hires fix, img2img, LoRAs — `recipes.ts`);
// video, sound and 3D build their families' ComfyUI graphs from core nodes (as ComfyUI's own templates do).
// `listRecipes` (jobs.ts) only lists one when a file of its family is installed. Families with no recipe here still run
// as a saved workflow from the ComfyUI page.
import type { ParamSpec } from '@shared/types'
import { ARCHES } from '@shared/model-arch'
import { estimateSongSeconds } from '@shared/music'
import { dims, Graph, out, type Link } from './graph'
import {
  adv,
  emptyStart,
  fileArch,
  hiresParams,
  IMAGE_QUALITY,
  img2imgParams,
  initStart,
  loraStack,
  negativeFor,
  negativeParam,
  num,
  P,
  pick,
  render,
  SAMPLER_OPTIONS,
  samplingParams,
  SCHEDULER_OPTIONS,
  seedOf,
  sizeParams,
  str,
  withDefaults,
  type Cond,
  type Family,
  type Models,
  type Params,
  type Pipe,
  type RecipeDef,
  type Requirement
} from './recipes'

// ─── shared ──────────────────────────────────────────────────────────────────

interface Encoder {
  key: string
  label: string
  prefer: RegExp[]
  fallback: string
}

interface Encoders {
  loader: 'CLIPLoader' | 'DualCLIPLoader' | 'TripleCLIPLoader' | 'QuadrupleCLIPLoader'
  type?: string
  files: Encoder[]
}

interface VaeSpec {
  label: string
  prefer: RegExp[]
  fallback: string
}

const T5XXL: Encoder = { key: 'te_t5', label: 'T5-XXL text encoder', prefer: [/t5xxl.*fp8/i, /t5xxl/i, /t5[-_]v1_1[-_]xxl/i], fallback: 't5xxl_fp8_e4m3fn_scaled.safetensors' }
const CLIP_L: Encoder = { key: 'te_clip_l', label: 'CLIP-L text encoder', prefer: [/^(?!.*hidream).*clip_l/i, /clip[-_]?l/i], fallback: 'clip_l.safetensors' }
const CLIP_G: Encoder = { key: 'te_clip_g', label: 'CLIP-G text encoder', prefer: [/^(?!.*hidream).*clip_g/i, /clip[-_]?g/i], fallback: 'clip_g.safetensors' }
const UMT5: Encoder = { key: 'te_umt5', label: 'UMT5-XXL text encoder', prefer: [/umt5.*fp8/i, /umt5/i], fallback: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors' }
const FLUX_AE: VaeSpec = { label: 'Flux VAE (ae)', prefer: [/^ae\.safetensors$/i, /flux[-_]?1?[-_]?(dev[-_]?)?vae/i, /(^|[^a-z0-9])ae\.(safetensors|sft)$/i], fallback: 'ae.safetensors' }

/** The family's files and its picked file: the user's, else the first installed file of the family. */
export function wholeModel(m: Models, folders: string[], arches: string[], explicit: unknown): { folder: string; name: string } {
  const e = str(explicit)
  if (e) {
    for (const f of folders) if ((m[f] ?? []).includes(e)) return { folder: f, name: e }
    return { folder: folders[0], name: e }
  }
  for (const f of folders) {
    const hit = (m[f] ?? []).find((n) => arches.includes(fileArch(f, n)?.arch ?? ''))
    if (hit) return { folder: f, name: hit }
  }
  return { folder: folders[0], name: '' }
}

/** Load it: a checkpoint (its model, and its encoder / VAE when it carries them) or a diffusion model alone. */
function loadWhole(g: Graph, file: { folder: string; name: string }, p: Params): { model: Link; clip?: Link; vae?: Link } {
  if (file.folder === 'checkpoints') {
    const ck = g.add('CheckpointLoaderSimple', { ckpt_name: file.name })
    // unknown (not scanned yet): most checkpoints are all-in-one
    const bundles = fileArch('checkpoints', file.name)?.bundles ?? ['clip', 'vae']
    return { model: out(ck, 0), clip: bundles.includes('clip') ? out(ck, 1) : undefined, vae: bundles.includes('vae') ? out(ck, 2) : undefined }
  }
  return { model: out(g.add('UNETLoader', { unet_name: file.name, weight_dtype: str(p.weightDtype, 'default') })) }
}

function loadEncoders(g: Graph, m: Models, e: Encoders, p: Params): Link {
  const names = e.files.map((f) => pick(m, 'text_encoders', p[f.key], f.prefer, f.fallback))
  const inputs: Record<string, unknown> = {}
  if (e.loader === 'CLIPLoader') Object.assign(inputs, { clip_name: names[0], type: e.type, device: 'default' })
  else {
    names.forEach((n, i) => (inputs[`clip_name${i + 1}`] = n))
    if (e.loader === 'DualCLIPLoader') Object.assign(inputs, { type: e.type, device: 'default' })
  }
  return out(g.add(e.loader, inputs))
}

const encoderParams = (e: Encoders | undefined): ParamSpec[] =>
  (e?.files ?? []).map((f) => adv({ key: f.key, label: f.label, type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic', help: 'Picked automatically from your text encoders; choose another here.' }))

const vaeParam = (v: VaeSpec | undefined, help = 'Picked automatically; choose another here.'): ParamSpec[] => (v ? [adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic', help })] : [])

export const dtypeParam = (): ParamSpec =>
  adv({
    key: 'weightDtype',
    label: 'Weight type',
    type: 'select',
    default: 'default',
    group: 'advanced',
    options: [
      { value: 'default', label: 'As the file is' },
      { value: 'fp8_e4m3fn', label: 'fp8 (e4m3fn)', hint: 'less VRAM' },
      { value: 'fp8_e4m3fn_fast', label: 'fp8 fast', hint: 'RTX 40+' },
      { value: 'fp8_e5m2', label: 'fp8 (e5m2)' }
    ],
    help: 'Diffusion models only: load the weights at lower precision to fit a smaller GPU.'
  })

export const modelParam = (label: string, folders: string[], arches: string[], help?: string): ParamSpec => ({ key: 'model', label, type: 'model', folder: folders[0], folders, arch: arches, help: help ?? `Every ${label.toLowerCase()} you have installed — read from each file.` })

/** Requirements: a file of the family, its encoders and VAE (not needed when its checkpoint carries them). */
function needs(name: string, folders: string[], arches: string[], enc?: Encoders, vae?: VaeSpec, bundled = false): Requirement[] {
  const out: Requirement[] = [{ folder: folders[0], folders, label: `A ${name} model`, arch: arches, match: /^$/ }]
  for (const f of enc?.files ?? []) out.push({ folder: 'text_encoders', label: f.label, match: f.prefer[f.prefer.length - 1], ...(bundled ? { unlessBundled: 'clip' as const } : {}) })
  if (vae) out.push({ folder: 'vae', label: vae.label, match: vae.prefer[vae.prefer.length - 1], ...(bundled ? { unlessBundled: 'vae' as const } : {}) })
  return out
}

/** The file the job runs, for defaults that depend on it (a turbo / schnell build wants fewer steps). */
const fileName = (m: Models, folders: string[], arches: string[], p: Params): string => wholeModel(m, folders, arches, p.model).name.toLowerCase()

// ─── pictures ────────────────────────────────────────────────────────────────

interface ImageFamily {
  id: string
  name: string
  family: string
  arches: string[]
  description: string
  est: number
  folders: string[]
  f: Family
  quality: { default: string; options: { value: string; label: string }[] }
  enc?: Encoders
  vae?: VaeSpec
  /** The model's own sampling shift. */
  shift?: { node: 'ModelSamplingSD3' | 'ModelSamplingAuraFlow'; value: number }
  /** Flux-style distilled guidance on the prompt. */
  guidance?: number
  /** A 16-channel latent (else ComfyUI fixes an SD latent for the model). */
  sd3Latent?: boolean
  /** Lumina 2's prompt encoder (with its system prompt). */
  lumina?: boolean
  clipSkip?: boolean
  /** Defaults for the file the job runs (turbo / schnell / dev builds), while the user left them. */
  tune?: (file: string) => Partial<Pick<Family, 'steps' | 'cfg' | 'sampler' | 'scheduler'>> & { shift?: number }
}

const SD_QUALITY = [
  { value: '0.26', label: 'Native · 512²' },
  { value: '0.4', label: 'Large · 0.4 MP' },
  { value: '0.6', label: 'Larger · 0.6 MP' },
  { value: '1', label: 'Huge · 1 MP (may repeat)' }
]

function imageRecipe(d: ImageFamily): RecipeDef {
  const bundledOk = d.folders.includes('checkpoints')
  const params: ParamSpec[] = [
    P.prompt(),
    ...negativeParam(d.f),
    P.aspect('3:4'),
    P.quality(Number(d.quality.default), d.quality.options),
    modelParam('Model', d.folders, d.arches),
    P.loras(),
    ...samplingParams(d.f, [
      ...(d.guidance !== undefined ? [adv({ key: 'guidance', label: 'Distilled guidance', type: 'number', default: d.guidance, min: 0, max: 10, step: 0.1, group: 'sampling', help: 'Flux’s own guidance (CFG stays 1).' })] : []),
      ...(d.shift ? [adv({ key: 'shift', label: 'Shift', type: 'number', default: 0, min: 0, max: 20, step: 0.05, group: 'sampling', zeroLabel: `Model default (${d.shift.value})`, help: 'Higher spends more steps on the composition, lower on detail.' })] : [])
    ]),
    ...sizeParams(d.f),
    ...hiresParams(d.f),
    ...img2imgParams(),
    ...(d.clipSkip ? [adv({ key: 'clipSkip', label: 'CLIP skip', type: 'int', default: 1, min: 1, max: 12, group: 'advanced', help: 'Anime SD 1.5 models usually want 2.' })] : []),
    ...encoderParams(d.enc),
    ...vaeParam(d.vae ?? (d.folders.includes('checkpoints') ? { label: 'VAE', prefer: [/vae/i], fallback: '' } : undefined), d.folders.includes('checkpoints') ? 'From the checkpoint unless you choose one.' : undefined),
    ...(d.folders.includes('diffusion_models') ? [dtypeParam()] : [])
  ]
  return {
    id: d.id,
    name: d.name,
    kind: 'image',
    mode: 'text',
    family: d.family,
    refs: { syntax: 'none' },
    description: d.description,
    estSeconds: d.est,
    params,
    requires: needs(d.family, d.folders, d.arches, d.enc, d.vae, bundledOk),
    anyModel: true,
    build(raw, m) {
      const file = fileName(m, d.folders, d.arches, raw)
      const tuned = d.tune?.(file) ?? {}
      const f: Family = { ...d.f, ...tuned }
      // a file's own defaults stand in for the family's while the user left a setting at the family default
      const p = withDefaults(params, raw)
      for (const k of ['steps', 'cfg', 'sampler', 'scheduler'] as const) if (tuned[k] !== undefined && (raw[k] === undefined || raw[k] === d.f[k])) p[k] = tuned[k]
      const g = new Graph()
      const whole = loadWhole(g, wholeModel(m, d.folders, d.arches, p.model), p)
      let model = whole.model
      let clip: Link | undefined = whole.clip ?? (d.enc ? loadEncoders(g, m, d.enc, p) : undefined)
      for (const lr of loraStack(p)) {
        if (lr.strength === 0) continue
        if (clip) {
          const l = g.add('LoraLoader', { model, clip, lora_name: lr.name, strength_model: lr.strength, strength_clip: lr.strength })
          model = out(l, 0)
          clip = out(l, 1)
        } else model = out(g.add('LoraLoaderModelOnly', { model, lora_name: lr.name, strength_model: lr.strength }))
      }
      const skip = Math.round(num(p.clipSkip, 1))
      if (clip && d.clipSkip && skip > 1) clip = out(g.add('CLIPSetLastLayer', { clip, stop_at_clip_layer: -Math.min(12, skip) }))
      if (d.shift) {
        const shift = num(p.shift, 0) > 0 ? num(p.shift, 0) : (tuned.shift ?? d.shift.value)
        model = out(g.add(d.shift.node, { model, shift }))
      }
      const vaeName = str(p.vae)
      const vae: Link = vaeName ? out(g.add('VAELoader', { vae_name: vaeName })) : (whole.vae ?? out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, d.vae?.prefer ?? [/vae/i], d.vae?.fallback ?? '') })))
      const textClip = clip as Link
      const enc = (text: string): Link => (d.lumina ? out(g.add('CLIPTextEncodeLumina2', { system_prompt: 'superior', user_prompt: text, clip: textClip })) : out(g.add('CLIPTextEncode', { clip: textClip, text })))
      const guided = (c: Link): Link => (d.guidance !== undefined ? out(g.add('FluxGuidance', { conditioning: c, guidance: num(p.guidance, d.guidance) })) : c)
      const encode = (pos: string, neg: string): Cond => {
        const positive = guided(enc(pos))
        return { positive, negative: negativeFor(g, { p, f }, enc, positive, neg) }
      }
      const pipe: Pipe = { g, p, f, model, vae, cond: encode(str(p.prompt), str(p.negative)), encode, prefix: d.id }
      const start = initStart(pipe) ?? emptyStart(pipe, d.sd3Latent ? (width, height, batch) => out(g.add('EmptySD3LatentImage', { width, height, batch_size: batch })) : undefined)
      return render(pipe, start)
    }
  }
}

const FLOW = (o: Partial<Family> & Pick<Family, 'steps' | 'cfg' | 'sampler' | 'scheduler'>): Family => ({ flow: true, multiple: 16, hiresDenoise: 0.45, negative: '', ...o })

// built when asked (never at load: recipes.ts and this module import each other)
const imageFamilies = (): ImageFamily[] => [
  {
    id: 'any-sd15',
    name: 'Stable Diffusion 1.5 / 2',
    family: 'Stable Diffusion 1.5',
    arches: ['sd15', 'sd15-inpaint', 'sd2'],
    description: 'Every SD 1.5 and SD 2.x checkpoint you have — the classic models, their merges and finetunes, with LoRAs and every A1111 setting.',
    est: 8,
    folders: ['checkpoints'],
    f: { flow: false, multiple: 8, steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras', hiresDenoise: 0.5, negative: 'lowres, bad anatomy, bad hands, worst quality, low quality, jpeg artifacts, watermark' },
    quality: { default: '0.26', options: SD_QUALITY },
    clipSkip: true
  },
  {
    id: 'any-sd3',
    name: 'Stable Diffusion 3.5',
    family: 'Stable Diffusion 3',
    arches: ['sd3'],
    description: 'SD 3 and 3.5 (Large, Turbo, Medium) and their finetunes.',
    est: 30,
    folders: ['checkpoints', 'diffusion_models'],
    f: FLOW({ steps: 28, cfg: 4.5, sampler: 'dpmpp_2m', scheduler: 'sgm_uniform' }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    enc: { loader: 'TripleCLIPLoader', files: [CLIP_L, CLIP_G, T5XXL] },
    vae: { label: 'SD3 VAE', prefer: [/sd3.*vae|sd35.*vae/i, /sd3/i], fallback: 'sd3_vae.safetensors' },
    shift: { node: 'ModelSamplingSD3', value: 3 },
    sd3Latent: true,
    tune: (file) => (/turbo/.test(file) ? { steps: 4, cfg: 1, sampler: 'euler', scheduler: 'sgm_uniform' } : {})
  },
  {
    id: 'any-flux1',
    name: 'Flux.1',
    family: 'Flux.1',
    arches: ['flux1', 'flux1-schnell'],
    description: 'Flux.1 [dev] and [schnell] and every finetune of them (Krea [dev], fp8 / GGUF-free builds, all-in-one checkpoints).',
    est: 30,
    folders: ['diffusion_models', 'checkpoints'],
    f: FLOW({ steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple', negativeOnlyWithCfg: true, cfgHelp: 'Flux is guidance-distilled: keep 1 (use Distilled guidance instead).' }),
    quality: { default: '1', options: IMAGE_QUALITY },
    enc: { loader: 'DualCLIPLoader', type: 'flux', files: [CLIP_L, T5XXL] },
    vae: FLUX_AE,
    guidance: 3.5,
    sd3Latent: true,
    tune: (file) => (/schnell/.test(file) ? { steps: 4 } : {})
  },
  {
    id: 'any-chroma',
    name: 'Chroma',
    family: 'Chroma',
    arches: ['chroma'],
    description: 'Chroma (the open, de-distilled Flux.1 schnell) and its finetunes: real CFG and negative prompts.',
    est: 40,
    folders: ['diffusion_models'],
    f: FLOW({ steps: 26, cfg: 4, sampler: 'euler', scheduler: 'beta', negative: 'low quality, ugly, unfinished, out of focus, deformed, disfigured, blurry, smudged, restricted palette, flat colors' }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    enc: { loader: 'CLIPLoader', type: 'chroma', files: [T5XXL] },
    vae: FLUX_AE,
    sd3Latent: true
  },
  {
    id: 'any-hidream',
    name: 'HiDream-I1',
    family: 'HiDream',
    arches: ['hidream'],
    description: 'HiDream-I1 Full, Dev and Fast — strong prompt following and text.',
    est: 60,
    folders: ['diffusion_models'],
    f: FLOW({ steps: 50, cfg: 5, sampler: 'uni_pc', scheduler: 'simple' }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    enc: {
      loader: 'QuadrupleCLIPLoader',
      files: [
        { key: 'te_clip_l', label: 'CLIP-L (HiDream)', prefer: [/clip_l_hidream/i, /clip_l/i], fallback: 'clip_l_hidream.safetensors' },
        { key: 'te_clip_g', label: 'CLIP-G (HiDream)', prefer: [/clip_g_hidream/i, /clip_g/i], fallback: 'clip_g_hidream.safetensors' },
        T5XXL,
        { key: 'te_llama', label: 'Llama 3.1 8B text encoder', prefer: [/llama[-_]?3\.1.*fp8/i, /llama/i], fallback: 'llama_3.1_8b_instruct_fp8_scaled.safetensors' }
      ]
    },
    vae: FLUX_AE,
    shift: { node: 'ModelSamplingSD3', value: 3 },
    sd3Latent: true,
    tune: (file) => (/fast/.test(file) ? { steps: 16, cfg: 1, sampler: 'lcm', scheduler: 'normal', shift: 3 } : /dev/.test(file) ? { steps: 28, cfg: 1, sampler: 'lcm', scheduler: 'normal', shift: 6 } : {})
  },
  {
    id: 'any-lumina2',
    name: 'Lumina Image 2.0',
    family: 'Lumina 2',
    arches: ['lumina2'],
    description: 'Lumina Image 2.0 and models built on it (NetaYume Lumina, Neta Lumina).',
    est: 40,
    folders: ['checkpoints', 'diffusion_models'],
    f: FLOW({ steps: 25, cfg: 4, sampler: 'res_multistep', scheduler: 'simple', negative: 'blurry, worst quality, low quality' }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    enc: { loader: 'CLIPLoader', type: 'lumina2', files: [{ key: 'te_gemma', label: 'Gemma 2 2B text encoder', prefer: [/gemma[-_]?2[-_]?2b/i, /gemma/i], fallback: 'gemma_2_2b_fp16.safetensors' }] },
    vae: FLUX_AE,
    shift: { node: 'ModelSamplingAuraFlow', value: 6 },
    sd3Latent: true,
    lumina: true
  },
  {
    id: 'any-zimage',
    name: 'Z-Image',
    family: 'Z-Image',
    arches: ['z-image'],
    description: 'Z-Image (Turbo and Base) and its finetunes: photo-real pictures and text in a few steps.',
    est: 12,
    folders: ['diffusion_models'],
    f: FLOW({ steps: 28, cfg: 4, sampler: 'res_multistep', scheduler: 'simple', negativeOnlyWithCfg: true }),
    quality: { default: '1', options: IMAGE_QUALITY },
    enc: { loader: 'CLIPLoader', type: 'lumina2', files: [{ key: 'te_qwen3', label: 'Qwen3 4B text encoder', prefer: [/qwen[-_]?3[-_]?4b/i], fallback: 'qwen_3_4b.safetensors' }] },
    vae: FLUX_AE,
    shift: { node: 'ModelSamplingAuraFlow', value: 3 },
    sd3Latent: true,
    tune: (file) => (/turbo/.test(file) ? { steps: 9, cfg: 1 } : {})
  },
  {
    id: 'any-auraflow',
    name: 'AuraFlow',
    family: 'AuraFlow',
    arches: ['auraflow'],
    description: 'AuraFlow and models built on it (Pony V7).',
    est: 40,
    folders: ['checkpoints'],
    f: FLOW({ steps: 25, cfg: 3.5, sampler: 'uni_pc', scheduler: 'normal' }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    shift: { node: 'ModelSamplingAuraFlow', value: 1.73 }
  },
  {
    id: 'any-qwen-image',
    name: 'Qwen-Image',
    family: 'Qwen-Image',
    arches: ['qwen-image'],
    description: 'Qwen-Image (2509, 2512…) and its finetunes — the model before Qwen Image 2.1.',
    est: 45,
    folders: ['diffusion_models'],
    f: FLOW({ steps: 20, cfg: 2.5, sampler: 'euler', scheduler: 'simple', multiple: 16 }),
    quality: { default: '1', options: IMAGE_QUALITY.slice(0, 3) },
    enc: { loader: 'CLIPLoader', type: 'qwen_image', files: [{ key: 'te_qwen25', label: 'Qwen2.5-VL 7B text encoder', prefer: [/qwen[-_]?2\.?5[-_]?vl.*fp8/i, /qwen[-_]?2\.?5[-_]?vl/i], fallback: 'qwen_2.5_vl_7b_fp8_scaled.safetensors' }] },
    vae: { label: 'Qwen-Image VAE', prefer: [/^qwen_image_vae/i, /qwen[-_]?image[-_]?vae/i], fallback: 'qwen_image_vae.safetensors' },
    shift: { node: 'ModelSamplingAuraFlow', value: 3.1 },
    sd3Latent: true,
    tune: (file) => (/lightning|8[-_]?step|4[-_]?step/.test(file) ? { steps: 8, cfg: 1 } : {})
  }
]

// ─── video ───────────────────────────────────────────────────────────────────

const VIDEO_QUALITY = [
  { value: '0.4', label: '480p' },
  { value: '0.92', label: '720p (slow, more VRAM)' }
]

/** Frames for a clip: `step`·n + 1 at `fps`, within the family's range. */
export function framesFor(seconds: number, fps: number, step: number, max: number): number {
  const n = Math.max(1, Math.round((Math.max(0.5, seconds) * fps) / step))
  return Math.min(max, n * step + 1)
}

function saveClip(g: Graph, images: Link, fps: number, prefix: string): void {
  const video = g.add('CreateVideo', { images, fps })
  g.add('SaveVideo', { video: out(video), filename_prefix: `stitch/${prefix}`, format: 'auto', 'format.codec': 'auto' })
}

const videoCommon = (seconds: number): ParamSpec[] => [
  P.prompt(),
  adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: 'blurry, low quality, static, distorted, deformed, watermark, text, subtitles', group: 'main' }),
  { key: 'firstFrame', label: 'Start picture', type: 'image', help: 'Image to video on models that take one.' },
  { key: 'duration', label: 'Length (s)', type: 'number', default: seconds, min: 1, max: 10, step: 0.5 },
  P.aspect('16:9'),
  P.quality(0.4, VIDEO_QUALITY)
]

const videoSampling = (steps: number, cfg: number, sampler: string, scheduler: string, shift: number): ParamSpec[] => [
  adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: sampler, options: SAMPLER_OPTIONS, group: 'sampling' }),
  adv({ key: 'scheduler', label: 'Schedule type', type: 'select', default: scheduler, options: SCHEDULER_OPTIONS, group: 'sampling' }),
  adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: steps, min: 1, max: 100, group: 'sampling' }),
  adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: cfg, min: 1, max: 20, step: 0.1, group: 'sampling' }),
  adv({ key: 'shift', label: 'Shift', type: 'number', default: shift, min: 0, max: 20, step: 0.5, group: 'sampling' }),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

const WAN_ARCHES = ['wan21', 'wan21-i2v', 'wan22-5b', 'wan22', 'wan22-i2v']
const WAN_VAE: VaeSpec = { label: 'Wan VAE', prefer: [/wan[-_]?2[._]?1[-_]?vae/i, /wan.*vae/i], fallback: 'wan_2.1_vae.safetensors' }

const anyWan = (): RecipeDef => {
  const folders = ['diffusion_models', 'unet_gguf']
  const params: ParamSpec[] = [
    ...videoCommon(5),
    { key: 'lastFrame', label: 'Last picture', type: 'image', advanced: true, help: 'Wan 2.2 14B image to video (and Wan 2.1’s first-last-frame model): the clip ends on this picture.' },
    modelParam('Model', folders, WAN_ARCHES, 'Every Wan 2.1 / 2.2 model you have (text or image to video) — a 2.2 14B high-noise file pairs with its low-noise one by itself.'),
    adv({ key: 'fast', label: 'Fast (4 steps)', type: 'bool', default: true, group: 'sampling', help: 'Wan 2.2 14B with lightx2v’s 4-step LoRAs when you have them (ComfyUI’s own templates use them): a clip in minutes instead of half an hour.' }),
    adv({ key: 'model2', label: 'Low-noise model (Wan 2.2 14B)', type: 'model', folder: 'diffusion_models', arch: ['wan22', 'wan22-i2v'], group: 'advanced', placeholder: 'Matched to the model', help: 'Wan 2.2 14B renders in two halves: the high-noise model, then this one.' }),
    P.loras(),
    ...videoSampling(30, 6, 'uni_pc', 'simple', 8),
    adv({ key: 'fps', label: 'Frames per second', type: 'int', default: 0, min: 0, max: 30, zeroLabel: 'The model’s own (16; 24 on the 2.2 5B)', group: 'advanced' }),
    adv({ key: 'te_umt5', label: 'UMT5-XXL text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic', help: 'Wan 2.1’s VAE for 2.1 and 2.2 14B models, Wan 2.2’s for the 5B.' }),
    adv({ key: 'clipVision', label: 'CLIP vision (Wan 2.1 image to video)', type: 'model', folder: 'clip_vision', group: 'advanced', placeholder: 'Automatic' }),
    dtypeParam()
  ]
  return {
    id: 'any-wan',
    name: 'Wan 2.1 / 2.2',
    kind: 'video',
    mode: 'text',
    family: 'Wan',
    refs: { syntax: 'words' },
    description: 'Every Wan 2.1 and 2.2 model you have — text to video, image to video (2.1 i2v, 2.2 14B i2v, the 2.2 5B) and their finetunes and LoRAs.',
    estSeconds: 240,
    params,
    requires: [...needs('Wan', folders, WAN_ARCHES, { loader: 'CLIPLoader', type: 'wan', files: [UMT5] }), { folder: 'vae', label: 'A Wan VAE', match: /wan.*vae/i }],
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const file = wholeModel(m, folders, WAN_ARCHES, p.model)
      const arch = fileArch('diffusion_models', file.name)?.arch ?? (/5b/i.test(file.name) ? 'wan22-5b' : /i2v/i.test(file.name) ? 'wan21-i2v' : 'wan21')
      const five = arch === 'wan22-5b'
      const pair = arch === 'wan22' || arch === 'wan22-i2v'
      // the 14B's two halves: the high-noise model starts, its low-noise twin finishes
      const lowName = pair ? (str(p.model2) || [...(m.diffusion_models ?? []), ...(m.unet_gguf ?? [])].find((n) => n !== file.name && /low[-_]?noise/i.test(n) && n.replace(/low[-_]?noise/i, '').toLowerCase() === file.name.replace(/high[-_]?noise/i, '').toLowerCase()) || [...(m.diffusion_models ?? []), ...(m.unet_gguf ?? [])].find((n) => n !== file.name && /low[-_]?noise/i.test(n) && fileArch('diffusion_models', n)?.arch === arch)) : undefined
      // lightx2v's 4-step LoRAs for the 14B pair (one per half, for text or image to video), when installed
      const kind = arch === 'wan22-i2v' ? 'i2v' : 't2v'
      const lightx = (half: 'high' | 'low'): string | undefined => (m.loras ?? []).find((n) => /lightx2v|lightning/i.test(n) && /wan[-_]?2[._]?2/i.test(n) && new RegExp(kind, 'i').test(n) && new RegExp(`${half}[-_]?noise`, 'i').test(n))
      const fast = pair && p.fast !== false && !!lightx('high') && !!lightx('low') && !loraStack(p).some((l) => /lightx2v|lightning/i.test(l.name))
      const leftShift = raw.shift === undefined || num(raw.shift, 8) === 8
      const shiftOf = (model: Link): Link => out(g.add('ModelSamplingSD3', { model, shift: fast && leftShift ? 5 : num(p.shift, 8) }))
      // a LoRA named for one half (high_noise / low_noise) goes on that half only
      const loaded = (name: string, half?: 'high' | 'low'): Link => {
        let mm: Link = /\.gguf$/i.test(name) ? out(g.add('UnetLoaderGGUF', { unet_name: name })) : out(g.add('UNETLoader', { unet_name: name, weight_dtype: str(p.weightDtype, 'default') }))
        const stack = [...loraStack(p), ...(fast && half ? [{ name: lightx(half)!, strength: 1 }] : [])]
        for (const lr of stack) {
          if (lr.strength === 0) continue
          const only = /high[-_]?noise/i.test(lr.name) ? 'high' : /low[-_]?noise/i.test(lr.name) ? 'low' : undefined
          if (half && only && only !== half) continue
          mm = out(g.add('LoraLoaderModelOnly', { model: mm, lora_name: lr.name, strength_model: lr.strength }))
        }
        return shiftOf(mm)
      }
      const model = loaded(file.name, pair ? 'high' : undefined)
      let clip = out(g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', p.te_umt5, UMT5.prefer, UMT5.fallback), type: 'wan', device: 'default' }))
      // borrowing the other GPU for this clip (jobs.ts): the text encoder runs there
      if (p.splitGpus === true) clip = out(g.add('SelectCLIPDevice', { clip, device: 'gpu:1' }))
      const vae = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, five ? [/wan[-_]?2[._]?2[-_]?vae/i] : WAN_VAE.prefer, five ? 'wan2.2_vae.safetensors' : WAN_VAE.fallback) }))
      let positive = out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) }))
      let negative = out(g.add('CLIPTextEncode', { clip, text: str(p.negative) }))
      const fps = num(p.fps, 0) > 0 ? num(p.fps, 16) : five ? 24 : 16
      const length = framesFor(num(p.duration, 5), fps, 4, five ? 121 : 129)
      const { width, height } = dims(str(p.aspect, '16:9'), num(p.quality, 0.4), 16)
      const start = str(p.firstFrame) ? out(g.add('LoadImage', { image: str(p.firstFrame) })) : undefined
      const end = str(p.lastFrame) && !five ? out(g.add('LoadImage', { image: str(p.lastFrame) })) : undefined
      let latent: Link
      if (end && (start || arch === 'wan22-i2v' || arch === 'wan21-i2v')) {
        const flf = g.add('WanFirstLastFrameToVideo', { positive, negative, vae, width, height, length, batch_size: 1, ...(start ? { start_image: start } : {}), end_image: end })
        positive = out(flf, 0)
        negative = out(flf, 1)
        latent = out(flf, 2)
      } else if (five) latent = out(g.add('Wan22ImageToVideoLatent', { vae, width, height, length, batch_size: 1, ...(start ? { start_image: start } : {}) }))
      else if (start && (arch === 'wan21-i2v' || arch === 'wan22-i2v')) {
        const vision = arch === 'wan21-i2v' ? out(g.add('CLIPVisionEncode', { clip_vision: out(g.add('CLIPVisionLoader', { clip_name: pick(m, 'clip_vision', p.clipVision, [/clip_vision_h/i, /clip[-_]?vision/i], 'clip_vision_h.safetensors') })), image: start, crop: 'none' })) : undefined
        const i2v = g.add('WanImageToVideo', { positive, negative, vae, width, height, length, batch_size: 1, start_image: start, ...(vision ? { clip_vision_output: vision } : {}) })
        positive = out(i2v, 0)
        negative = out(i2v, 1)
        latent = out(i2v, 2)
      } else latent = out(g.add('EmptyHunyuanLatentVideo', { width, height, length, batch_size: 1 }))
      const seed = seedOf(p.seed)
      const steps = Math.max(1, Math.round(num(p.steps, 30)))
      // the 14B's and the 5B's own defaults (cfg 3.5 / 5, 20 steps) while the family's are untouched
      const leftCfg = raw.cfg === undefined || num(raw.cfg, 6) === 6
      const leftSteps = raw.steps === undefined || num(raw.steps, 30) === 30
      const cfg = fast && leftCfg ? 1 : pair && leftCfg ? 3.5 : five && leftCfg ? 5 : num(p.cfg, 6)
      const total = fast && leftSteps ? 4 : (pair || five) && leftSteps ? 20 : steps
      const sampler = fast && (raw.sampler === undefined || raw.sampler === 'uni_pc') ? 'euler' : str(p.sampler, 'uni_pc')
      let samples: Link
      if (pair && lowName) {
        const split = Math.max(1, Math.floor(total / 2))
        const high = g.add('KSamplerAdvanced', { model, add_noise: 'enable', noise_seed: seed, steps: total, cfg, sampler_name: sampler, scheduler: str(p.scheduler, 'simple'), positive, negative, latent_image: latent, start_at_step: 0, end_at_step: split, return_with_leftover_noise: 'enable' }, 'High noise')
        samples = out(g.add('KSamplerAdvanced', { model: loaded(lowName, 'low'), add_noise: 'disable', noise_seed: seed, steps: total, cfg, sampler_name: sampler, scheduler: str(p.scheduler, 'simple'), positive, negative, latent_image: out(high), start_at_step: split, end_at_step: 10000, return_with_leftover_noise: 'disable' }, 'Low noise'))
      } else samples = out(g.add('KSampler', { model, positive, negative, latent_image: latent, seed, steps: total, cfg, sampler_name: sampler, scheduler: str(p.scheduler, 'simple'), denoise: 1 }))
      saveClip(g, out(g.add('VAEDecode', { samples, vae })), fps, 'wan')
      return g
    }
  }
}

const anyHunyuanVideo = (): RecipeDef => {
  const folders = ['diffusion_models']
  const arches = ['hunyuan-video']
  const enc: Encoders = { loader: 'DualCLIPLoader', type: 'hunyuan_video', files: [CLIP_L, { key: 'te_llava', label: 'LLaVA-Llama 3 text encoder', prefer: [/llava[-_]?llama[-_]?3/i], fallback: 'llava_llama3_fp8_scaled.safetensors' }] }
  const vae: VaeSpec = { label: 'HunyuanVideo VAE', prefer: [/hunyuan[-_]?video.*vae/i], fallback: 'hunyuan_video_vae_bf16.safetensors' }
  const params: ParamSpec[] = [
    ...videoCommon(3).filter((s) => s.key !== 'firstFrame'),
    modelParam('Model', folders, arches),
    P.loras(),
    ...videoSampling(20, 1, 'euler', 'simple', 7),
    adv({ key: 'guidance', label: 'Distilled guidance', type: 'number', default: 6, min: 1, max: 15, step: 0.5, group: 'sampling' }),
    ...encoderParams(enc),
    ...vaeParam(vae),
    dtypeParam()
  ]
  return {
    id: 'any-hunyuan-video',
    name: 'HunyuanVideo',
    kind: 'video',
    mode: 'text',
    family: 'HunyuanVideo',
    refs: { syntax: 'none' },
    description: 'Tencent’s HunyuanVideo (text to video) and its finetunes and LoRAs.',
    estSeconds: 300,
    params,
    requires: needs('HunyuanVideo', folders, arches, enc, vae),
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      let model: Link = out(g.add('UNETLoader', { unet_name: wholeModel(m, folders, arches, p.model).name, weight_dtype: str(p.weightDtype, 'default') }))
      for (const lr of loraStack(p)) if (lr.strength !== 0) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: lr.name, strength_model: lr.strength }))
      model = out(g.add('ModelSamplingSD3', { model, shift: num(p.shift, 7) }))
      const clip = loadEncoders(g, m, enc, p)
      const v = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, vae.prefer, vae.fallback) }))
      const positive = out(g.add('FluxGuidance', { conditioning: out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) })), guidance: num(p.guidance, 6) }))
      const negative = out(g.add('ConditioningZeroOut', { conditioning: positive }))
      const { width, height } = dims(str(p.aspect, '16:9'), num(p.quality, 0.4), 16)
      const latent = out(g.add('EmptyHunyuanLatentVideo', { width, height, length: framesFor(num(p.duration, 3), 24, 4, 129), batch_size: 1 }))
      const samples = out(g.add('KSampler', { model, positive, negative, latent_image: latent, seed: seedOf(p.seed), steps: Math.round(num(p.steps, 20)), cfg: num(p.cfg, 1), sampler_name: str(p.sampler, 'euler'), scheduler: str(p.scheduler, 'simple'), denoise: 1 }))
      saveClip(g, out(g.add('VAEDecodeTiled', { samples, vae: v, tile_size: 256, overlap: 64, temporal_size: 64, temporal_overlap: 8 })), 24, 'hunyuan-video')
      return g
    }
  }
}

const anyLtxv = (): RecipeDef => {
  const folders = ['checkpoints', 'diffusion_models', 'unet_gguf']
  const arches = ['ltxv']
  const enc: Encoders = { loader: 'CLIPLoader', type: 'ltxv', files: [T5XXL] }
  const params: ParamSpec[] = [
    ...videoCommon(4).map((s) => (s.key === 'quality' ? { ...s, default: '0.4', options: [{ value: '0.4', label: '768 × 512' }, { value: '0.92', label: '1216 × 704 (slow)' }] } : s)),
    modelParam('Model', folders, arches),
    P.loras(),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 30, min: 1, max: 100, group: 'sampling' }),
    adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 3, min: 1, max: 15, step: 0.1, group: 'sampling' }),
    adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: 'euler', options: SAMPLER_OPTIONS, group: 'sampling' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'strength', label: 'Start picture strength', type: 'number', default: 1, min: 0, max: 1, step: 0.05, group: 'advanced', showIf: { key: 'firstFrame', truthy: true } }),
    ...encoderParams(enc),
    ...vaeParam({ label: 'LTX VAE', prefer: [/ltx.*vae/i], fallback: '' }, 'From the checkpoint unless you choose one.')
  ]
  return {
    id: 'any-ltxv',
    name: 'LTX-Video',
    kind: 'video',
    mode: 'text',
    family: 'LTX-Video',
    refs: { syntax: 'words' },
    description: 'Lightricks’ LTX-Video 0.9.x (2B, 13B, distilled) — fast text and image to video.',
    estSeconds: 60,
    params,
    requires: needs('LTX-Video', folders, arches, enc),
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const file = wholeModel(m, folders, arches, p.model)
      const whole = /\.gguf$/i.test(file.name) ? { model: out(g.add('UnetLoaderGGUF', { unet_name: file.name })), vae: undefined } : loadWhole(g, file, p)
      // the distilled builds (0.9.6+): 8 steps on their own schedule, no CFG — the same as LTX-2's first stage
      const distilled = /distill/i.test(file.name) && (raw.steps === undefined || num(raw.steps, 30) === 30)
      let model = whole.model
      for (const lr of loraStack(p)) if (lr.strength !== 0) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: lr.name, strength_model: lr.strength }))
      const clip = loadEncoders(g, m, enc, p)
      const vae: Link = str(p.vae) ? out(g.add('VAELoader', { vae_name: str(p.vae) })) : (whole.vae ?? out(g.add('VAELoader', { vae_name: pick(m, 'vae', undefined, [/ltx.*vae/i], 'ltxv_vae.safetensors') })))
      let positive = out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) }))
      let negative = out(g.add('CLIPTextEncode', { clip, text: str(p.negative) }))
      const { width, height } = dims(str(p.aspect, '16:9'), num(p.quality, 0.4), 32)
      const length = framesFor(num(p.duration, 4), 24, 8, 257)
      let latent: Link
      if (str(p.firstFrame)) {
        const i2v = g.add('LTXVImgToVideo', { positive, negative, vae, image: out(g.add('LoadImage', { image: str(p.firstFrame) })), width, height, length, batch_size: 1, strength: num(p.strength, 1) })
        positive = out(i2v, 0)
        negative = out(i2v, 1)
        latent = out(i2v, 2)
      } else latent = out(g.add('EmptyLTXVLatentVideo', { width, height, length, batch_size: 1 }))
      const cond = g.add('LTXVConditioning', { positive, negative, frame_rate: 24 })
      const sigmas = distilled
        ? out(g.add('ManualSigmas', { sigmas: '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0' }))
        : out(g.add('LTXVScheduler', { steps: Math.round(num(p.steps, 30)), max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1, latent }))
      const sampled = g.add('SamplerCustom', { model, add_noise: true, noise_seed: seedOf(p.seed), cfg: distilled && (raw.cfg === undefined || num(raw.cfg, 3) === 3) ? 1 : num(p.cfg, 3), positive: out(cond, 0), negative: out(cond, 1), sampler: out(g.add('KSamplerSelect', { sampler_name: str(p.sampler, 'euler') })), sigmas, latent_image: latent })
      saveClip(g, out(g.add('VAEDecode', { samples: out(sampled, 0), vae })), 24, 'ltxv')
      return g
    }
  }
}

// ─── sound ───────────────────────────────────────────────────────────────────

const anyStableAudio = (): RecipeDef => {
  const folders = ['checkpoints']
  const arches = ['stable-audio']
  const enc: Encoders = { loader: 'CLIPLoader', type: 'stable_audio', files: [{ key: 'te_t5base', label: 'T5-Base text encoder', prefer: [/t5[-_]?base/i], fallback: 't5_base.safetensors' }] }
  const params: ParamSpec[] = [
    { key: 'prompt', label: 'Sound', type: 'prompt', required: true, help: 'What it sounds like: “rain on a tin roof, distant thunder”, “128 BPM tech house drum loop”.' },
    adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: 'low quality, distorted', group: 'main' }),
    { key: 'duration', label: 'Length (s)', type: 'number', default: 10, min: 1, max: 47, step: 0.5 },
    modelParam('Model', folders, arches),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 50, min: 1, max: 200, group: 'sampling' }),
    adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 6, min: 1, max: 15, step: 0.1, group: 'sampling' }),
    adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: 'dpmpp_3m_sde_gpu', options: SAMPLER_OPTIONS, group: 'sampling' }),
    adv({ key: 'scheduler', label: 'Schedule type', type: 'select', default: 'exponential', options: SCHEDULER_OPTIONS, group: 'sampling' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    ...encoderParams(enc)
  ]
  return {
    id: 'any-stable-audio',
    name: 'Stable Audio Open',
    kind: 'audio',
    mode: 'text',
    family: 'Stable Audio Open',
    description: 'Stability’s Stable Audio Open 1.0 and its finetunes: sound effects, ambiences and loops up to 47 s.',
    estSeconds: 25,
    params,
    requires: needs('Stable Audio Open', folders, arches, enc),
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const ck = g.add('CheckpointLoaderSimple', { ckpt_name: wholeModel(m, folders, arches, p.model).name })
      const clip = loadEncoders(g, m, enc, p)
      const seconds = Math.min(47, Math.max(1, num(p.duration, 10) > 0 ? num(p.duration, 10) : 10))
      const c = g.add('ConditioningStableAudio', { positive: out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) })), negative: out(g.add('CLIPTextEncode', { clip, text: str(p.negative) })), seconds_start: 0, seconds_total: seconds })
      const samples = out(g.add('KSampler', { model: out(ck, 0), positive: out(c, 0), negative: out(c, 1), latent_image: out(g.add('EmptyLatentAudio', { seconds, batch_size: 1 })), seed: seedOf(p.seed), steps: Math.round(num(p.steps, 50)), cfg: num(p.cfg, 6), sampler_name: str(p.sampler, 'dpmpp_3m_sde_gpu'), scheduler: str(p.scheduler, 'exponential'), denoise: 1 }))
      g.add('SaveAudio', { audio: out(g.add('VAEDecodeAudio', { samples, vae: out(ck, 2) })), filename_prefix: 'stitch/stable-audio-open' })
      return g
    }
  }
}

const anyAceStep = (): RecipeDef => {
  const folders = ['checkpoints']
  const arches = ['ace-step-1']
  const params: ParamSpec[] = [
    { key: 'prompt', label: 'Style', type: 'prompt', required: true, help: 'Genre, mood, instruments, vocals — “synthwave, female vocals, 110 BPM”.' },
    { key: 'lyrics', label: 'Lyrics', type: 'text', default: '', help: 'Tag sections with [verse], [chorus]… Empty = instrumental.' },
    { key: 'duration', label: 'Length (s)', type: 'number', default: 60, min: 5, max: 240, step: 5 },
    modelParam('Model', folders, arches),
    adv({ key: 'lyricsStrength', label: 'Lyrics strength', type: 'number', default: 0.99, min: 0, max: 2, step: 0.01, group: 'sampling' }),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 50, min: 1, max: 200, group: 'sampling' }),
    adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 5, min: 1, max: 15, step: 0.1, group: 'sampling' }),
    adv({ key: 'shift', label: 'Shift', type: 'number', default: 5, min: 0, max: 20, step: 0.5, group: 'sampling' }),
    adv({ key: 'sampler', label: 'Sampling method', type: 'select', default: 'euler', options: SAMPLER_OPTIONS, group: 'sampling' }),
    adv({ key: 'scheduler', label: 'Schedule type', type: 'select', default: 'simple', options: SCHEDULER_OPTIONS, group: 'sampling' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
  ]
  return {
    id: 'any-ace-step',
    name: 'ACE-Step 1.0',
    kind: 'audio',
    mode: 'text',
    family: 'ACE-Step 1.0',
    description: 'ACE-Step 1.0 (3.5B) — whole songs with vocals and lyrics from a style.',
    estSeconds: 45,
    params,
    requires: needs('ACE-Step 1.0', folders, arches),
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const ck = g.add('CheckpointLoaderSimple', { ckpt_name: wholeModel(m, folders, arches, p.model).name })
      const positive = out(g.add('TextEncodeAceStepAudio', { clip: out(ck, 1), tags: str(p.prompt), lyrics: str(p.lyrics), lyrics_strength: num(p.lyricsStrength, 0.99) }))
      const model = out(g.add('ModelSamplingSD3', { model: out(ck, 0), shift: num(p.shift, 5) }))
      const samples = out(g.add('KSampler', { model, positive, negative: out(g.add('ConditioningZeroOut', { conditioning: positive })), latent_image: out(g.add('EmptyAceStepLatentAudio', { seconds: num(p.duration, 0) > 0 ? Math.min(240, Math.max(5, num(p.duration, 60))) : Math.min(240, estimateSongSeconds(str(p.lyrics))), batch_size: 1 })), seed: seedOf(p.seed), steps: Math.round(num(p.steps, 50)), cfg: num(p.cfg, 5), sampler_name: str(p.sampler, 'euler'), scheduler: str(p.scheduler, 'simple'), denoise: 1 }))
      g.add('SaveAudio', { audio: out(g.add('VAEDecodeAudio', { samples, vae: out(ck, 2) })), filename_prefix: 'stitch/ace-step' })
      return g
    }
  }
}

// ─── 3D ──────────────────────────────────────────────────────────────────────

const anyHunyuan3d = (): RecipeDef => {
  const folders = ['checkpoints']
  const arches = ['hunyuan3d-2']
  const params: ParamSpec[] = [
    { key: 'image', label: 'Picture (front)', type: 'image', required: true, help: 'The object on a plain background.' },
    { key: 'left', label: 'Left side', type: 'image', help: 'Multi-view models (Hunyuan3D 2mv) also take the sides and back.' },
    { key: 'back', label: 'Back', type: 'image' },
    { key: 'right', label: 'Right side', type: 'image' },
    modelParam('Model', folders, arches),
    adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 30, min: 1, max: 100, group: 'sampling' }),
    adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 5, min: 1, max: 15, step: 0.1, group: 'sampling' }),
    adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' }),
    adv({ key: 'resolution', label: 'Latent tokens', type: 'int', default: 3072, min: 1024, max: 8192, step: 256, group: 'advanced', help: 'More = finer shape, more VRAM.' }),
    adv({ key: 'octree', label: 'Mesh resolution', type: 'int', default: 256, min: 64, max: 512, step: 32, group: 'advanced' }),
    adv({ key: 'threshold', label: 'Surface threshold', type: 'number', default: 0.6, min: 0, max: 1, step: 0.01, group: 'advanced' })
  ]
  return {
    id: 'any-hunyuan3d',
    name: 'Hunyuan3D 2',
    kind: '3d',
    mode: 'image',
    family: 'Hunyuan3D',
    description: 'Tencent’s Hunyuan3D 2 / 2mv / mini — a 3D shape from a picture (or from the front, sides and back).',
    estSeconds: 90,
    params,
    requires: needs('Hunyuan3D 2', folders, arches),
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const ck = g.add('ImageOnlyCheckpointLoader', { ckpt_name: wholeModel(m, folders, arches, p.model).name })
      const seen = (key: string): Link | undefined => (str(p[key]) ? out(g.add('CLIPVisionEncode', { clip_vision: out(ck, 1), image: out(g.add('LoadImage', { image: str(p[key]) })), crop: 'center' })) : undefined)
      const front = seen('image')
      const sides = { left: seen('left'), back: seen('back'), right: seen('right') }
      const multi = !!(sides.left || sides.back || sides.right)
      const cond = multi ? g.add('Hunyuan3Dv2ConditioningMultiView', { ...(front ? { front } : {}), ...(sides.left ? { left: sides.left } : {}), ...(sides.back ? { back: sides.back } : {}), ...(sides.right ? { right: sides.right } : {}) }) : g.add('Hunyuan3Dv2Conditioning', { clip_vision_output: front })
      const model = out(g.add('ModelSamplingAuraFlow', { model: out(ck, 0), shift: 1 }))
      const samples = out(g.add('KSampler', { model, positive: out(cond, 0), negative: out(cond, 1), latent_image: out(g.add('EmptyLatentHunyuan3Dv2', { resolution: Math.round(num(p.resolution, 3072)), batch_size: 1 })), seed: seedOf(p.seed), steps: Math.round(num(p.steps, 30)), cfg: num(p.cfg, 5), sampler_name: 'euler', scheduler: 'normal', denoise: 1 }))
      const voxel = out(g.add('VAEDecodeHunyuan3D', { samples, vae: out(ck, 2), num_chunks: 8000, octree_resolution: Math.round(num(p.octree, 256)) }))
      g.add('SaveGLB', { mesh: out(g.add('VoxelToMeshBasic', { voxel, threshold: num(p.threshold, 0.6) })), filename_prefix: 'stitch/3d/hunyuan3d' })
      return g
    }
  }
}

/** Every "any model" recipe (built once `recipes.ts` has defined the pipeline they share). */
export function anyModelRecipes(): RecipeDef[] {
  return [...imageFamilies().map(imageRecipe), anyWan(), anyHunyuanVideo(), anyLtxv(), anyStableAudio(), anyAceStep(), anyHunyuan3d()]
}

/** "Flux.1 [dev]" — the family a recipe's model file is, for its picker. */
export const archLabel = (arch: string | undefined): string | undefined => (arch ? ARCHES[arch as keyof typeof ARCHES]?.label : undefined)
