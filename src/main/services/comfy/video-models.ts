// Video models beyond MiniMax H3, built as ComfyUI's own templates build them (ComfyUI 0.43's native nodes):
//
// - **LTX-2** (Lightricks' LTX-2 / 2.3 / 2.5, 19–22B, `@shared/model-arch` 'ltx2'): video with its own sound in one pass
//   (the audio latent rides beside the video latent), start picture, first + last picture, and a voice line or song the
//   clip is made to — the sound's latent is held fixed (`SetLatentNoiseMask` 0), so lips move with the words. The
//   distilled models run in two stages: 8 steps at half size, the latent upscaled ×2, 3 steps at full size. Loads any
//   build: Lightricks' split files (2.5: Gemma 4 12B with its projections as one text encoder), the 2.0 / 2.3
//   all-in-one checkpoints (their text encoder = Gemma 3 12B + the checkpoint's own connectors), and GGUF diffusion
//   models through ComfyUI-GGUF (unsloth's — 9.5 GB for the 22B at UD-Q2_K_XL, 14 GB at UD-Q4_K_XL).
// - **HunyuanVideo 1.5** (8.3B, Tencent): text / image to video at 480p or 720p, its step- and CFG-distilled builds.
// - **Kandinsky 5** (Lite 2B, MIT): text / image to video, 5 or 10 s.
//
// Big models on two GPUs: when this ComfyUI can borrow the PC's other GPU for a clip (`jobs.ts` lends it —
// `params.splitGpus`), the text encoder runs there (`SelectCLIPDevice gpu:1`: a ComfyUI that renders video sees the
// others after its own), so the diffusion model keeps this GPU's memory to itself.
import type { ParamSpec } from '@shared/types'
import { EDIT_KIND_OPTIONS, EDIT_KINDS, EDIT_NEGATIVE, EDIT_OVERLAP, EDIT_RATE_DEFAULT, EDIT_SINGLE, EDIT_SPEED_DEFAULT, EDIT_SPEEDS, EDIT_WINDOW, editFrames, editKindOf, editRateOf, editSampling, editSize, editSpeedOf, VIDEO_EDIT_RECIPE, type ClipInfo, type VideoEditKind } from '@shared/video-edit'
import { dims, Graph, out, type Link } from './graph'
import { dtypeParam, framesFor, modelParam } from './any-models'
import { adv, fileArch, loraStack, num, P, pick, seedOf, str, withDefaults, type Models, type Params, type RecipeDef, type Requirement } from './recipes'

// ─── shared ──────────────────────────────────────────────────────────────────

/** Folders a diffusion model of these families can be in: GGUF ones are listed by ComfyUI-GGUF under `unet_gguf`. */
const DIT_FOLDERS = ['diffusion_models', 'unet_gguf']
const isGguf = (name: string): boolean => /\.gguf$/i.test(name)

/**
 * The family file the job runs: the user's choice, else the first installed file of the family — preferring files
 * whose name fits the job (an image-to-video build when there's a start picture) and safetensors over GGUF.
 */
function familyFile(m: Models, folders: string[], arches: string[], explicit: unknown, prefer?: RegExp, avoid?: RegExp): { folder: string; name: string } {
  const e = str(explicit)
  if (e) {
    for (const f of folders) if ((m[f] ?? []).includes(e)) return { folder: f, name: e }
    return { folder: isGguf(e) ? 'unet_gguf' : folders[0], name: e }
  }
  const all = folders.flatMap((f) => (m[f] ?? []).filter((n) => arches.includes(fileArch(f, n)?.arch ?? '')).map((name) => ({ folder: f, name })))
  const score = (x: { name: string }): number => (prefer?.test(x.name) ? 0 : 2) + (avoid?.test(x.name) ? 4 : 0) + (isGguf(x.name) ? 1 : 0)
  return [...all].sort((a, b) => score(a) - score(b))[0] ?? { folder: folders[0], name: '' }
}

/** A diffusion model: GGUF through ComfyUI-GGUF, else ComfyUI's own loader. */
function loadDiT(g: Graph, name: string, p: Params): Link {
  if (isGguf(name)) return out(g.add('UnetLoaderGGUF', { unet_name: name }))
  return out(g.add('UNETLoader', { unet_name: name, weight_dtype: str(p.weightDtype, 'default') }))
}

function withLoras(g: Graph, model: Link, p: Params): Link {
  let m = model
  for (const lr of loraStack(p)) if (lr.strength !== 0) m = out(g.add('LoraLoaderModelOnly', { model: m, lora_name: lr.name, strength_model: lr.strength }))
  return m
}

/** The text encoder on the other GPU while this clip borrows it (it's lent to the job, its own models unloaded). */
const encoderPlace = (g: Graph, clip: Link, p: Params): Link => (p.splitGpus === true ? out(g.add('SelectCLIPDevice', { clip, device: 'gpu:1' })) : clip)

/** A clip with its sound (or none) saved under `stitch/`. */
function saveVideo(g: Graph, images: Link, fps: number, prefix: string, audio?: Link): void {
  const video = g.add('CreateVideo', { images, fps, ...(audio ? { audio } : {}) })
  g.add('SaveVideo', { video: out(video), filename_prefix: `stitch/${prefix}`, format: 'auto', 'format.codec': 'auto' })
}

const ggufNode = (): Requirement => ({ folder: '__nodes', label: 'ComfyUI-GGUF (only for .gguf models)', match: /^UnetLoaderGGUF$/, optional: true })

const NEGATIVE = 'blurry, low quality, still frame, frames, watermark, overlay, titles, has blurbox, has subtitles'

