// What other apps ask for when they want a picture from Stitch's model server, whatever API they speak: OpenAI's Images
// API (`/v1/images/generations`, `/v1/images/edits`), Automatic1111's (`/sdapi/v1/txt2img`, `img2img` — what most
// Stable Diffusion apps on phones call), or a body POSTed straight to the base address (apps that take one "endpoint
// URL" and add no path — a phone app posted to `/v1` and got a 404). Pure: `services/serve` reads requests with it;
// `node scripts/test-model-server.mjs` covers it.

/** A picture painted from words, an existing one redrawn from noise (A1111's img2img), or one changed by an editor. */
export type PictureKind = 'paint' | 'img2img' | 'edit'

export interface PictureAsk {
  kind: PictureKind
  prompt: string
  negative?: string
  width?: number
  height?: number
  /** An aspect ratio instead of a size ("16:9"). */
  aspect?: string
  steps?: number
  cfg?: number
  /** The sampler as the app named it ("DPM++ 2M"), its schedule apart ("Karras"). */
  sampler?: string
  scheduler?: string
  seed?: number
  count: number
  /** The model it asked for: OpenAI's `model`, A1111's `override_settings.sd_model_checkpoint`. */
  model?: string
  /** Pictures it sent (init / reference images): data: URLs, base64, https links, `{ image_url }` objects. */
  pictures: unknown[]
  mask?: unknown
  /** How much of the picture is redrawn (A1111's denoising_strength), 0–1. */
  denoise?: number
  /** OpenAI's response_format (`url` | `b64_json`). */
  format?: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}

const first = <T>(...vs: (T | undefined)[]): T | undefined => vs.find((v) => v !== undefined)

/** fal.ai's named sizes. */
const NAMED_SIZES: Record<string, [number, number]> = {
  square_hd: [1024, 1024],
  square: [512, 512],
  portrait_4_3: [768, 1024],
  portrait_16_9: [576, 1024],
  landscape_4_3: [1024, 768],
  landscape_16_9: [1024, 576]
}

function sizeOf(v: unknown): { width: number; height: number } | undefined {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    const w = num(o.width ?? o.w)
    const h = num(o.height ?? o.h)
    return w && h ? { width: w, height: h } : undefined
  }
  if (Array.isArray(v) && v.length === 2) {
    const w = num(v[0])
    const h = num(v[1])
    return w && h ? { width: w, height: h } : undefined
  }
  const s = str(v)
  if (!s) return undefined
  const named = NAMED_SIZES[s.toLowerCase()]
  if (named) return { width: named[0], height: named[1] }
  const m = /^(\d{2,5})\s*[x×*,:]\s*(\d{2,5})$/i.exec(s)
  return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined
}

const side = (n: number): number => Math.max(64, Math.min(8192, Math.round(n)))

/** Schedules A1111 used to put on the end of a sampler's name ("DPM++ 2M Karras"). */
const SCHEDULE_WORDS = ['Align Your Steps', 'Polyexponential', 'SGM Uniform', 'KL Optimal', 'Exponential', 'Karras', 'Uniform', 'Simple', 'Normal', 'Beta', 'Linear Quadratic']
const LOOKS_LIKE_SAMPLER = /\b(euler|dpm|heun|lms|ddim|ddpm|plms|unipc|uni_pc|lcm|deis|ipndm|res_?multistep|restart|er[-_ ]?sde|sa[-_ ]?solver)\b/i

/** "DPM++ 2M Karras" → { sampler: "DPM++ 2M", scheduler: "Karras" }; a name without a schedule stays whole. */
export function splitSampler(name: string): { sampler?: string; scheduler?: string } {
  const s = name.trim()
  if (!s) return {}
  for (const w of SCHEDULE_WORDS) {
    const re = new RegExp(`^(.+?)[\\s_-]+${w.replace(/ /g, '[\\s_-]+')}$`, 'i')
    const m = re.exec(s)
    if (m) return { sampler: m[1].trim(), scheduler: w }
  }
  return { sampler: s }
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/\+\+/g, 'pp')
    .replace(/\bancestral\b/g, 'a')
    .replace(/[^a-z0-9]/g, '')

