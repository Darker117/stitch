// What a model file is, read from its own weights (`services/models/arch.ts` reads the safetensors header; this file
// classifies it — pure, `node scripts/test-any-models.mjs`). The same tensor signatures ComfyUI's model detection uses:
// a family is told apart by keys only it has, a variant by a tensor's shape (Wan's input channels: 16 text to video,
// 36 image to video, 48 the 2.2 5B; an SD UNet's cross-attention width: 768 SD 1.x, 1024 SD 2.x). Files a built-in
// recipe already runs keep that recipe (`ARCHES[arch].recipe`); the rest run on the "any model" recipes of their
// family (`comfy/any-models.ts`), so every model a user has installed can be used, not only the ones Stitch ships.

import type { GenKind } from './types'

export type ModelArch =
  // pictures
  | 'sd15'
  | 'sd15-inpaint'
  | 'sd2'
  | 'sdxl'
  | 'sdxl-refiner'
  | 'sd3'
  | 'flux1'
  | 'flux1-schnell'
  | 'flux1-fill'
  | 'flux1-kontext'
  | 'chroma'
  | 'hidream'
  | 'lumina2'
  | 'z-image'
  | 'auraflow'
  | 'qwen-image'
  | 'qwen-image-21'
  | 'flux2'
  | 'krea2'
  | 'anima'
  | 'moss'
  | 'ideogram4'
  | 'h3-image'
  // video
  | 'wan21'
  | 'wan21-i2v'
  | 'wan21-vace'
  | 'wan22-5b'
  | 'wan22'
  | 'wan22-i2v'
  | 'hunyuan-video'
  | 'hunyuan-video-15'
  | 'ltxv'
  | 'ltx2'
  | 'kandinsky5'
  | 'h3'
  // sound
  | 'stable-audio'
  | 'ace-step-1'
  | 'ace-step-15'
  // 3D
  | 'hunyuan3d-2'
  | 'trellis2'
  | 'pixal3d'
  | 'unknown'

export interface ArchInfo {
  label: string
  kind: GenKind
  /** The recipe that runs it: a built-in one, or the family's "any model" recipe. Unset = no recipe yet. */
  recipe?: string
}