const sampling = (steps: number, cfg: number, shift?: number): ParamSpec[] => [
  adv({ key: 'steps', label: 'Sampling steps', type: 'int', default: 0, min: 0, max: 100, zeroLabel: `The model’s own (${steps})`, group: 'sampling' }),
  adv({ key: 'cfg', label: 'CFG scale', type: 'number', default: 0, min: 0, max: 15, step: 0.1, zeroLabel: `The model’s own (${cfg})`, group: 'sampling' }),
  ...(shift !== undefined ? [adv({ key: 'shift', label: 'Shift', type: 'number', default: 0, min: 0, max: 20, step: 0.5, zeroLabel: `The model’s own (${shift})`, group: 'sampling' })] : []),
  adv({ key: 'seed', label: 'Seed', type: 'seed', default: -1, group: 'sampling' })
]

/** A setting left at 0 = the model's own value. */
const own = (v: unknown, d: number): number => (num(v, 0) > 0 ? num(v, d) : d)

// ─── LTX-2 ───────────────────────────────────────────────────────────────────

export const LTX2_RECIPE = 'ltx2-video'
const LTX2_ARCH = ['ltx2']
const LTX2_FOLDERS = [...DIT_FOLDERS, 'checkpoints']
/** Distilled schedules (ComfyUI's LTX-2 templates): 8 steps at half size, then 3 at full size after the ×2 upscale. */
const LTX2_STAGE1 = '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0'
const LTX2_STAGE2 = '0.85, 0.7250, 0.4219, 0.0'
const LTX20_STAGE2 = '0.909375, 0.725, 0.421875, 0.0'
/**
 * Seconds of silence put before a sound the clip follows, cut off the finished clip. Measured on the 4080 (LTX-2.3
 * distilled GGUF, a start picture, a 6 s spoken line starting at 0.1 s): with none the lips stayed shut through the
 * first phrase (0.1–0.8 s) and only followed from ~2 s.
 */
export const LTX2_LEAD_IN = 0.6
const LTX2_QUALITY = [
  { value: '0.35', label: '832 × 448 · fast' },
  { value: '0.88', label: '1280 × 704' },
  { value: '2', label: '1920 × 1088 · slow, more VRAM' }
]

/** Which LTX-2 a file is: 2.5's text encoder is Gemma 4, 2.0 / 2.3 run on Gemma 3 with connectors. */
const ltxVersion = (name: string): '2.0' | '2.3' | '2.5' => (/2[._-]?5(?![0-9])/.test(name.replace(/\d+b/gi, '')) ? '2.5' : /2[._-]?3(?![0-9])/.test(name.replace(/\d+b/gi, '')) ? '2.3' : '2.0')