/**
 * The option an app means, among a select's options: by value ("dpmpp_2m") or label ("DPM++ 2M"), spelled as either
 * ("dpmpp 2m", "DPM++2M"); undefined when none is it (A1111's "Automatic" schedule included).
 */
export function pickOption(options: { value: string; label: string }[] | undefined, asked: string | undefined): string | undefined {
  const a = asked ? norm(asked) : ''
  if (!a || !options?.length || a === 'automatic' || a === 'auto' || a === 'default') return undefined
  return options.find((o) => norm(o.value) === a || norm(o.label) === a)?.value
}

/** Every picture an app put in a body, in order: A1111's init_images, OpenAI's image / images, and the other usual names. */
function picturesIn(j: Record<string, unknown>): unknown[] {
  const out: unknown[] = []
  for (const k of ['init_images', 'init_image', 'images', 'image', 'input_images', 'input_image', 'image_urls', 'image_url', 'reference_images', 'ref_images']) {
    const v = j[k]
    if (Array.isArray(v)) out.push(...v)
    else if (v !== undefined && v !== null && v !== '') out.push(v)
  }
  return out.filter((p, i) => p !== null && p !== '' && out.indexOf(p) === i)
}

/** A body with its Replicate-style `input` object laid over it. */
function flat(j: Record<string, unknown>): Record<string, unknown> {
  const inner = j.input
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? { ...j, ...(inner as Record<string, unknown>) } : j
}

/** A picture request read from any of the usual shapes. `kind` forces what it is (the endpoint says so). */
export function readPictureAsk(body: Record<string, unknown>, kind?: PictureKind): PictureAsk {
  const j = flat(body)
  const prompt = str(j.prompt) || str(j.positive_prompt) || str(j.positivePrompt) || str(j.text_prompt) || (Array.isArray(j.prompt) ? str(j.prompt[0]) : '')
  const negative = str(j.negative_prompt) || str(j.negativePrompt) || str(j.negative) || str(j.neg_prompt) || undefined
  const settings = (j.override_settings && typeof j.override_settings === 'object' ? j.override_settings : {}) as Record<string, unknown>

  const size = sizeOf(j.size) ?? sizeOf(j.image_size) ?? sizeOf(j.resolution) ?? (num(j.width ?? j.w) && num(j.height ?? j.h) ? { width: num(j.width ?? j.w)!, height: num(j.height ?? j.h)! } : undefined)
  const aspect = !size && /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(str(j.aspect_ratio) || str(j.aspect)) ? str(j.aspect_ratio) || str(j.aspect) : undefined

  const steps = num(first(j.steps, j.num_inference_steps, j.num_steps, j.sample_steps, j.sampling_steps))
  const cfg = num(first(j.cfg_scale, j.cfg, j.guidance_scale, j.guidance))
  let rawSampler = str(j.sampler_name) || str(j.sampler) || str(j.sampler_index)
  let schedule = str(j.scheduler) || str(j.schedule_type) || str(j.scheduler_name)
  // Apps that call the sampler "Scheduler" (DPM++ 2M Karras is a sampler + schedule, not a schedule).
  if (!rawSampler && LOOKS_LIKE_SAMPLER.test(schedule)) {
    rawSampler = schedule
    schedule = ''
  }
  const split = splitSampler(rawSampler)

  const seed = num(j.seed)
  const n = num(first(j.n, j.num_images, j.num_outputs, j.num_images_per_prompt, j.samples, j.count))
  const batch = num(j.batch_size)
  const iters = num(j.n_iter)
  const count = Math.max(1, Math.min(8, Math.floor(n ?? (batch || iters ? (batch ?? 1) * (iters ?? 1) : 1))))

  const model = (str(settings.sd_model_checkpoint) || str(j.sd_model_checkpoint) || str(j.model) || str(j.checkpoint) || str(j.model_name)).replace(/\s*\[[0-9a-f]{6,}\]$/i, '') || undefined
  const pictures = picturesIn(j)
  const mask = [j.mask, j.mask_image, j.mask_url].find((v) => v !== undefined && v !== null && v !== '')
  const strength = num(first(j.denoising_strength, j.strength, j.denoise))
  const denoise = strength === undefined ? undefined : Math.max(0, Math.min(1, strength))
  const a1111 = 'init_images' in j || 'init_image' in j || strength !== undefined
  const what: PictureKind = kind ? (kind !== 'paint' && !pictures.length ? 'paint' : kind) : pictures.length ? (a1111 ? 'img2img' : 'edit') : 'paint'

  return {
    kind: what,
    prompt,
    ...(negative ? { negative } : {}),
    ...(size ? { width: side(size.width), height: side(size.height) } : {}),
    ...(aspect ? { aspect } : {}),
    ...(steps && steps >= 1 ? { steps: Math.min(500, Math.round(steps)) } : {}),
    ...(cfg !== undefined && cfg >= 0 ? { cfg: Math.min(50, cfg) } : {}),
    ...(split.sampler ? { sampler: split.sampler } : {}),
    ...(schedule || split.scheduler ? { scheduler: schedule || split.scheduler } : {}),
    ...(seed !== undefined && Number.isInteger(seed) && seed >= 0 ? { seed } : {}),
    count,
    ...(model ? { model } : {}),
    pictures,
    ...(mask !== undefined && what === 'img2img' ? { mask } : {}),
    ...(denoise !== undefined ? { denoise } : {}),
    ...(str(j.response_format) ? { format: str(j.response_format) } : {})
  }
}