export const ARCHES: Record<ModelArch, ArchInfo> = {
  sd15: { label: 'Stable Diffusion 1.5', kind: 'image', recipe: 'any-sd15' },
  'sd15-inpaint': { label: 'Stable Diffusion 1.5 Inpainting', kind: 'image', recipe: 'any-sd15' },
  sd2: { label: 'Stable Diffusion 2.x', kind: 'image', recipe: 'any-sd15' },
  sdxl: { label: 'SDXL', kind: 'image', recipe: 'sdxl-checkpoint' },
  'sdxl-refiner': { label: 'SDXL Refiner', kind: 'image', recipe: 'sdxl-checkpoint' },
  sd3: { label: 'Stable Diffusion 3 / 3.5', kind: 'image', recipe: 'any-sd3' },
  flux1: { label: 'Flux.1 [dev]', kind: 'image', recipe: 'any-flux1' },
  'flux1-schnell': { label: 'Flux.1 [schnell]', kind: 'image', recipe: 'any-flux1' },
  'flux1-fill': { label: 'Flux.1 Fill', kind: 'image' },
  'flux1-kontext': { label: 'Flux.1 Kontext', kind: 'image', recipe: 'flux-kontext' },
  chroma: { label: 'Chroma', kind: 'image', recipe: 'any-chroma' },
  hidream: { label: 'HiDream-I1', kind: 'image', recipe: 'any-hidream' },
  lumina2: { label: 'Lumina Image 2.0', kind: 'image', recipe: 'any-lumina2' },
  'z-image': { label: 'Z-Image', kind: 'image', recipe: 'any-zimage' },
  auraflow: { label: 'AuraFlow', kind: 'image', recipe: 'any-auraflow' },
  'qwen-image': { label: 'Qwen-Image', kind: 'image', recipe: 'any-qwen-image' },
  'qwen-image-21': { label: 'Qwen Image 2.1', kind: 'image', recipe: 'qwen21-t2i' },
  flux2: { label: 'Flux.2', kind: 'image', recipe: 'flux2-klein' },
  krea2: { label: 'Krea 2', kind: 'image', recipe: 'krea2-t2i' },
  anima: { label: 'Anima', kind: 'image', recipe: 'anima-t2i' },
  moss: { label: 'MOSS-Image', kind: 'image', recipe: 'moss-image' },
  ideogram4: { label: 'Ideogram 4', kind: 'image', recipe: 'ideogram4' },
  'h3-image': { label: 'MiniMax H3 Image', kind: 'image', recipe: 'minimax-h3-image' },
  wan21: { label: 'Wan 2.1 (text to video)', kind: 'video', recipe: 'any-wan' },
  'wan21-i2v': { label: 'Wan 2.1 (image to video)', kind: 'video', recipe: 'any-wan' },
  // VACE 14B: video editing with Ditto's LoRAs (a plain text-to-video graph can't run it)
  'wan21-vace': { label: 'Wan 2.1 VACE 14B', kind: 'video', recipe: 'ditto-edit' },
  'wan22-5b': { label: 'Wan 2.2 5B', kind: 'video', recipe: 'any-wan' },
  wan22: { label: 'Wan 2.2 14B (text to video)', kind: 'video', recipe: 'any-wan' },
  'wan22-i2v': { label: 'Wan 2.2 14B (image to video)', kind: 'video', recipe: 'any-wan' },
  'hunyuan-video': { label: 'HunyuanVideo', kind: 'video', recipe: 'any-hunyuan-video' },
  'hunyuan-video-15': { label: 'HunyuanVideo 1.5', kind: 'video', recipe: 'hunyuan-video-15' },
  ltxv: { label: 'LTX-Video', kind: 'video', recipe: 'any-ltxv' },
  ltx2: { label: 'LTX-2 (video with sound)', kind: 'video', recipe: 'ltx2-video' },
  kandinsky5: { label: 'Kandinsky 5', kind: 'video', recipe: 'kandinsky5-video' },
  h3: { label: 'MiniMax H3', kind: 'video', recipe: 'h3-fast' },
  'stable-audio': { label: 'Stable Audio Open', kind: 'audio', recipe: 'any-stable-audio' },
  'ace-step-1': { label: 'ACE-Step 1.0', kind: 'audio', recipe: 'any-ace-step' },
  'ace-step-15': { label: 'ACE-Step 1.5', kind: 'audio', recipe: 'ace-step-music' },
  'hunyuan3d-2': { label: 'Hunyuan3D 2', kind: '3d', recipe: 'any-hunyuan3d' },
  trellis2: { label: 'TRELLIS.2', kind: '3d', recipe: 'trellis2-3d' },
  pixal3d: { label: 'Pixal3D', kind: '3d', recipe: 'pixal3d-3d' },
  unknown: { label: 'Unknown model', kind: 'image' }
}

/** What the header says: tensor names with their shapes, and the file's own metadata. */
export interface HeaderFacts {
  keys: string[]
  shapes: Record<string, number[]>
  meta?: Record<string, string>
}

/** Tensors whose shape tells a variant apart (the reader keeps only these shapes). */
export const SHAPE_KEYS = [
  'patch_embedding.weight',
  'head.modulation',
  'input_blocks.0.0.weight',
  'input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight',
  'label_emb.0.0.weight',
  'img_in.weight',
  'cap_embedder.1.weight',
  'txt_in.weight',
  'visual_embeddings.in_layer.bias'
]

/**
 * Bumped whenever `archFromHeader` reads a file differently, so a library scan reads cached files again (the cache is
 * otherwise kept by path + size + modified time).
 */
export const ARCH_RULES = 4

/**
 * A model file's family from its tensors (and name, for the families Stitch's own recipes recognise by name — a Krea 2
 * finetune is a Krea 2 whatever its weights look like to these rules).
 */