const ltx2Video = (): RecipeDef => {
  const params: ParamSpec[] = [
    P.prompt('Describe the shot, what happens and what is heard — LTX-2 makes the sound with the picture (speech in quotes is spoken).'),
    adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: 'pc game, console game, video game, cartoon, childish, ugly', group: 'main' }),
    { key: 'firstFrame', label: 'Start picture', type: 'image', help: 'Animate this picture.' },
    { key: 'lastFrame', label: 'Last picture', type: 'image', advanced: true, help: 'The clip ends on this picture (with a start picture: it moves from one to the other).' },
    { key: 'voiceGuide', label: 'Sound to follow', type: 'audio', advanced: true, help: 'A voice line, song or sound the clip is made to: it keeps this sound and the lips move with the words.' },
    { key: 'duration', label: 'Length (s)', type: 'number', default: 5, min: 1, max: 20, step: 0.5 },
    P.aspect('16:9'),
    P.quality(0.88, LTX2_QUALITY),
    modelParam('Model', LTX2_FOLDERS, LTX2_ARCH, 'Every LTX-2 / 2.3 / 2.5 model you have — Lightricks’ files, the all-in-one checkpoints and GGUF builds.'),
    P.loras(),
    adv({ key: 'fps', label: 'Frames per second', type: 'int', default: 24, min: 8, max: 50, group: 'advanced' }),
    adv({ key: 'twoStage', label: 'Sharpen at full size', type: 'bool', default: true, group: 'advanced', help: 'Render at half size, upscale the latent ×2 and finish at full size (LTX’s own way, with its latent upscaler; much faster than full size from the start).' }),
    adv({ key: 'imageStrength', label: 'Start picture strength', type: 'number', default: 0.7, min: 0, max: 1, step: 0.05, group: 'advanced', showIf: { key: 'firstFrame', truthy: true } }),
    adv({ key: 'leadIn', label: 'Lead-in before the sound (s)', type: 'number', default: LTX2_LEAD_IN, min: 0, max: 2, step: 0.1, group: 'advanced', showIf: { key: 'voiceGuide', truthy: true }, help: 'LTX-2 needs a moment to get moving from its first frame, so the lips missed the first words of a line. The sound is rendered this much later and that moment is cut off: the clip keeps its length and its sound, with the lips on from the first word. 0 = off.' }),
    ...sampling(30, 3),
    adv({ key: 'te', label: 'Text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic', help: 'LTX-2.5: Gemma 4 12B with its projections. LTX-2 / 2.3: Gemma 3 12B.' }),
    adv({ key: 'connectors', label: 'Text connectors (LTX-2.3 GGUF)', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic', help: 'A GGUF LTX-2.3 has no checkpoint to take them from: its embeddings connectors file.' }),
    adv({ key: 'vae', label: 'Video VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'audioVae', label: 'Audio VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'upscaler', label: 'Latent upscaler', type: 'model', folder: 'latent_upscale_models', group: 'advanced', placeholder: 'Automatic' }),
    dtypeParam()
  ]
  return {
    id: LTX2_RECIPE,
    name: 'LTX-2 · video with sound',
    kind: 'video',
    mode: 'text',
    family: 'LTX-2',
    baseModelMatch: '^LTXV ?2',
    refs: { syntax: 'words' },
    description: 'Lightricks’ LTX-2 / 2.3 / 2.5: video and its sound together — text or picture to video, first and last picture, lips moving with a voice line or a song. Runs GGUF builds on smaller GPUs.',
    estSeconds: 150,
    params,
    requires: [
      { folder: LTX2_FOLDERS[0], folders: LTX2_FOLDERS, label: 'An LTX-2 model', arch: LTX2_ARCH, match: /^$/ },
      { folder: 'text_encoders', label: 'Gemma 12B text encoder (LTX-2)', match: /gemma[-_ ]?[34].*12b|gemma4-12b-with-proj/i },
      { folder: 'vae', label: 'LTX-2 video VAE', match: /ltx[-_ ]?2.*video[-_ ]?vae|ltx[-_ ]?2.*_video_vae/i, unlessBundled: 'vae' },
      { folder: 'vae', label: 'LTX-2 audio VAE', match: /ltx[-_ ]?2.*audio[-_ ]?vae/i, unlessBundled: 'vae' },
      { folder: 'latent_upscale_models', label: 'LTX-2 latent upscaler', match: /ltx.*(spatial|upscal)/i, optional: true },
      ggufNode()
    ],
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const first = str(p.firstFrame)
      const last = str(p.lastFrame)
      const voice = str(p.voiceGuide)
      const file = familyFile(m, LTX2_FOLDERS, LTX2_ARCH, p.model, /distill/i)
      const name = file.name.toLowerCase()
      const v = ltxVersion(name)
      const loras = loraStack(p)
      const distilled = /distill/.test(name) || loras.some((l) => /distill/i.test(l.name) && l.strength !== 0)
      const fps = Math.max(8, Math.round(num(p.fps, 24)))
      const seconds = num(p.duration, 5)
      // lips to a sound: rendered with a lead-in that's cut off after (`LTX2_LEAD_IN`)
      const lead = voice ? Math.max(0, Math.min(2, num(p.leadIn, LTX2_LEAD_IN))) : 0
      const cut = Math.round(lead * fps)
      const length = framesFor(seconds + cut / fps, fps, 8, 481)

      // the model, its VAEs and its text encoder
      let model: Link
      let vae: Link
      let audioVae: Link
      let clip: Link
      const gemma3 = (): string => pick(m, 'text_encoders', p.te, [/gemma[-_]?3.*12b.*fp4/i, /gemma[-_]?3.*12b.*fp8/i, /gemma[-_]?3.*12b/i], 'gemma_3_12B_it_fp4_mixed.safetensors')
      if (file.folder === 'checkpoints') {
        const ck = g.add('CheckpointLoaderSimple', { ckpt_name: file.name })
        model = out(ck, 0)
        vae = str(p.vae) ? out(g.add('VAELoader', { vae_name: str(p.vae) })) : out(ck, 2)
        audioVae = str(p.audioVae) ? out(g.add('VAELoader', { vae_name: str(p.audioVae) })) : out(g.add('LTXVAudioVAELoader', { ckpt_name: file.name }))
        clip = out(g.add('LTXAVTextEncoderLoader', { text_encoder: gemma3(), ckpt_name: file.name, device: 'default' }))
      } else {
        model = loadDiT(g, file.name, p)
        const ver = v === '2.5' ? '2[._-]?5' : v === '2.3' ? '2[._-]?3' : '2(?![._-]?[35])'
        vae = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, [new RegExp(`ltx[-_ ]?${ver}.*video[-_]?vae(?!.*conv)`, 'i'), new RegExp(`ltx[-_ ]?${ver}.*video[-_]?vae`, 'i'), /ltx[-_ ]?2.*video[-_]?vae/i], v === '2.5' ? 'ltx-2.5-video-vae-bf16.safetensors' : 'ltx-2.3-22b-distilled_video_vae.safetensors') }))
        audioVae = out(g.add('VAELoader', { vae_name: str(p.audioVae) || pick(m, 'vae', undefined, [new RegExp(`ltx[-_ ]?${ver}.*audio[-_]?vae`, 'i'), /ltx[-_ ]?2.*audio[-_]?vae/i], v === '2.5' ? 'ltx-2.5-audio-vae-bf16.safetensors' : 'ltx-2.3-22b-distilled_audio_vae.safetensors') }))
        if (v === '2.5') clip = out(g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', p.te, [/gemma4-12b-with-proj.*int8/i, /gemma4-12b-with-proj/i, /gemma[-_]?4.*12b.*ltx/i], 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors'), type: 'ltxv', device: 'default' }))
        else clip = out(g.add('DualCLIPLoader', { clip_name1: gemma3(), clip_name2: pick(m, 'text_encoders', p.connectors, [/ltx[-_ ]?2[._-]?3.*connector/i, /ltx.*connector/i], 'ltx-2.3-22b-distilled_embeddings_connectors.safetensors'), type: 'ltxv', device: 'default' }))
      }
      model = withLoras(g, model, p)
      clip = encoderPlace(g, clip, p)

      const upscaler = str(p.upscaler) || pick(m, 'latent_upscale_models', undefined, [new RegExp(`ltx[-_ ]?${v.replace('.', '[._-]?')}.*spatial`, 'i'), /ltx[-_ ]?2.*spatial/i, /ltx.*spatial/i], '')
      // the two-stage way needs the upscaler; a dev model only takes it with a distilled LoRA on (its refine is distilled)
      const twoStage = p.twoStage !== false && !!upscaler && distilled
      const { width, height } = dims(str(p.aspect, '16:9'), num(p.quality, 0.88), twoStage ? 64 : 32)
      const w1 = twoStage ? width / 2 : width
      const h1 = twoStage ? height / 2 : height

      // the prompt
      const cond = g.add('LTXVConditioning', {
        positive: out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) })),
        negative: out(g.add('CLIPTextEncode', { clip, text: str(p.negative) })),
        frame_rate: fps
      })
      let positive = out(cond, 0)
      let negative = out(cond, 1)

      // pictures: a start picture is put into the latent (in place); first + last are guides at frames 0 and -1
      const prep = (img: string): Link => out(g.add('LTXVPreprocess', { image: out(g.add('LoadImage', { image: img })), img_compression: 18 }))
      const firstImg = first ? prep(first) : undefined
      const lastImg = last ? prep(last) : undefined
      let video: Link = out(g.add('EmptyLTXVLatentVideo', { width: w1, height: h1, length, batch_size: 1 }))
      const guides = !!lastImg
      if (guides) {
        for (const [img, idx] of [[firstImg, 0], [lastImg, -1]] as [Link | undefined, number][]) {
          if (!img) continue
          const gd = g.add('LTXVAddGuide', { positive, negative, vae, latent: video, image: img, frame_idx: idx, strength: num(p.imageStrength, 0.7) })
          positive = out(gd, 0)
          negative = out(gd, 1)
          video = out(gd, 2)
        }
      } else if (firstImg) video = out(g.add('LTXVImgToVideoInplace', { vae, image: firstImg, latent: video, strength: num(p.imageStrength, 0.7), bypass: false }))

      // the sound: made with the picture, or the given one held fixed (lip sync)
      const keep = voice ? out(g.add('SolidMask', { value: 0, width: 1024, height: 1024 })) : undefined
      const silence = (s: number): Link => out(g.add('EmptyAudio', { duration: s, sample_rate: 48000, channels: 2 }))
      const join = (a: Link, b: Link): Link => out(g.add('AudioConcat', { audio1: a, audio2: b, direction: 'after' }))
      // the given sound exactly as long as the clip (a short line gets silence after it), and the guide the model hears:
      // the lead-in's silence first
      const sound = voice ? out(g.add('TrimAudioDuration', { audio: join(out(g.add('LoadAudio', { audio: voice })), silence(seconds)), start_index: 0, duration: seconds })) : undefined
      const guide = sound && cut > 0 ? join(silence(cut / fps), sound) : sound
      let audio: Link = guide
        ? out(g.add('SetLatentNoiseMask', { samples: out(g.add('LTXVAudioVAEEncode', { audio: guide, audio_vae: audioVae })), mask: keep! }))
        : out(g.add('LTXVEmptyLatentAudio', { frames_number: length, frame_rate: fps, batch_size: 1, audio_vae: audioVae }))

      // sampling: 2.5 = its dual guider (video / audio CFG) with euler ancestral; 2.0 / 2.3 = one CFG
      const cfg = distilled ? (num(p.cfg, 0) > 0 ? num(p.cfg, 1) : 1) : own(p.cfg, 3)
      const guider = (pos: Link, neg: Link): Link =>
        v === '2.5' || !distilled ? out(g.add('LTXVDualCFGGuider', { model, positive: pos, negative: neg, video_cfg: cfg, audio_cfg: distilled ? cfg : 7 })) : out(g.add('CFGGuider', { model, positive: pos, negative: neg, cfg }))
      const sampler = out(g.add('KSamplerSelect', { sampler_name: v === '2.3' ? 'euler' : 'euler_ancestral' }))
      const seed = seedOf(p.seed)
      const stage = (latent: Link, sigmas: Link, pos: Link, neg: Link, noiseSeed: number, title: string): { video: Link; audio: Link } => {
        const s = g.add('SamplerCustomAdvanced', { noise: out(g.add('RandomNoise', { noise_seed: noiseSeed })), guider: guider(pos, neg), sampler, sigmas, latent_image: latent }, title)
        const sep = g.add('LTXVSeparateAVLatent', { av_latent: out(s) })
        return { video: out(sep, 0), audio: out(sep, 1) }
      }
      const sigmas1 = distilled
        ? out(g.add('ManualSigmas', { sigmas: LTX2_STAGE1 }))
        : out(g.add('LTXVScheduler', { steps: Math.round(own(p.steps, 30)), max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1, latent: video }))
      let res = stage(out(g.add('LTXVConcatAVLatent', { video_latent: video, audio_latent: audio })), sigmas1, positive, negative, seed, twoStage ? 'Half size' : 'Render')
      if (guides) {
        const crop = g.add('LTXVCropGuides', { positive, negative, latent: res.video })
        positive = out(crop, 0)
        negative = out(crop, 1)
        res = { ...res, video: out(crop, 2) }
      }
      if (twoStage) {
        let up: Link = out(g.add('LTXVLatentUpsampler', { samples: res.video, upscale_model: out(g.add('LatentUpscaleModelLoader', { model_name: upscaler })), vae }))
        if (firstImg) up = out(g.add('LTXVImgToVideoInplace', { vae, image: firstImg, latent: up, strength: 1, bypass: false }))
        audio = keep ? out(g.add('SetLatentNoiseMask', { samples: res.audio, mask: keep })) : res.audio
        res = stage(out(g.add('LTXVConcatAVLatent', { video_latent: up, audio_latent: audio })), out(g.add('ManualSigmas', { sigmas: v === '2.0' ? LTX20_STAGE2 : LTX2_STAGE2 })), positive, negative, seed + 1, 'Full size')
      }
      let images = out(g.add('VAEDecodeTiled', { samples: res.video, vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 16 }))
      // the lead-in's frames off: the clip starts where the sound does
      if (cut > 0) images = out(g.add('ImageFromBatch', { image: images, batch_index: cut, length: 4096 }))
      // a given sound goes out exactly as it came; else the one the model made
      saveVideo(g, images, fps, 'ltx2', sound ?? out(g.add('LTXVAudioVAEDecode', { samples: res.audio, audio_vae: audioVae })))
      return g
    }
  }
}