/** Fields that only a picture request carries. */
const PICTURE_HINTS = ['negative_prompt', 'width', 'height', 'size', 'image_size', 'steps', 'cfg_scale', 'sampler_name', 'sampler_index', 'scheduler', 'seed', 'n', 'batch_size', 'n_iter', 'init_images', 'image', 'images', 'denoising_strength', 'guidance_scale', 'num_inference_steps', 'aspect_ratio', 'response_format', 'override_settings']

/**
 * What a body POSTed to the server's base address (`/v1`, `/`) asks for: a chat, a picture, speech or embeddings —
 * undefined when it can't tell (an old text completion `{ prompt, max_tokens }` isn't a picture).
 */
export function whatBodyAsks(body: Record<string, unknown>): 'chat' | 'image' | 'speech' | 'embeddings' | undefined {
  const j = flat(body)
  if (Array.isArray(body.messages)) return 'chat'
  if (typeof body.input === 'string' && typeof body.voice === 'string') return 'speech'
  const hasPrompt = !!(str(j.prompt) || str(j.positive_prompt) || str(j.positivePrompt) || str(j.text_prompt))
  const pictureHint = PICTURE_HINTS.some((k) => k in j)
  if (hasPrompt && !pictureHint && ('max_tokens' in j || 'temperature' in j || 'stop' in j || 'echo' in j)) return undefined
  if (hasPrompt || 'init_images' in j) return 'image'
  if (typeof body.input === 'string' || Array.isArray(body.input)) return 'embeddings'
  return undefined
}

/** A1111's model entry for a recipe (`GET /sdapi/v1/sd-models`): clients show `title` and send it back as the checkpoint. */
export function a1111Model(title: string, name: string, file?: string): Record<string, unknown> {
  return { title, model_name: name, hash: null, sha256: null, filename: file ?? name, config: null }
}

/** Base64 of a data: URL ("data:image/png;base64,AAA" → "AAA"); other strings as they are. */
export const bareBase64 = (s: string): string => s.replace(/^data:[^,]*,/, '')