export function archFromHeader(h: HeaderFacts, fileName = ''): ModelArch {
  const keys = new Set(h.keys.map(strip))
  const has = (k: string): boolean => keys.has(k)
  const shape = (k: string): number[] | undefined => {
    for (const [name, s] of Object.entries(h.shapes)) if (strip(name) === k) return s
    return undefined
  }
  const name = fileName.toLowerCase()
  const spec = `${h.meta?.['modelspec.architecture'] ?? ''}`.toLowerCase()

  // Stitch's own families, by name first (their recipes pick files by name)
  if (/krea[-_ ]?2|(^|[^a-z0-9])k2([^a-z0-9]|$)/.test(name)) return 'krea2'
  if (/qwen[-_ ]?image[-_ ]?2[._]?1(?![0-9])|qwenimage21/.test(name)) return 'qwen-image-21'
  if (/h3[-_ ]?image/.test(name)) return 'h3-image'
  if (/vace/.test(name) && !/1[._]3b/.test(name)) return 'wan21-vace'
  if (/fasth3|minimax[-_]?h3|(^|[^a-z0-9])h3[-_]/.test(name)) return 'h3'
  if (/trellis/.test(name)) return 'trellis2'
  if (/pixal3d/.test(name)) return 'pixal3d'
  if (/moss[-_ ]?image/.test(name)) return 'moss'
  if (/ideogram/.test(name)) return 'ideogram4'
  if (/acestep|ace[-_]?step/.test(name) && /1[._]?5|v15/.test(name)) return 'ace-step-15'
  if (/anima/.test(name) && !/animagine/.test(name)) return 'anima'
  if (/kontext/.test(name)) return 'flux1-kontext'

  // sound
  if (has('genre_embedder.weight') || has('lyric_embs.weight') || [...keys].some((k) => k.startsWith('lyric_encoder.'))) return 'ace-step-1'
  if ([...keys].some((k) => k.includes('conditioner.conditioners.seconds_total')) || (has('transformer.rotary_pos_emb.inv_freq') && [...keys].some((k) => k.includes('pretransform')))) return 'stable-audio'
  // 3D
  if (has('latent_in.weight')) return 'hunyuan3d-2'
  // video
  if (has('head.modulation')) {
    // VACE: Wan 2.1 with its control blocks — the 14B (5120 wide) is Ditto's base; the 1.3B stays a plain Wan 2.1
    if (has('vace_patch_embedding.weight') && shape('patch_embedding.weight')?.[0] === 5120) return 'wan21-vace'
    const inDim = shape('patch_embedding.weight')?.[1]
    if (inDim === 48) return 'wan22-5b'
    if (inDim === 36) return has('img_emb.proj.0.weight') || has('img_emb.proj.0.bias') ? 'wan21-i2v' : 'wan22-i2v'
    return /wan[-_ ]?2[._]?2|high[-_]?noise|low[-_]?noise/.test(name) ? 'wan22' : 'wan21'
  }
  // HunyuanVideo 1.5 carries a picture branch (`vision_in`, SigLIP 1152 wide) and a condition-type embedding
  if (has('txt_in.individual_token_refiner.blocks.0.norm1.weight')) return has('cond_type_embedding.weight') || has('vision_in.proj.0.weight') ? 'hunyuan-video-15' : 'hunyuan-video'
  // LTX-2 / 2.3 / 2.5 are LTX-Video with an audio stream beside the video (ComfyUI's "ltxav")
  if (has('adaln_single.emb.timestep_embedder.linear_1.bias') && has('audio_adaln_single.linear.weight')) return 'ltx2'
  if (has('adaln_single.emb.timestep_embedder.linear_1.bias') && has('scale_shift_table') && !has('pos_embed.proj.bias')) return 'ltxv'
  // Kandinsky 5: 1792 wide = Lite (video), 4096 = Pro (video), 2560 = the picture model
  if (has('visual_transformer_blocks.0.cross_attention.key_norm.weight')) return shape('visual_embeddings.in_layer.bias')?.[0] === 2560 ? 'unknown' : 'kandinsky5'
  // pictures
  if (has('joint_blocks.0.context_block.attn.qkv.weight')) return 'sd3'
  if (has('double_layers.0.attn.w1q.weight')) return 'auraflow'
  if (has('caption_projection.0.linear.weight') && [...keys].some((k) => k.startsWith('double_stream_blocks.'))) return 'hidream'
  if (has('cap_embedder.1.weight')) {
    // the text encoder it was trained on: Gemma 2 2B (2304 wide) = Lumina 2, Qwen3 4B (2560) = Z-Image
    const width = shape('cap_embedder.1.weight')?.[1] ?? shape('cap_embedder.0.weight')?.[0]
    return width === 2560 || /z[-_]?image/.test(name) ? 'z-image' : 'lumina2'
  }
  if (has('txt_norm.weight') && has('img_in.weight') && [...keys].some((k) => k.startsWith('transformer_blocks.'))) return 'qwen-image'
  if ([...keys].some((k) => k.startsWith('double_stream_modulation'))) return 'flux2'
  if (has('double_blocks.0.img_attn.norm.key_norm.scale') && has('img_in.weight')) {
    if ([...keys].some((k) => k.startsWith('distilled_guidance_layer.'))) return 'chroma'
    if (shape('img_in.weight')?.[1] === 384) return 'flux1-fill'
    return has('guidance_in.in_layer.weight') || /dev/.test(spec) ? 'flux1' : 'flux1-schnell'
  }
  if (has('input_blocks.0.0.weight')) {
    const adm = shape('label_emb.0.0.weight')?.[1]
    if (adm === 2560) return 'sdxl-refiner'
    if (adm === 2816 || has('label_emb.0.0.weight')) return 'sdxl'
    const ctx = shape('input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight')?.[1]
    if (ctx === 1024) return 'sd2'
    return shape('input_blocks.0.0.weight')?.[1] === 9 ? 'sd15-inpaint' : 'sd15'
  }
  // the file's own word for it
  if (/stable-diffusion-xl/.test(spec)) return 'sdxl'
  if (/stable-diffusion-v1/.test(spec)) return 'sd15'
  if (/flux-1-schnell/.test(spec)) return 'flux1-schnell'
  if (/flux-1/.test(spec)) return 'flux1'
  return 'unknown'
}