// ─── HunyuanVideo 1.5 ────────────────────────────────────────────────────────

export const HUNYUAN15_RECIPE = 'hunyuan-video-15'
const HY15_ARCH = ['hunyuan-video-15']

const hunyuanVideo15 = (): RecipeDef => {
  const params: ParamSpec[] = [
    P.prompt(),
    adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: NEGATIVE, group: 'main' }),
    { key: 'firstFrame', label: 'Start picture', type: 'image', help: 'Image to video (with an image-to-video build of the model).' },
    { key: 'duration', label: 'Length (s)', type: 'number', default: 5, min: 1, max: 8, step: 0.5 },
    P.aspect('16:9'),
    P.quality(0, [
      { value: '0', label: 'The model’s own (480p or 720p)' },
      { value: '0.39', label: '848 × 480' },
      { value: '0.88', label: '1280 × 720 · slow, more VRAM' }
    ]),
    modelParam('Model', DIT_FOLDERS, HY15_ARCH, 'Every HunyuanVideo 1.5 model you have — 480p / 720p, text or image to video, the step- and CFG-distilled builds.'),
    P.loras(),
    adv({ key: 'fast', label: 'Fast (4 steps)', type: 'bool', default: true, group: 'sampling', help: 'Text to video at 480p with lightx2v’s 4-step LoRA when you have it.' }),
    ...sampling(20, 6, 7),
    adv({ key: 'te_qwen', label: 'Qwen 2.5 VL text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'te_byt5', label: 'ByT5 text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'clipVision', label: 'SigLIP vision (image to video)', type: 'model', folder: 'clip_vision', group: 'advanced', placeholder: 'Automatic' }),
    dtypeParam()
  ]
  return {
    id: HUNYUAN15_RECIPE,
    name: 'HunyuanVideo 1.5',
    kind: 'video',
    mode: 'text',
    family: 'HunyuanVideo 1.5',
    refs: { syntax: 'words' },
    description: 'Tencent’s HunyuanVideo 1.5 (8.3B): text or picture to video at 480p or 720p — its distilled builds take 8 steps.',
    estSeconds: 240,
    params,
    requires: [
      { folder: DIT_FOLDERS[0], folders: DIT_FOLDERS, label: 'A HunyuanVideo 1.5 model', arch: HY15_ARCH, match: /^$/ },
      { folder: 'text_encoders', label: 'Qwen 2.5 VL 7B text encoder', match: /qwen[-_]?2[._]?5[-_]?vl[-_]?7b/i },
      { folder: 'text_encoders', label: 'ByT5 text encoder (Glyph)', match: /byt5/i },
      { folder: 'vae', label: 'HunyuanVideo 1.5 VAE', match: /hunyuan[-_ ]?video[-_ ]?1[._]?5.*vae/i },
      { folder: 'clip_vision', label: 'SigLIP vision (image to video)', match: /sigclip|siglip/i, optional: true },
      ggufNode()
    ],
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const first = str(p.firstFrame)
      const file = familyFile(m, DIT_FOLDERS, HY15_ARCH, p.model, first ? /i2v/i : /t2v/i, /sr[-_]?distill/i)
      const name = file.name.toLowerCase()
      // lightx2v's 4-step LoRA (made for the 480p text-to-video model), unless one is in the stack already
      const lightx = !first && p.fast !== false && /480p/.test(name) && !loraStack(p).some((l) => /lightx2v|4[-_]?step/i.test(l.name)) ? (m.loras ?? []).find((n) => /hunyuan[-_ ]?video[-_ ]?1[._]?5/i.test(n) && /lightx2v|4[-_]?step/i.test(n)) : undefined
      const stepDistilled = /step[-_]?distill/.test(name) || !!lightx
      const cfgDistilled = stepDistilled || /cfg[-_]?distill/.test(name)
      let model = withLoras(g, loadDiT(g, file.name, p), p)
      if (lightx) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: lightx, strength_model: 1 }))
      model = out(g.add('ModelSamplingSD3', { model, shift: own(p.shift, 7) }))
      const clip = encoderPlace(
        g,
        out(g.add('DualCLIPLoader', {
          clip_name1: pick(m, 'text_encoders', p.te_qwen, [/qwen[-_]?2[._]?5[-_]?vl[-_]?7b.*fp8/i, /qwen[-_]?2[._]?5[-_]?vl[-_]?7b/i], 'qwen_2.5_vl_7b_fp8_scaled.safetensors'),
          clip_name2: pick(m, 'text_encoders', p.te_byt5, [/byt5.*glyph/i, /byt5/i], 'byt5_small_glyphxl_fp16.safetensors'),
          type: 'hunyuan_video_15',
          device: 'default'
        })),
        p
      )
      const vae = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, [/hunyuan[-_ ]?video[-_ ]?1[._]?5.*vae/i], 'hunyuanvideo15_vae_fp16.safetensors') }))
      let positive = out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) }))
      let negative = out(g.add('CLIPTextEncode', { clip, text: str(p.negative) }))
      const quality = num(p.quality, 0) > 0 ? num(p.quality, 0.39) : /720p/.test(name) ? 0.88 : 0.39
      const { width, height } = dims(str(p.aspect, '16:9'), quality, 16)
      const length = framesFor(num(p.duration, 5), 24, 4, 201)
      let latent: Link
      if (first) {
        const image = out(g.add('LoadImage', { image: first }))
        const vision = out(g.add('CLIPVisionEncode', { clip_vision: out(g.add('CLIPVisionLoader', { clip_name: pick(m, 'clip_vision', p.clipVision, [/sigclip/i, /siglip/i], 'sigclip_vision_patch14_384.safetensors') })), image, crop: 'center' }))
        const i2v = g.add('HunyuanVideo15ImageToVideo', { positive, negative, vae, width, height, length, batch_size: 1, start_image: image, clip_vision_output: vision })
        positive = out(i2v, 0)
        negative = out(i2v, 1)
        latent = out(i2v, 2)
      } else latent = out(g.add('EmptyHunyuanVideo15Latent', { width, height, length, batch_size: 1 }))
      const steps = Math.round(own(p.steps, lightx ? 4 : stepDistilled ? 8 : 20))
      const s = g.add('SamplerCustomAdvanced', {
        noise: out(g.add('RandomNoise', { noise_seed: seedOf(p.seed) })),
        guider: out(g.add('CFGGuider', { model, positive, negative, cfg: own(p.cfg, cfgDistilled ? 1 : 6) })),
        sampler: out(g.add('KSamplerSelect', { sampler_name: 'euler' })),
        sigmas: out(g.add('BasicScheduler', { model, scheduler: 'simple', steps, denoise: 1 })),
        latent_image: latent
      })
      saveVideo(g, out(g.add('VAEDecodeTiled', { samples: out(s), vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 })), 24, 'hunyuan-video-15')
      return g
    }
  }
}