/**
 * A model file's family from its name alone — for files whose tensors couldn't be read. Only names that can mean
 * nothing else; anything doubtful is 'unknown' (a recipe then doesn't count it as its family's).
 */
export function archFromName(fileName: string): ModelArch {
  const n = fileName.toLowerCase()
  if (/ltx[-_ ]?(2(?![0-9])|2[._]\d)|ltxav/.test(n)) return 'ltx2'
  if (/ltx[-_ ]?v(ideo)?/.test(n)) return 'ltxv'
  if (/hunyuan[-_ ]?video[-_ ]?1[._]5|hunyuanvideo15|hyvideo15/.test(n)) return 'hunyuan-video-15'
  if (/kandinsky[-_ ]?5/.test(n) && !/image/.test(n)) return 'kandinsky5'
  if (/wan[-_ ]?2[._]?2/.test(n) && /ti2v|5b/.test(n)) return 'wan22-5b'
  if (/wan[-_ ]?2[._]?2/.test(n) && /i2v/.test(n)) return 'wan22-i2v'
  if (/wan[-_ ]?2[._]?2/.test(n) && /t2v|high[-_]?noise|low[-_]?noise/.test(n)) return 'wan22'
  if (/vace/.test(n) && !/1[._]3b/.test(n)) return 'wan21-vace'
  if (/wan[-_ ]?2[._]?1/.test(n) && /i2v/.test(n)) return 'wan21-i2v'
  if (/wan[-_ ]?2[._]?1/.test(n) && /t2v/.test(n)) return 'wan21'
  return 'unknown'
}

/** What else a checkpoint carries besides the diffusion model: its text encoder(s), its VAE. */
export function bundledParts(h: HeaderFacts): ('clip' | 'vae')[] {
  const out: ('clip' | 'vae')[] = []
  if (h.keys.some((k) => /^(cond_stage_model|conditioner|text_encoders|text_encoder|clip_[lg])\./.test(k))) out.push('clip')
  if (h.keys.some((k) => /^(first_stage_model|vae|pretransform)\./.test(k))) out.push('vae')
  return out
}

const PREFIXES = ['model.diffusion_model.', 'model.model.', 'diffusion_model.', 'model.', 'net.']
/** A tensor's name without a checkpoint's wrapper prefix. */
function strip(k: string): string {
  for (const p of PREFIXES) if (k.startsWith(p)) return k.slice(p.length)
  return k
}