// ─── Kandinsky 5 ─────────────────────────────────────────────────────────────

export const KANDINSKY5_RECIPE = 'kandinsky5-video'
const K5_ARCH = ['kandinsky5']

const kandinsky5Video = (): RecipeDef => {
  const params: ParamSpec[] = [
    P.prompt(),
    adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: NEGATIVE, group: 'main' }),
    { key: 'firstFrame', label: 'Start picture', type: 'image', help: 'Image to video (with the image-to-video build).' },
    { key: 'duration', label: 'Length (s)', type: 'number', default: 5, min: 1, max: 10, step: 0.5 },
    P.aspect('3:2'),
    P.quality(0.375, [
      { value: '0.375', label: '768 × 512' },
      { value: '0.6', label: '960 × 640 · more VRAM' }
    ]),
    modelParam('Model', DIT_FOLDERS, K5_ARCH, 'Every Kandinsky 5 video model you have — Lite text or image to video, 5 or 10 s.'),
    P.loras(),
    ...sampling(50, 5, 5),
    adv({ key: 'te_qwen', label: 'Qwen 2.5 VL text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'te_clip_l', label: 'CLIP-L text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic', help: 'HunyuanVideo’s VAE.' }),
    dtypeParam()
  ]
  return {
    id: KANDINSKY5_RECIPE,
    name: 'Kandinsky 5',
    kind: 'video',
    mode: 'text',
    family: 'Kandinsky 5',
    refs: { syntax: 'words' },
    description: 'Kandinsky 5 Lite (2B, MIT): text or picture to video, light enough for smaller GPUs.',
    estSeconds: 200,
    params,
    requires: [
      { folder: DIT_FOLDERS[0], folders: DIT_FOLDERS, label: 'A Kandinsky 5 video model', arch: K5_ARCH, match: /^$/ },
      { folder: 'text_encoders', label: 'Qwen 2.5 VL 7B text encoder', match: /qwen[-_]?2[._]?5[-_]?vl[-_]?7b/i },
      { folder: 'text_encoders', label: 'CLIP-L text encoder', match: /clip[-_]?l/i },
      { folder: 'vae', label: 'HunyuanVideo VAE', match: /hunyuan[-_]?video[-_]?vae|hunyuan_video_vae/i },
      ggufNode()
    ],
    anyModel: true,
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const first = str(p.firstFrame)
      const seconds = num(p.duration, 5)
      // the build for the job: image or text to video, the 10 s one for long clips (else the 5 s one)
      const file = familyFile(m, DIT_FOLDERS, K5_ARCH, p.model, first ? /i2v/i : /t2v/i, seconds > 6 ? /[-_]5s/i : /[-_]10s/i)
      let model = withLoras(g, loadDiT(g, file.name, p), p)
      model = out(g.add('ModelSamplingSD3', { model, shift: own(p.shift, 5) }))
      const clip = encoderPlace(
        g,
        out(g.add('DualCLIPLoader', {
          clip_name1: pick(m, 'text_encoders', p.te_qwen, [/qwen[-_]?2[._]?5[-_]?vl[-_]?7b.*fp8/i, /qwen[-_]?2[._]?5[-_]?vl[-_]?7b/i], 'qwen_2.5_vl_7b_fp8_scaled.safetensors'),
          clip_name2: pick(m, 'text_encoders', p.te_clip_l, [/^(?!.*hidream).*clip_l/i, /clip[-_]?l/i], 'clip_l.safetensors'),
          type: 'kandinsky5',
          device: 'default'
        })),
        p
      )
      const vae = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, [/hunyuan[-_]?video[-_]?vae/i, /hunyuan_video_vae/i], 'hunyuan_video_vae_bf16.safetensors') }))
      const { width, height } = dims(str(p.aspect, '3:2'), num(p.quality, 0.375), 16)
      const image = first ? out(g.add('ImageScale', { image: out(g.add('LoadImage', { image: first })), upscale_method: 'lanczos', width, height, crop: 'center' })) : undefined
      const i2v = g.add('Kandinsky5ImageToVideo', {
        positive: out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) })),
        negative: out(g.add('CLIPTextEncode', { clip, text: str(p.negative) })),
        vae,
        width,
        height,
        length: framesFor(seconds, 24, 4, 241),
        batch_size: 1,
        ...(image ? { start_image: image } : {})
      })
      let samples = out(g.add('KSampler', { model, positive: out(i2v, 0), negative: out(i2v, 1), latent_image: out(i2v, 2), seed: seedOf(p.seed), steps: Math.round(own(p.steps, 50)), cfg: own(p.cfg, 5), sampler_name: 'euler_ancestral', scheduler: 'beta', denoise: 1 }))
      // image to video: the picture's own latent back in front, its start evened out (ComfyUI's template)
      if (image) samples = out(g.add('NormalizeVideoLatentStart', { latent: out(g.add('ReplaceVideoLatentFrames', { destination: samples, source: out(i2v, 3), index: 0 })), start_frame_count: 4, reference_frame_count: 5 }))
      saveVideo(g, out(g.add('VAEDecodeTiled', { samples, vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 })), 24, 'kandinsky5')
      return g
    }
  }
}

// ─── Ditto: edit a clip with words ───────────────────────────────────────────
// EzioBy/Ditto (CVPR'26): instruction-based video editing as LoRAs on Wan 2.1 VACE 14B's control blocks. Built from
// ComfyUI's own nodes: the clip is VACE's control video (all of it to be remade, guided by it), one of Ditto's four
// LoRAs by the kind of edit (`@shared/video-edit editKindOf`), CausVid's 14B LoRA at 4 steps and shift 2 — Quick = CFG 1
// (one pass a step), Ditto's own = CFG 1.2 + skip-layer guidance on block 2 from 20 to 70 % (two passes); at 16 fps
// (Wan's own rate; Stitch's `StitchFrameRate` picks the frames) or the clip's own; a clip up to 129 frames in one pass,
// longer ones in overlapping 81-frame windows (`WanContextWindowsManual`) — the whole clip in one render, its sound kept.
// Ditto's LoRAs name VACE's blocks bare ("vace_blocks.0…"), which ComfyUI's Wan LoRA loader doesn't map: Stitch's own
// node `StitchLoraBare` (resources/comfy-nodes/stitch_lora) loads them.

const VACE_ARCH = ['wan21-vace']

const dittoEdit = (): RecipeDef => {
  const params: ParamSpec[] = [
    P.prompt('Say what to change: “Make it a watercolor painting”, “Change her jacket to red leather”, “Make it snowy”, “Remove the car”.'),
    { key: 'sourceVideo', label: 'Clip to edit', type: 'video', required: true, help: 'Its length, frame rate and sound are kept (up to “Edit at most”).' },
    { key: 'editKind', label: 'Kind of edit', type: 'select', default: 'auto', options: EDIT_KIND_OPTIONS, help: 'Ditto has a model for each; Automatic reads your words.' },
    { key: 'quality', label: 'Quality', type: 'select', default: '480', options: [{ value: '480', label: '480p · Ditto’s own' }, { value: '720', label: '720p · more memory, slower' }] },
    modelParam('Model', DIT_FOLDERS, VACE_ARCH, 'Wan 2.1 VACE 14B — any build (GGUF Q5 / Q8, fp16).'),
    { ...P.loras(), help: 'Wan 2.1 14B LoRAs (a style, a character) on top of the edit.' },
    { key: 'speed', label: 'Speed', type: 'select', default: EDIT_SPEED_DEFAULT, options: EDIT_SPEEDS, help: 'Quick runs one model pass a step; Ditto’s own setting runs two.' },
    { key: 'editRate', label: 'Frame rate', type: 'select', default: EDIT_RATE_DEFAULT, options: [{ value: '16', label: '16 fps · faster', hint: 'Wan’s own rate: a third fewer frames from a 24 fps clip' }, { value: 'own', label: 'The clip’s own', hint: 'Every frame (up to 30 fps) — smoother, slower' }] },
    ...sampling(4, 1, 2),
    adv({ key: 'editStrength', label: 'Edit strength', type: 'number', default: 1, min: 0, max: 2, step: 0.05, group: 'sampling', help: 'How strongly Ditto’s LoRA applies.' }),
    adv({ key: 'followClip', label: 'Follow the clip', type: 'number', default: 0.975, min: 0, max: 1.5, step: 0.025, group: 'sampling', help: 'How closely the edit keeps the original’s motion and layout.' }),
    adv({ key: 'negative', label: 'Negative prompt', type: 'text', default: EDIT_NEGATIVE, group: 'main' }),
    adv({ key: 'maxSeconds', label: 'Edit at most (s)', type: 'number', default: 20, min: 1, max: 60, step: 1, group: 'size', help: 'From the clip’s start; trim it first to edit another part. Longer clips take proportionally longer.' }),
    adv({ key: 'te_umt5', label: 'UMT5-XXL text encoder', type: 'model', folder: 'text_encoders', group: 'advanced', placeholder: 'Automatic' }),
    adv({ key: 'vae', label: 'VAE', type: 'model', folder: 'vae', group: 'advanced', placeholder: 'Automatic', help: 'Wan 2.1’s VAE.' }),
    dtypeParam()
  ]
  return {
    id: VIDEO_EDIT_RECIPE,
    name: 'Ditto (edit a clip)',
    kind: 'video',
    mode: 'video-edit',
    family: 'Wan 2.1 VACE',
    refs: { syntax: 'none' },
    description: 'Edit any clip by saying what to change — restyle it, change the scene, swap or remove things, make it real. Keeps its motion, length and sound.',
    estSeconds: 300,
    params,
    requires: [
      { folder: DIT_FOLDERS[0], folders: DIT_FOLDERS, label: 'Wan 2.1 VACE 14B', arch: VACE_ARCH, match: /^$/ },
      { folder: 'text_encoders', label: 'UMT5-XXL text encoder', match: /umt5/i },
      { folder: 'vae', label: 'Wan 2.1 VAE', match: /wan[-_]?2[._]?1[-_]?vae/i },
      { folder: 'loras', label: 'Ditto’s editing LoRAs', match: /ditto[_-]?(global|local|sim2real)/i },
      { folder: '__nodes', label: 'Stitch’s LoRA loader (a ComfyUI Stitch runs)', match: /^StitchLoraBare$/ },
      ggufNode()
    ],
    build(raw, m) {
      const p = withDefaults(params, raw)
      const g = new Graph()
      const info = (p.sourceVideoInfo ?? {}) as ClipInfo
      const asked = str(p.editKind, 'auto')
      const kind = (EDIT_KINDS.some((k) => k.value === asked) ? asked : editKindOf(str(p.prompt))) as VideoEditKind
      const spec = EDIT_KINDS.find((k) => k.value === kind)!
      // from what was asked, before defaults fill in `speed` (older settings said `fast: false`)
      const speed = editSampling(editSpeedOf(raw as { speed?: unknown; fast?: unknown }))
      const steps = Math.round(own(p.steps, speed.steps))
      const cfg = own(p.cfg, speed.cfg)
      const file = familyFile(m, DIT_FOLDERS, VACE_ARCH, p.model, undefined, /1[._]?3b/i)
      let model = loadDiT(g, file.name, p)
      const causvid = (m.loras ?? []).find((l) => /causvid/i.test(l) && /14b/i.test(l))
      if (speed.causvid && causvid) model = out(g.add('LoraLoaderModelOnly', { model, lora_name: causvid, strength_model: 1 }, 'CausVid (fast)'))
      // Ditto's LoRAs are kept out of LoRA pickers (they only work here), so they're found by name, not `pick`
      const lora = (m.loras ?? []).find((l) => spec.file.test(l)) ?? `Ditto/${spec.name}`
      model = out(g.add('StitchLoraBare', { model, lora_name: lora, strength_model: num(p.editStrength, 1) }, `Ditto · ${spec.label}`))
      model = withLoras(g, model, p)
      model = out(g.add('ModelSamplingSD3', { model, shift: own(p.shift, speed.shift) }))
      // Ditto's skip-layer guidance on the unconditional pass (only matters once CFG is above 1)
      if (cfg > 1) model = out(g.add('SkipLayerGuidanceDiTSimple', { model, double_layers: '2', single_layers: '', start_percent: 0.2, end_percent: 0.7 }))
      const { width, height } = editSize(info, str(p.quality, '480'))
      const rate = editRateOf(p) === '16' ? 16 : undefined
      const { frames, fps } = editFrames(info, num(p.maxSeconds, 20), rate)
      if (frames > EDIT_SINGLE) {
        model = out(g.add('WanContextWindowsManual', {
          model,
          context_length: EDIT_WINDOW,
          context_overlap: EDIT_OVERLAP,
          context_schedule: 'standard_uniform',
          context_stride: 1,
          closed_loop: false,
          fuse_method: 'pyramid',
          freenoise: true,
          retain_first_frame: false,
          split_conds_to_windows: false
        }, 'Long clip in windows'))
      }
      const clip = encoderPlace(g, out(g.add('CLIPLoader', { clip_name: pick(m, 'text_encoders', p.te_umt5, [/umt5.*fp8/i, /umt5/i], 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'), type: 'wan', device: 'default' })), p)
      const vae = out(g.add('VAELoader', { vae_name: str(p.vae) || pick(m, 'vae', undefined, [/wan[-_]?2[._]?1[-_]?vae/i], 'wan_2.1_vae.safetensors') }))
      const parts = g.add('GetVideoComponents', { video: out(g.add('LoadVideo', { file: str(p.sourceVideo) })) })
      // at 16 fps: the nearest frame for each moment (a slower clip passes as it is)
      const paced = rate ? g.add('StitchFrameRate', { images: out(parts, 0), fps: out(parts, 2), rate }, `At ${rate} fps`) : undefined
      const vace = g.add('WanVaceToVideo', {
        positive: out(g.add('CLIPTextEncode', { clip, text: str(p.prompt) })),
        negative: out(g.add('CLIPTextEncode', { clip, text: str(p.negative) })),
        vae,
        width,
        height,
        length: frames,
        batch_size: 1,
        strength: num(p.followClip, 0.975),
        control_video: paced ? out(paced, 0) : out(parts, 0)
      })
      const sampled = g.add('KSampler', { model, positive: out(vace, 0), negative: out(vace, 1), latent_image: out(vace, 2), seed: seedOf(p.seed), steps, cfg, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 }, 'Editing')
      const images = out(g.add('VAEDecodeTiled', { samples: out(sampled), vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }))
      // its own sound, cut to the frames edited (none when the clip is silent)
      const audio = info.sound === false ? undefined : out(g.add('TrimAudioDuration', { audio: out(parts, 1), start_index: 0, duration: Math.round((frames / fps) * 100) / 100 }))
      // the rate it was edited at: the frame-rate node's, else the clip's own when it was read, else the file's
      const video = g.add('CreateVideo', { images, fps: paced ? out(paced, 1) : info.fps ? fps : out(parts, 2), ...(audio ? { audio } : {}) })
      g.add('SaveVideo', { video: out(video), filename_prefix: 'stitch/ditto', format: 'auto', 'format.codec': 'auto' })
      return g
    }
  }
}

/** Recipes whose text encoder moves to a borrowed GPU (`jobs.ts` lends the other GPUs' ComfyUIs to the clip). */
export const ENCODER_SPLIT_RECIPES = new Set([LTX2_RECIPE, HUNYUAN15_RECIPE, KANDINSKY5_RECIPE, 'any-wan', VIDEO_EDIT_RECIPE])

export function videoModelRecipes(): RecipeDef[] {
  return [ltx2Video(), hunyuanVideo15(), kandinsky5Video(), dittoEdit()]
}
